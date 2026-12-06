#!/usr/bin/env node
import net from 'node:net';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chmodSync, mkdirSync, unlinkSync } from 'node:fs';
import { defaultBrokerPaths } from '../src/ipc/broker.mjs';
import { createNativeTransport } from '../src/ipc/native-transport.mjs';
import { createZenSessionHost } from '../src/zen/session-host.mjs';
import { createTabRegistry } from '../src/zen/tab-registry.mjs';
import { PAGE_SCRIPTS } from '../src/zen/page-scripts.mjs';

function serializeError(err) {
  return {
    name: err?.name || 'Error',
    code: err?.code,
    message: err?.message || String(err),
    details: err?.details,
  };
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

async function prepareSocketPath(socketPath) {
  mkdirSync(dirname(socketPath), { recursive: true });
  await new Promise((resolve, reject) => {
    const probe = net.connect(socketPath);
    const done = (err) => {
      probe.removeAllListeners();
      probe.destroy();
      if (!err) {
        reject(new Error(`Native host socket already active at ${socketPath}`));
        return;
      }
      if (err.code === 'ECONNREFUSED') {
        try {
          unlinkSync(socketPath);
        } catch (unlinkErr) {
          if (unlinkErr?.code !== 'ENOENT') {
            reject(unlinkErr);
            return;
          }
        }
        resolve();
        return;
      }
      if (err.code === 'ENOENT') {
        resolve();
        return;
      }
      reject(err);
    };
    probe.once('connect', () => done(null));
    probe.once('error', (err) => done(err));
  });
}

/**
 * Starts the Native Messaging -> Unix domain socket bridge.
 * Stays alive across zero MCP clients; exits only on stdin EOF, SIGINT, or SIGTERM.
 */
export async function startNativeHost({
  stdin = process.stdin,
  stdout = process.stdout,
  socketPath = process.env.ZEN_SOCKET_PATH || defaultBrokerPaths().socketPath,
  logger = (line) => process.stderr.write(`${line}\n`),
  onShutdown,
} = {}) {
  await prepareSocketPath(socketPath);

  const clients = new Set();
  let closing = false;
  let server = null;

  const transport = createNativeTransport({
    stdin,
    stdout,
    logger,
    onClose: (reason) => {
      void shutdown(reason, 0);
    },
  });

  const sessionHost = createZenSessionHost({
    transport,
    registry: createTabRegistry(),
    scripts: PAGE_SCRIPTS,
    isolateContainers: process.env.ZEN_ISOLATE_CONTAINERS === '1',
  });

  server = net.createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }

    const client = { socket, chatId: null, closedChat: false };
    clients.add(client);

    const closeClientChatOnce = async () => {
      if (client.closedChat || !client.chatId) return;
      client.closedChat = true;
      await sessionHost.closeChat(client.chatId).catch(() => {});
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
            connected: transport.isConnected(),
            sessionId: transport.getSessionId(),
            clients: clients.size,
          },
        });
        return;
      }

      if (op === 'open_chat') {
        try {
          client.chatId = msg.chatId ?? client.chatId;
          client.closedChat = false;
          const result = await sessionHost.openChat(client.chatId, {
            ownerPid: msg.ownerPid,
            userContext: msg.userContext,
          });
          writeNdjson(socket, { id, ok: true, result });
        } catch (err) {
          writeNdjson(socket, { id, ok: false, error: serializeError(err) });
        }
        return;
      }

      if (op === 'call') {
        try {
          const targetChatId = msg.chatId ?? client.chatId;
          const result = targetChatId
            ? await sessionHost.dispatch(targetChatId, msg.method, msg.params ?? {}, msg.timeoutMs)
            : await transport.send(msg.method, msg.params ?? {}, msg.timeoutMs);
          writeNdjson(socket, { id, ok: true, result });
        } catch (err) {
          writeNdjson(socket, { id, ok: false, error: serializeError(err) });
        }
        return;
      }

      if (op === 'close_chat') {
        try {
          const targetChatId = msg.chatId ?? client.chatId;
          if (targetChatId && !client.closedChat) {
            client.closedChat = true;
            await sessionHost.closeChat(targetChatId);
          }
          client.chatId = null;
          writeNdjson(socket, { id, ok: true, result: { closed: true } });
        } catch (err) {
          writeNdjson(socket, { id, ok: false, error: serializeError(err) });
        }
        return;
      }

      writeNdjson(socket, {
        id,
        ok: false,
        error: { name: 'Error', message: `Unknown native-host op: ${String(op)}` },
      });
    });

    const onDisconnect = () => {
      clients.delete(client);
      void closeClientChatOnce();
    };
    socket.on('close', onDisconnect);
    socket.on('error', () => {});
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      try {
        chmodSync(socketPath, 0o600);
        resolve();
      } catch (err) {
        reject(err);
      }
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(socketPath);
  });

  let closePromise = null;
  async function shutdown(reason = 'shutdown', code = 0) {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);

      await transport.close().catch(() => {});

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
        unlinkSync(socketPath);
      } catch {}

      if (typeof onShutdown === 'function') {
        onShutdown(reason, code);
      }
    })();
    return closePromise;
  }

  const onSigInt = () => void shutdown('SIGINT', 0);
  const onSigTerm = () => void shutdown('SIGTERM', 0);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  return {
    socketPath,
    transport,
    close: (reason = 'closed') => shutdown(reason, 0),
    getClientCount: () => clients.size,
  };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  startNativeHost({
    onShutdown: (_reason, code) => {
      process.exit(code);
    },
  }).catch((err) => {
    process.stderr.write(`[NativeHost] fatal: ${err?.stack || err?.message || err}\n`);
    process.exit(1);
  });
}
