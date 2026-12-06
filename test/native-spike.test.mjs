import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NATIVE_HOST_NAME,
  checkZenExtension,
  defaultNativeManifestDir,
  installZenExtension,
  uninstallZenExtension,
} from '../bin/install-zen-ext.mjs';
import { startNativeHost } from '../bin/native-host.mjs';
import { encodeNativeFrame } from '../src/ipc/native-framing.mjs';

const ZEN_BIN = process.env.ZEN_BIN || '/home/plxor/.local/opt/zen/zen';

function sendSocketRpc(socketPath, payload, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    let buffer = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Socket RPC timed out (${payload.op}/${payload.method || ''})`));
    }, timeoutMs);

    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx === -1) return;
      clearTimeout(timer);
      const line = buffer.slice(0, idx).trim();
      sock.destroy();
      try {
        resolve(JSON.parse(line));
      } catch (err) {
        reject(err);
      }
    });
    sock.once('connect', () => {
      sock.write(JSON.stringify({ id: 1, ...payload }) + '\n');
    });
  });
}

async function waitForNativeHostConnected(socketPath, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(socketPath)) {
      try {
        const res = await sendSocketRpc(socketPath, { op: 'health' }, 2000);
        if (res?.ok && res.result?.connected) {
          return res.result;
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Native host did not report connected at ${socketPath} within ${timeoutMs}ms`);
}

function startFixtureServer() {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Zen Native Spike</title></head>
<body>
  <h1>Zen Native Spike</h1>
  <script>
    window.__webdriverAtLoad = navigator.webdriver;
  </script>
</body>
</html>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

test('install-zen-ext updates user.js idempotently while preserving existing lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zen-inst-'));
  const profileDir = join(dir, 'profile');
  const nativeDir = join(dir, 'native-hosts');
  mkdirSync(profileDir, { recursive: true });

  const userJsPath = join(profileDir, 'user.js');
  writeFileSync(userJsPath, '// custom user pref\nuser_pref("browser.startup.homepage", "about:blank");\n', 'utf8');

  try {
    const first = installZenExtension({ profileDir, nativeManifestDir: nativeDir });
    assert.deepEqual(first.changed, { xpi: true, manifest: true, userJs: true });

    const second = installZenExtension({ profileDir, nativeManifestDir: nativeDir });
    assert.deepEqual(second.changed, { xpi: false, manifest: false, userJs: false });

    const checkOk = checkZenExtension({ profileDir, nativeManifestDir: nativeDir });
    assert.equal(checkOk.ok, true);

    const userJs = readFileSync(userJsPath, 'utf8');
    assert.match(userJs, /user_pref\("browser\.startup\.homepage", "about:blank"\);/);
    assert.match(userJs, /user_pref\("extensions\.experiments\.enabled", true\);/);
    assert.match(userJs, /user_pref\("xpinstall\.signatures\.required", false\);/);
    assert.match(userJs, /user_pref\("extensions\.autoDisableScopes", 0\);/);

    uninstallZenExtension({ profileDir, nativeManifestDir: nativeDir });
    const afterUninstall = readFileSync(userJsPath, 'utf8');
    assert.match(afterUninstall, /user_pref\("browser\.startup\.homepage", "about:blank"\);/);
    assert.doesNotMatch(afterUninstall, /extensions\.experiments\.enabled/);
    assert.equal(checkZenExtension({ profileDir, nativeManifestDir: nativeDir }).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startNativeHost unlinks stale ECONNREFUSED socket, stays alive at 0 clients, and exits on stdin EOF', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zen-nh-'));
  const socketPath = join(dir, 'bmcp-zen.sock');

  // Create a stale socket left by a dead server.
  const staleServer = net.createServer();
  await new Promise((resolve) => staleServer.listen(socketPath, resolve));
  staleServer.close();
  // Re-create stale file path via a closed unix listener only if unlinked by close(); simulate ECONNREFUSED cleanly.
  if (!existsSync(socketPath)) {
    const tmpSrv = net.createServer();
    await new Promise((resolve) => tmpSrv.listen(socketPath, resolve));
    const fd = tmpSrv._handle;
    tmpSrv.unref();
    if (fd && typeof fd.close === 'function') fd.close();
  }

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let shutdownCalled = false;
  const host = await startNativeHost({
    stdin,
    stdout,
    socketPath,
    logger: () => {},
    onShutdown: () => {
      shutdownCalled = true;
    },
  });

  try {
    assert.equal(statSync(socketPath).mode & 0o777, 0o600);
    stdin.write(encodeNativeFrame({ v: 1, kind: 'hello', sessionId: 'nh-test' }));
    await new Promise((r) => setTimeout(r, 20));

    const health1 = await sendSocketRpc(socketPath, { op: 'health' });
    assert.equal(health1.ok, true);
    assert.equal(health1.result.connected, true);
    assert.equal(health1.result.sessionId, 'nh-test');

    // Remains alive after client disconnects (0 clients).
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(shutdownCalled, false);
    assert.equal(host.getClientCount(), 0);

    const health2 = await sendSocketRpc(socketPath, { op: 'health' });
    assert.equal(health2.ok, true);

    // Exits & unlinks socket on stdin EOF.
    stdin.end();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(shutdownCalled, true);
    assert.equal(existsSync(socketPath), false);
  } finally {
    await host.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'live headless Zen 1.24.3b loads unsigned .xpi + zenMcpInput experiment and proves navigator.webdriver === false',
  { skip: !existsSync(ZEN_BIN) ? `Zen binary not found at ${ZEN_BIN}` : false, timeout: 60_000 },
  async (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'zen-native-spike-'));
    const profileDir = join(tmpRoot, 'profile');
    mkdirSync(profileDir, { recursive: true });
    const socketPath = join(tmpRoot, 'bmcp-zen.sock');

    const nativeManifestDir = defaultNativeManifestDir();
    const manifestPath = join(nativeManifestDir, `${NATIVE_HOST_NAME}.json`);
    const hadPriorManifest = existsSync(manifestPath);
    const priorManifestBytes = hadPriorManifest ? readFileSync(manifestPath) : null;

    const { server: httpSrv, baseUrl } = await startFixtureServer();
    let zenProc = null;
    const zenStderr = [];

    t.after(async () => {
      if (zenProc && zenProc.exitCode === null) {
        zenProc.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 400));
        if (zenProc.exitCode === null) zenProc.kill('SIGKILL');
      }
      if (hadPriorManifest) {
        writeFileSync(manifestPath, priorManifestBytes);
      } else {
        rmSync(manifestPath, { force: true });
      }
      await new Promise((r) => httpSrv.close(r));
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    installZenExtension({ profileDir, nativeManifestDir });

    zenProc = spawn(
      ZEN_BIN,
      ['--headless', '--no-remote', '--profile', profileDir, baseUrl],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ZEN_SOCKET_PATH: socketPath },
      },
    );
    zenProc.stderr.on('data', (d) => zenStderr.push(d.toString('utf8')));

    const health = await waitForNativeHostConnected(socketPath, 25_000).catch((err) => {
      throw new Error(`${err.message}\nZen stderr:\n${zenStderr.join('').slice(-2000)}`);
    });
    assert.equal(health.connected, true);
    assert.ok(health.sessionId);

    const pingRes = await sendSocketRpc(socketPath, { op: 'call', method: 'ping', params: {} });
    assert.equal(pingRes.ok, true, JSON.stringify(pingRes));
    assert.equal(pingRes.result.pong, true);

    const evalRes = await sendSocketRpc(socketPath, {
      op: 'call',
      method: 'script.eval',
      params: {
        code: '({ webdriver: navigator.webdriver, atLoad: window.__webdriverAtLoad, href: location.href })',
      },
    });
    assert.equal(evalRes.ok, true, JSON.stringify(evalRes));
    assert.equal(evalRes.result.result.webdriver, false);
    assert.equal(evalRes.result.result.atLoad, false);
    assert.equal(evalRes.result.result.href, baseUrl);

    // Verify >1MB chunked RPC response from live Zen over Native Messaging.
    const bigRes = await sendSocketRpc(
      socketPath,
      {
        op: 'call',
        method: 'script.eval',
        params: { code: '"Z".repeat(1200000)' },
      },
      15_000,
    );
    assert.equal(bigRes.ok, true, JSON.stringify(bigRes));
    assert.equal(bigRes.result.result.length, 1_200_000);
  },
);
