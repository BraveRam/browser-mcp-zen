import { randomUUID } from 'node:crypto';
import { BiDiSessionError, DEFAULT_TOOL_TIMEOUT_MS } from '../domain/types.mjs';
import {
  PROTOCOL_VERSION,
  createChunkedReassembler,
  createNativeFrameDecoder,
  encodeNativeFrame,
  splitMessageIntoFrames,
} from './native-framing.mjs';

function deserializeRpcError(payload) {
  if (!payload || typeof payload !== 'object') {
    return new Error('Native RPC failed');
  }
  if (payload.name === 'BiDiSessionError' && payload.code) {
    return new BiDiSessionError(payload.code, payload.message || 'Native session error', payload.details || {});
  }
  const err = new Error(payload.message || 'Native RPC failed');
  if (payload.name) err.name = payload.name;
  if (payload.code !== undefined) err.code = payload.code;
  if (payload.details !== undefined) err.details = payload.details;
  return err;
}

/**
 * Bidirectional RPC + event transport over Native Messaging streams (4-byte UInt32LE JSON frames).
 * Buffers an early incoming `hello` before `ensureSession()`, dispatches monotonic `rpc_req` IDs,
 * and rejects all inflight requests on stream EOF or close.
 */
export function createNativeTransport({
  stdin,
  stdout,
  logger = () => {},
  onClose,
  chunkTimeoutMs = 30_000,
} = {}) {
  if (!stdin || !stdout) {
    throw new TypeError('createNativeTransport requires stdin and stdout streams');
  }

  let state = 'waiting_hello'; // 'waiting_hello' | 'connected' | 'closed'
  let sessionId = null;
  let nextId = 1;
  const helloWaiters = new Set();
  const inflight = new Map();
  const listeners = new Map();

  function emitEvent(event, params) {
    const set = listeners.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(params);
      } catch (err) {
        logger(`[NativeTransport] event handler error for ${event}: ${err?.message || err}`);
      }
    }
  }

  function writeEnvelope(msg) {
    if (state === 'closed' || stdout.destroyed || stdout.writableEnded) {
      throw new BiDiSessionError('connection-closed', 'Native Messaging stdout stream is closed');
    }
    const frames = splitMessageIntoFrames(msg);
    for (const frame of frames) {
      const buf = encodeNativeFrame(frame);
      stdout.write(buf);
    }
  }

  function rejectWaitersAndInflight(reason) {
    for (const waiter of [...helloWaiters]) {
      helloWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(new BiDiSessionError('connection-closed', reason));
    }
    for (const [id, entry] of inflight) {
      clearTimeout(entry.timer);
      inflight.delete(id);
      entry.reject(new BiDiSessionError('connection-closed', reason));
    }
  }

  function handleMessage(msg) {
    if (state === 'closed') return;

    if (msg.kind === 'hello') {
      sessionId = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : randomUUID();
      state = 'connected';
      try {
        writeEnvelope({ v: PROTOCOL_VERSION, kind: 'hello_ack', sessionId });
      } catch (err) {
        logger(`[NativeTransport] failed to send hello_ack: ${err?.message || err}`);
        shutdown('Failed to send hello_ack');
        return;
      }
      for (const waiter of [...helloWaiters]) {
        helloWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(sessionId);
      }
      emitEvent('hello', { sessionId, ...msg });
      return;
    }

    if (msg.kind === 'rpc_res') {
      const entry = inflight.get(msg.id);
      if (!entry) return;
      inflight.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(deserializeRpcError(msg.error));
      }
      return;
    }

    if (msg.kind === 'event' && typeof msg.event === 'string') {
      emitEvent(msg.event, msg.params ?? {});
    }
  }

  const reassembler = createChunkedReassembler({
    timeoutMs: chunkTimeoutMs,
    onMessage: handleMessage,
    onError: (err) => {
      logger(`[NativeTransport] reassembly error: ${err?.message || err}`);
    },
  });

  const decoder = createNativeFrameDecoder({
    onFrame: (frame) => reassembler.push(frame),
    onError: (err) => {
      logger(`[NativeTransport] frame decode error: ${err?.message || err}`);
      shutdown(err?.message || 'Native frame decode error');
    },
  });

  function shutdown(reason = 'Native Messaging transport closed') {
    if (state === 'closed') return;
    state = 'closed';
    sessionId = null;

    stdin.off('data', onStdinData);
    stdin.off('end', onStdinEnd);
    stdin.off('close', onStdinClose);
    stdin.off('error', onStdinError);
    stdout.off('error', onStdoutError);

    reassembler.dispose();
    decoder.reset();
    rejectWaitersAndInflight(reason);

    if (typeof onClose === 'function') {
      try {
        onClose(reason);
      } catch {}
    }
  }

  function onStdinData(chunk) {
    decoder.push(chunk);
  }
  function onStdinEnd() {
    shutdown('Native Messaging stdin EOF');
  }
  function onStdinClose() {
    shutdown('Native Messaging stdin closed');
  }
  function onStdinError(err) {
    shutdown(`Native Messaging stdin error: ${err?.message || err}`);
  }
  function onStdoutError(err) {
    shutdown(`Native Messaging stdout error: ${err?.message || err}`);
  }

  stdin.on('data', onStdinData);
  stdin.on('end', onStdinEnd);
  stdin.on('close', onStdinClose);
  stdin.on('error', onStdinError);
  stdout.on('error', onStdoutError);

  function ensureSession(timeoutMs = DEFAULT_TOOL_TIMEOUT_MS) {
    if (state === 'connected' && sessionId) {
      return Promise.resolve(sessionId);
    }
    if (state === 'closed') {
      return Promise.reject(new BiDiSessionError('connection-closed', 'Native Messaging transport is closed'));
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (!helloWaiters.has(waiter)) return;
          helloWaiters.delete(waiter);
          reject(new BiDiSessionError('timeout', `Timed out waiting for extension hello (${timeoutMs}ms)`));
        }, timeoutMs);
        waiter.timer.unref?.();
      }
      helloWaiters.add(waiter);
    });
  }

  async function send(method, params = {}, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS) {
    await ensureSession(timeoutMs);
    if (state !== 'connected') {
      throw new BiDiSessionError('connection-closed', 'Native Messaging transport is not connected');
    }

    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        inflight.delete(id);
        reject(new BiDiSessionError('timeout', `Native RPC timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref?.();

      inflight.set(id, { resolve, reject, timer, method });
      try {
        writeEnvelope({ v: PROTOCOL_VERSION, kind: 'rpc_req', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        inflight.delete(id);
        reject(
          err instanceof BiDiSessionError
            ? err
            : new BiDiSessionError('connection-closed', err?.message || 'Failed to write native frame'),
        );
      }
    });
  }

  function onEvent(event, handler) {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) listeners.delete(event);
    };
  }

  function once(event, predicate = () => true, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      let off = () => {};
      const timer = setTimeout(() => {
        off();
        reject(new BiDiSessionError('timeout', `Timed out waiting for native event ${event} (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      off = onEvent(event, (params) => {
        let matched = false;
        try {
          matched = Boolean(predicate(params));
        } catch (err) {
          clearTimeout(timer);
          off();
          reject(err);
          return;
        }
        if (matched) {
          clearTimeout(timer);
          off();
          resolve(params);
        }
      });
    });
  }

  async function close() {
    shutdown('Native transport closed by caller');
  }

  return {
    ensureSession,
    send,
    onEvent,
    once,
    close,
    isConnected: () => state === 'connected' && Boolean(sessionId),
    getSessionId: () => sessionId,
  };
}
