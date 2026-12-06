import net from 'node:net';
import os from 'node:os';
import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { BiDiSessionError, DEFAULT_TOOL_TIMEOUT_MS } from '../domain/types.mjs';
import { isPidDead } from '../mcp/vagt.mjs';

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_SPAWN_WAIT_MS = 5000;
const POLL_INTERVAL_MS = 25;

/**
 * Compute deterministic Unix socket and lockfile paths.
 * Without `bidiUrl`, returns the native-host default (`$XDG_RUNTIME_DIR/bmcp-zen.sock`).
 * With `bidiUrl`, returns a per-URL hashed socket path for BiDi broker compatibility.
 * @param {string=} bidiUrl
 * @param {string=} runtimeDir
 * @returns {{ socketPath: string, lockPath: string }}
 */
export function defaultBrokerPaths(bidiUrl, runtimeDir = process.env.XDG_RUNTIME_DIR || os.tmpdir()) {
  if (!bidiUrl) {
    return {
      socketPath: join(runtimeDir, 'bmcp-zen.sock'),
      lockPath: join(runtimeDir, 'bmcp-zen.lock'),
    };
  }
  const hash = createHash('sha256').update(String(bidiUrl)).digest('hex').slice(0, 12);
  return {
    socketPath: join(runtimeDir, `bmcp-zen-${hash}.sock`),
    lockPath: join(runtimeDir, `bmcp-zen-${hash}.lock`),
  };
}

function serializeError(err) {
  return {
    name: err?.name || 'Error',
    code: err?.code,
    message: err?.message || String(err),
    details: err?.details,
  };
}

function deserializeError(payload) {
  if (!payload || typeof payload !== 'object') {
    return new Error('Broker RPC failed');
  }
  if (payload.name === 'BiDiSessionError' && payload.code) {
    return new BiDiSessionError(payload.code, payload.message || 'BiDi session error', payload.details || {});
  }
  const err = new Error(payload.message || 'Broker RPC failed');
  if (payload.name) err.name = payload.name;
  if (payload.code !== undefined) err.code = payload.code;
  if (payload.details !== undefined) err.details = payload.details;
  return err;
}

function attachNdjsonReader(socket, onMessage) {
  let buffer = '';
  const onData = (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        try {
          onMessage(JSON.parse(line));
        } catch {}
      }
      idx = buffer.indexOf('\n');
    }
  };
  socket.on('data', onData);
  return () => socket.off('data', onData);
}

function writeNdjson(socket, payload) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  try {
    socket.write(JSON.stringify(payload) + '\n');
    return true;
  } catch {
    return false;
  }
}

async function defaultHostFactory({ bidiUrl, transportFactory }) {
  const [{ createZenSessionHost }, { createBiDiTransport }] = await Promise.all([
    import('../zen/session-host.mjs'),
    import('../bidi/transport.mjs'),
  ]);
  const transport = (transportFactory ?? createBiDiTransport)({ url: bidiUrl });
  const isolateContainers = process.env.ZEN_ISOLATE_CONTAINERS === '1';
  return createZenSessionHost({ bidiUrl, transport, transportFactory, isolateContainers });
}

/**
 * Start the single-owner Zen BiDi IPC broker daemon over a 0o600 Unix domain socket.
 * Hosts one ZenSessionHost shared across concurrent chat clients and disposes on idle or signal.
 */
export async function startBrokerDaemon({
  bidiUrl,
  socketPath,
  idleGraceMs = 5000,
  hostFactory,
  transportFactory,
} = {}) {
  const resolvedSocketPath = socketPath ?? defaultBrokerPaths(bidiUrl).socketPath;
  mkdirSync(dirname(resolvedSocketPath), { recursive: true });

  const createHost = hostFactory ?? defaultHostFactory;
  const host = await Promise.resolve(createHost({ bidiUrl, transportFactory }));

  const clients = new Set();
  let idleTimer = null;
  let closePromise = null;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleIdleShutdown = () => {
    if (closePromise || clients.size > 0) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (clients.size === 0 && !closePromise) {
        void close();
      }
    }, Math.max(0, idleGraceMs));
    idleTimer.unref?.();
  };

  const server = net.createServer((socket) => {
    if (closePromise) {
      socket.destroy();
      return;
    }

    clearIdleTimer();
    const client = {
      socket,
      chatId: null,
      closedChat: false,
    };
    clients.add(client);

    const closeClientChatOnce = async () => {
      if (client.closedChat || !client.chatId) return;
      client.closedChat = true;
      const cid = client.chatId;
      client.chatId = null;
      try {
        await host.closeChat(cid);
      } catch {}
    };

    attachNdjsonReader(socket, async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const { id, op } = msg;

      if (op === 'health') {
        writeNdjson(socket, {
          id,
          ok: true,
          result: {
            pid: process.pid,
            bidiUrl,
            clients: clients.size,
          },
        });
        return;
      }

      if (op === 'open_chat') {
        try {
          client.chatId = msg.chatId;
          client.closedChat = false;
          const result = await host.openChat(msg.chatId, {
            ownerPid: msg.ownerPid,
            userContext: msg.userContext,
          });
          writeNdjson(socket, { id, ok: true, result: result ?? { chatId: msg.chatId } });
        } catch (err) {
          writeNdjson(socket, { id, ok: false, error: serializeError(err) });
        }
        return;
      }

      if (op === 'call') {
        clearIdleTimer();
        const chatId = msg.chatId || client.chatId;
        if (!chatId) {
          writeNdjson(socket, {
            id,
            ok: false,
            error: { name: 'Error', message: 'chatId is required before call' },
          });
          return;
        }
        try {
          const result = await host.dispatch(chatId, msg.method, msg.params ?? {}, msg.timeoutMs);
          writeNdjson(socket, { id, ok: true, result });
        } catch (err) {
          writeNdjson(socket, { id, ok: false, error: serializeError(err) });
        }
        return;
      }

      if (op === 'close_chat') {
        if (msg.chatId && msg.chatId !== client.chatId) {
          try {
            await host.closeChat(msg.chatId);
          } catch {}
        } else {
          await closeClientChatOnce();
        }
        writeNdjson(socket, { id, ok: true, result: { closed: true } });
        return;
      }

      writeNdjson(socket, {
        id,
        ok: false,
        error: { name: 'Error', message: `Unknown broker op: ${op}` },
      });
    });

    const onDisconnect = () => {
      if (!clients.has(client)) return;
      clients.delete(client);
      void closeClientChatOnce().finally(() => {
        if (clients.size === 0) {
          scheduleIdleShutdown();
        }
      });
    };

    socket.on('close', onDisconnect);
    socket.on('error', () => {});
  });

  const onSigInt = () => void close();
  const onSigTerm = () => void close();
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      try {
        chmodSync(resolvedSocketPath, 0o600);
        resolve();
      } catch (err) {
        reject(err);
      }
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(resolvedSocketPath);
  });

  function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      clearIdleTimer();
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);

      try {
        await host.dispose();
      } catch {}

      for (const client of [...clients]) {
        try {
          client.socket.destroy();
        } catch {}
      }
      clients.clear();

      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });

      try {
        unlinkSync(resolvedSocketPath);
      } catch {}
    })();
    return closePromise;
  }

  return {
    socketPath: resolvedSocketPath,
    server,
    close,
    getClientCount: () => clients.size,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryConnectSocket(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const onError = (err) => {
      socket.off('connect', onConnect);
      socket.destroy();
      reject(err);
    };
    const onConnect = () => {
      socket.off('error', onError);
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

async function acquireLock(lockPath, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {}
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;

      let stale = false;
      try {
        const raw = readFileSync(lockPath, 'utf8').trim();
        const ownerPid = Number.parseInt(raw, 10);
        if (Number.isFinite(ownerPid) && ownerPid > 1 && isPidDead(ownerPid)) {
          stale = true;
        } else if (!raw) {
          // Empty lockfile can happen briefly between openSync('wx') and writeSync.
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > 500) stale = true;
        }
      } catch (readErr) {
        if (readErr?.code === 'ENOENT') stale = false;
      }

      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch {}
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for broker lock ${lockPath}`);
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }
}

function defaultSpawnBroker({ bidiUrl, socketPath, idleGraceMs }) {
  const cliEntry = fileURLToPath(new URL('../../bin/cli.mjs', import.meta.url));
  const child = spawn(
    process.execPath,
    [
      cliEntry,
      '--broker',
      '--bidi-url',
      bidiUrl,
      '--socket',
      socketPath,
      '--idle-grace-ms',
      String(idleGraceMs),
    ],
    {
      detached: true,
      stdio: 'ignore',
    },
  );
  child.unref();
}

/**
 * Lazy Unix-socket BrowserGateway client. Defers socket connection and broker spawn
 * until the first `call(...)`.
 */
export function connectBrokerGateway({
  bidiUrl,
  socketPath,
  lockPath,
  chatId = randomUUID(),
  ownerPid = process.ppid,
  userContext,
  idleGraceMs = 5000,
  spawnBroker = null,
} = {}) {
  const defaults = defaultBrokerPaths(bidiUrl);
  const resolvedSocketPath = socketPath ?? defaults.socketPath;
  const resolvedLockPath = lockPath ?? defaults.lockPath;

  let socket = null;
  let connectPromise = null;
  let closed = false;
  let nextId = 1;
  const inflight = new Map();

  function rejectAllInflight(message) {
    for (const [id, entry] of inflight) {
      clearTimeout(entry.timer);
      inflight.delete(id);
      entry.reject(new Error(message));
    }
  }

  function sendRpc(sock, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        inflight.delete(id);
        reject(new BiDiSessionError('timeout', `Broker RPC timed out after ${timeoutMs}ms: ${payload.op}`));
      }, timeoutMs);
      inflight.set(id, { resolve, reject, timer });

      if (!writeNdjson(sock, { ...payload, id })) {
        clearTimeout(timer);
        inflight.delete(id);
        reject(new Error('Failed to write to broker socket'));
      }
    });
  }

  async function openSocketWithSpawn() {
    try {
      return await tryConnectSocket(resolvedSocketPath);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ECONNREFUSED') {
        throw err;
      }
      if (!spawnBroker) {
        throw new BiDiSessionError(
          'connection-closed',
          `Zen is not running or the browser-mcp-zen extension is not connected (${resolvedSocketPath}). Open Mozilla Zen with browser-mcp-zen installed.`,
        );
      }
    }

    const releaseLock = await acquireLock(resolvedLockPath);
    try {
      try {
        return await tryConnectSocket(resolvedSocketPath);
      } catch (err) {
        if (err?.code === 'ECONNREFUSED') {
          try {
            unlinkSync(resolvedSocketPath);
          } catch {}
        } else if (err?.code !== 'ENOENT') {
          throw err;
        }
      }

      await Promise.resolve(
        spawnBroker({
          bidiUrl,
          socketPath: resolvedSocketPath,
          idleGraceMs,
        }),
      );

      const deadline = Date.now() + DEFAULT_SPAWN_WAIT_MS;
      let lastErr = null;
      while (Date.now() < deadline) {
        if (closed) throw new Error('Gateway closed while waiting for broker');
        try {
          return await tryConnectSocket(resolvedSocketPath);
        } catch (err) {
          lastErr = err;
          if (err?.code !== 'ENOENT' && err?.code !== 'ECONNREFUSED') {
            throw err;
          }
          await sleep(POLL_INTERVAL_MS);
        }
      }
      throw new Error(
        `Timed out waiting for broker socket ${resolvedSocketPath}: ${lastErr?.message || 'unavailable'}`,
      );
    } finally {
      releaseLock();
    }
  }

  async function ensureConnected() {
    if (closed) throw new Error('BrowserGateway is closed');
    if (socket && !socket.destroyed) return socket;
    if (connectPromise) return connectPromise;

    connectPromise = (async () => {
      const sock = await openSocketWithSpawn();
      if (closed) {
        sock.destroy();
        throw new Error('BrowserGateway is closed');
      }

      attachNdjsonReader(sock, (msg) => {
        if (!msg || typeof msg !== 'object' || msg.id === undefined) return;
        const entry = inflight.get(msg.id);
        if (!entry) return;
        inflight.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(deserializeError(msg.error));
        }
      });

      sock.on('close', () => {
        if (socket === sock) socket = null;
        rejectAllInflight('Broker socket closed');
      });
      sock.on('error', () => {});

      socket = sock;
      await sendRpc(sock, { op: 'open_chat', chatId, ownerPid, userContext }, DEFAULT_TOOL_TIMEOUT_MS);
      return sock;
    })();

    try {
      return await connectPromise;
    } catch (err) {
      if (socket) {
        try {
          socket.destroy();
        } catch {}
        socket = null;
      }
      throw err;
    } finally {
      connectPromise = null;
    }
  }

  async function call(method, params = {}, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS) {
    const sock = await ensureConnected();
    return sendRpc(sock, { op: 'call', chatId, method, params, timeoutMs }, timeoutMs + 2000);
  }

  async function close() {
    if (closed) return;
    closed = true;
    const sock = socket;
    socket = null;
    if (sock && !sock.destroyed) {
      try {
        await sendRpc(sock, { op: 'close_chat', chatId }, 300);
      } catch {}
      try {
        sock.destroy();
      } catch {}
    }
    rejectAllInflight('BrowserGateway closed');
  }

  return {
    chatId,
    call,
    close,
    isConnected: () => Boolean(socket && !socket.destroyed && !closed),
  };
}

/**
 * Synchronous in-process BrowserGateway wrapping a ZenSessionHost for unit tests.
 */
export function createDirectGateway(
  host,
  { chatId = randomUUID(), userContext = 'default', ownerPid = process.ppid } = {},
) {
  let opened = false;
  let openPromise = null;
  let closed = false;

  async function ensureOpened() {
    if (closed) throw new Error('BrowserGateway is closed');
    if (opened) return;
    if (!openPromise) {
      openPromise = Promise.resolve(host.openChat(chatId, { userContext, ownerPid })).then(() => {
        opened = true;
      });
    }
    await openPromise;
  }

  return {
    chatId,
    async call(method, params = {}, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS) {
      await ensureOpened();
      return host.dispatch(chatId, method, params, timeoutMs);
    },
    async close() {
      if (closed) return;
      closed = true;
      await host.closeChat(chatId);
    },
    isConnected: () => opened && !closed,
  };
}
