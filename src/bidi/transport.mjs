import WebSocket from 'ws';
import { BiDiSessionError, DEFAULT_TOOL_TIMEOUT_MS } from '../domain/types.mjs';

const UNHANDLED_PROMPT_BEHAVIOR = Object.freeze({
  alert: 'ignore',
  confirm: 'ignore',
  prompt: 'ignore',
  beforeUnload: 'ignore',
});

function defaultWsFactory(url) {
  return new WebSocket(url);
}

/**
 * Sole owner of a single W3C WebDriver BiDi connection to Zen (`ws://127.0.0.1:<port>/session`).
 * Ensures `session.new` always sets `unhandledPromptBehavior` to `"ignore"` across all prompt types,
 * rejects inflight RPCs immediately on socket disconnect, and sends `session.end` before closing.
 */
export function createBiDiTransport({ url, wsFactory = defaultWsFactory, logger = () => {} }) {
  let ws = null;
  let sessionId = null;
  let connectPromise = null;
  let nextId = 1;
  const inflight = new Map();
  const listeners = new Map();

  function emitEvent(method, params) {
    const set = listeners.get(method);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(params);
      } catch (err) {
        logger(`[BiDi] event handler error for ${method}: ${err?.message || err}`);
      }
    }
  }

  function rejectAllInflight(reason) {
    for (const [id, entry] of inflight) {
      clearTimeout(entry.timer);
      inflight.delete(id);
      entry.reject(new BiDiSessionError('connection-closed', reason));
    }
  }

  function handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.id !== undefined && inflight.has(msg.id)) {
      const entry = inflight.get(msg.id);
      inflight.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.type === 'error') {
        const code = /maximum number of active sessions/i.test(msg.message || '') ? 'session-limit' : 'protocol';
        entry.reject(
          new BiDiSessionError(code, `${msg.error || 'error'}: ${msg.message || 'BiDi command failed'}`, {
            bidiError: msg.error,
            stacktrace: msg.stacktrace,
            method: entry.method,
          }),
        );
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.type === 'event' && msg.method) {
      emitEvent(msg.method, msg.params || {});
    }
  }

  function rawSend(method, params = {}, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS) {
    if (!ws || ws.readyState !== 1) {
      return Promise.reject(new BiDiSessionError('connection-closed', 'WebDriver BiDi socket is not open'));
    }
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        inflight.delete(id);
        reject(new BiDiSessionError('timeout', `BiDi command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      inflight.set(id, { resolve, reject, timer, method });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        inflight.delete(id);
        reject(new BiDiSessionError('connection-closed', err?.message || 'Failed to send BiDi frame'));
      }
    });
  }

  async function ensureSession() {
    if (sessionId && ws && ws.readyState === 1) return sessionId;
    if (connectPromise) return connectPromise;

    connectPromise = (async () => {
      const socket = wsFactory(url);
      ws = socket;

      await new Promise((resolve, reject) => {
        let settled = false;
        const onOpen = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const onError = (err) => {
          const errorObj = err instanceof Error ? err : new Error(err?.message || 'WebSocket connection failed');
          if (!settled) {
            settled = true;
            reject(new BiDiSessionError('connection-closed', `Cannot connect to Zen BiDi at ${url}: ${errorObj.message}`));
          }
          rejectAllInflight(errorObj.message);
        };
        const onClose = () => {
          sessionId = null;
          ws = null;
          if (!settled) {
            settled = true;
            reject(new BiDiSessionError('connection-closed', `Zen BiDi socket closed before session opened (${url})`));
          }
          rejectAllInflight('Zen BiDi WebSocket disconnected');
        };
        const onMessage = (ev) => handleMessage(ev?.data !== undefined ? ev.data : ev);

        if (typeof socket.on === 'function') {
          socket.once('open', onOpen);
          socket.on('error', onError);
          socket.on('close', onClose);
          socket.on('message', onMessage);
        } else {
          socket.addEventListener('open', onOpen, { once: true });
          socket.addEventListener('error', onError);
          socket.addEventListener('close', onClose);
          socket.addEventListener('message', onMessage);
        }
      });

      const created = await rawSend('session.new', {
        capabilities: {
          alwaysMatch: {
            unhandledPromptBehavior: UNHANDLED_PROMPT_BEHAVIOR,
          },
        },
      });
      sessionId = created.sessionId;
      return sessionId;
    })();

    try {
      return await connectPromise;
    } catch (err) {
      sessionId = null;
      if (ws) {
        try {
          ws.close();
        } catch {}
        ws = null;
      }
      throw err;
    } finally {
      connectPromise = null;
    }
  }

  async function send(method, params = {}, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS) {
    await ensureSession();
    return rawSend(method, params, timeoutMs);
  }

  function onEvent(method, handler) {
    let set = listeners.get(method);
    if (!set) {
      set = new Set();
      listeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) listeners.delete(method);
    };
  }

  function once(method, predicate = () => true, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      let off = () => {};
      const timer = setTimeout(() => {
        off();
        reject(new BiDiSessionError('timeout', `Timed out waiting for BiDi event ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      off = onEvent(method, (params) => {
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
    if (!ws) {
      sessionId = null;
      return;
    }
    const activeWs = ws;
    const hadSession = Boolean(sessionId);
    if (hadSession && activeWs.readyState === 1) {
      try {
        await rawSend('session.end', {}, 2000);
      } catch {}
    }
    sessionId = null;
    ws = null;
    rejectAllInflight('BiDi transport closed');
    try {
      activeWs.close(1000, 'mcp-shutdown');
    } catch {}
  }

  return {
    ensureSession,
    send,
    onEvent,
    once,
    close,
    isConnected: () => Boolean(sessionId && ws && ws.readyState === 1),
    getSessionId: () => sessionId,
  };
}
