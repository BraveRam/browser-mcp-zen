import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  connectBrokerGateway,
  createDirectGateway,
  defaultBrokerPaths,
  startBrokerDaemon,
} from '../src/ipc/broker.mjs';
import { createBrowserMcpServer } from '../src/mcp/server.mjs';
import { PROVIDER_PAGES } from '../src/mcp/tools.mjs';

function createFakeHost() {
  const opened = [];
  const dispatched = [];
  const closedChats = [];
  let disposed = 0;

  return {
    opened,
    dispatched,
    closedChats,
    get disposed() {
      return disposed;
    },
    async openChat(chatId, opts) {
      opened.push({ chatId, opts });
      return { chatId };
    },
    async dispatch(chatId, method, params, timeoutMs) {
      dispatched.push({ chatId, method, params, timeoutMs });
      if (method === 'slow_echo') {
        await new Promise((r) => setTimeout(r, 20));
      }
      return { ok: true, chatId, method, params };
    },
    async closeChat(chatId) {
      closedChats.push(chatId);
    },
    async dispose() {
      disposed += 1;
    },
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

test('defaultBrokerPaths is deterministic and distinct per bidiUrl', () => {
  const dir = '/tmp/bmcp-runtime-test';
  const a1 = defaultBrokerPaths('ws://127.0.0.1:9222/session', dir);
  const a2 = defaultBrokerPaths('ws://127.0.0.1:9222/session', dir);
  const b = defaultBrokerPaths('ws://127.0.0.1:9333/session', dir);
  assert.deepEqual(a1, a2);
  assert.notEqual(a1.socketPath, b.socketPath);
  assert.ok(a1.socketPath.startsWith(dir));
  assert.ok(a1.lockPath.startsWith(dir));
});

test('BrokerServer + concurrent connectBrokerGateway clients enforce 0o600, lazy connect, EOF cleanup, and idle dispose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bmcp-brk-'));
  const socketPath = join(dir, 'broker.sock');
  const lockPath = join(dir, 'broker.lock');
  const host = createFakeHost();

  const daemon = await startBrokerDaemon({
    bidiUrl: 'ws://127.0.0.1:9222/session',
    socketPath,
    idleGraceMs: 60,
    hostFactory: () => host,
  });

  try {
    assert.equal(statSync(socketPath).mode & 0o777, 0o600);

    const gw1 = connectBrokerGateway({
      bidiUrl: 'ws://127.0.0.1:9222/session',
      socketPath,
      lockPath,
      chatId: 'chat-1',
    });
    const gw2 = connectBrokerGateway({
      bidiUrl: 'ws://127.0.0.1:9222/session',
      socketPath,
      lockPath,
      chatId: 'chat-2',
    });

    // Lazy connect: no socket or openChat until first call().
    assert.equal(host.opened.length, 0);
    assert.equal(gw1.isConnected(), false);

    const [res1, res2] = await Promise.all([
      gw1.call('slow_echo', { n: 1 }),
      gw2.call('navigate', { url: 'https://example.com' }),
    ]);

    assert.equal(res1.chatId, 'chat-1');
    assert.equal(res2.chatId, 'chat-2');
    assert.equal(host.opened.length, 2);
    assert.equal(gw1.isConnected(), true);
    assert.equal(gw2.isConnected(), true);

    // Raw EOF on an ad-hoc client also triggers closeChat without disposing while gw2 lives.
    const rawClient = net.connect(socketPath);
    await new Promise((r) => rawClient.once('connect', r));
    rawClient.write(JSON.stringify({ id: 1, op: 'open_chat', chatId: 'chat-crash', ownerPid: 123 }) + '\n');
    await waitFor(() => host.opened.some((o) => o.chatId === 'chat-crash'));
    rawClient.destroy();
    await waitFor(() => host.closedChats.includes('chat-crash'));
    assert.equal(host.disposed, 0);

    await gw1.close();
    await waitFor(() => host.closedChats.includes('chat-1'));
    assert.equal(host.disposed, 0);

    await gw2.close();
    await waitFor(() => host.disposed === 1);
    assert.equal(existsSync(socketPath), false);
  } finally {
    await daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('connectBrokerGateway cleans stale wx lockfile and spawns broker once under concurrent race', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bmcp-lock-'));
  const socketPath = join(dir, 'broker.sock');
  const lockPath = join(dir, 'broker.lock');
  const host = createFakeHost();

  // Seed a stale lockfile owned by a non-existent PID (ESRCH).
  writeFileSync(lockPath, '999999\n');

  let spawnCount = 0;
  let spawnedDaemon = null;
  const spawnBroker = async ({ bidiUrl, socketPath: sp, idleGraceMs }) => {
    spawnCount += 1;
    spawnedDaemon = await startBrokerDaemon({
      bidiUrl,
      socketPath: sp,
      idleGraceMs,
      hostFactory: () => host,
    });
  };

  try {
    const gwA = connectBrokerGateway({
      bidiUrl: 'ws://127.0.0.1:9222/session',
      socketPath,
      lockPath,
      chatId: 'race-a',
      idleGraceMs: 500,
      spawnBroker,
    });
    const gwB = connectBrokerGateway({
      bidiUrl: 'ws://127.0.0.1:9222/session',
      socketPath,
      lockPath,
      chatId: 'race-b',
      idleGraceMs: 500,
      spawnBroker,
    });

    const [a, b] = await Promise.all([
      gwA.call('list_tabs', {}),
      gwB.call('list_tabs', {}),
    ]);
    assert.equal(a.chatId, 'race-a');
    assert.equal(b.chatId, 'race-b');
    assert.equal(spawnCount, 1);
    assert.equal(existsSync(lockPath), false);

    await gwA.close();
    await gwB.close();
  } finally {
    if (spawnedDaemon) await spawnedDaemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createDirectGateway wraps host openChat, dispatch, and closeChat', async () => {
  const host = createFakeHost();
  const gw = createDirectGateway(host, { chatId: 'direct-1', userContext: 'work', ownerPid: 42 });
  const res = await gw.call('click', { selector: '#go' }, 5000);
  assert.equal(res.chatId, 'direct-1');
  assert.equal(host.opened[0].opts.userContext, 'work');
  assert.equal(host.dispatched[0].timeoutMs, 5000);
  await gw.close();
  assert.deepEqual(host.closedChats, ['direct-1']);
});

test('createBrowserMcpServer handles local tools, fs confinement before gateway, screenshot formatting, and NAV_DIALOG_ERRORS', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'bmcp-cwd-'));
  const outside = mkdtempSync(join(tmpdir(), 'bmcp-out-'));
  const feedbackLogPath = join(cwd, '.logs', 'feedback.jsonl');

  const gatewayCalls = [];
  let nextResult = { ok: true };
  let connected = false;
  const fakeGateway = {
    chatId: 'test-chat',
    isConnected: () => connected,
    async call(method, params, timeoutMs) {
      gatewayCalls.push({ method, params, timeoutMs });
      if (typeof nextResult === 'function') return nextResult(method, params);
      return nextResult;
    },
    async close() {},
  };

  const mcp = createBrowserMcpServer({
    gateway: fakeGateway,
    cwd,
    pkgVersion: '1.2.3',
    localDeps: { feedbackLogPath },
  });

  try {
    // Unknown tool + prototype safety
    const unknown = await mcp.callToolForTest('not_a_tool', {});
    assert.equal(unknown.isError, true);
    const protoTool = await mcp.callToolForTest('constructor', {});
    assert.equal(protoTool.isError, true);

    // 1. browser_about
    const aboutRes = await mcp.callToolForTest('browser_about', {
      intent: 'bug',
      title: 'Broken tab',
    });
    const about = JSON.parse(aboutRes.content[0].text);
    assert.equal(about.name, 'Browser MCP for Mozilla Zen');
    assert.equal(about.version, '1.2.3');
    assert.match(about.submit_url, /template=bug\.yml/);

    // 2. browser_provide_feedback (idle, PII sanitization, deduplication, no Chrome extension wording)
    const fbRes = await mcp.callToolForTest('browser_provide_feedback', {
      what_happened: 'Failed for user@example.com with order 12345678',
      url: 'https://app.example.com/billing?token=secret123',
      attempted: 'Retried 987654321',
      worked: 'Fallback for admin@example.com',
    });
    const fb = JSON.parse(fbRes.content[0].text);
    assert.equal(fb.verdict, 'idle');
    assert.equal(gatewayCalls.length, 0);
    assert.doesNotMatch(fbRes.content[0].text, /chrome:\/\/extensions/);
    assert.doesNotMatch(fbRes.content[0].text, /user@example\.com/);
    assert.doesNotMatch(fbRes.content[0].text, /12345678/);
    assert.doesNotMatch(fbRes.content[0].text, /secret123/);
    assert.equal(fb.reported.url, 'https://app.example.com/billing');
    assert.equal(fb.logged_locally.logged, true);
    assert.equal(readFileSync(feedbackLogPath, 'utf8').trim().split('\n').length, 1);

    // Deduplicated on repeat
    const fbRepeat = JSON.parse(
      (await mcp.callToolForTest('browser_provide_feedback', {
        what_happened: 'Failed for other@example.com with order 87654321',
      })).content[0].text,
    );
    assert.equal(fbRepeat.logged_locally.logged, false);

    // 3. upload_file & drop_file confinement BEFORE gateway call
    const okFile = join(cwd, 'doc.txt');
    const secretFile = join(outside, 'secret.txt');
    writeFileSync(okFile, 'hello');
    writeFileSync(secretFile, 'secret');
    symlinkSync(secretFile, join(cwd, 'sym.txt'));

    const escapeUpload = await mcp.callToolForTest('browser_upload_file', {
      files: ['../secret.txt'],
    });
    assert.equal(escapeUpload.isError, true);
    assert.equal(gatewayCalls.length, 0);

    const symDrop = await mcp.callToolForTest('browser_drop_file', {
      files: ['sym.txt'],
    });
    assert.equal(symDrop.isError, true);
    assert.equal(gatewayCalls.length, 0);

    const emptyUpload = await mcp.callToolForTest('browser_upload_file', { files: [] });
    assert.equal(emptyUpload.isError, true);
    assert.equal(gatewayCalls.length, 0);

    const callerUploadArgs = { file: 'doc.txt', selector: '#up' };
    const validUpload = await mcp.callToolForTest('browser_upload_file', callerUploadArgs);
    assert.notEqual(validUpload.isError, true);
    assert.equal(gatewayCalls.length, 1);
    assert.deepEqual(gatewayCalls[0].params.files, [okFile]);
    // Must not mutate caller's input object.
    assert.equal(callerUploadArgs.file, 'doc.txt');
    assert.equal(callerUploadArgs.files, undefined);

    // 4. screenshot path confinement BEFORE gateway call + PNG write + viewportNote
    const escapeShot = await mcp.callToolForTest('browser_screenshot', {
      path: '../outside.png',
    });
    assert.equal(escapeShot.isError, true);
    assert.equal(gatewayCalls.length, 1);

    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    nextResult = {
      image: `data:image/png;base64,${pngBytes.toString('base64')}`,
      viewport: {
        css_width: 1280,
        css_height: 720,
        device_pixel_ratio: 2,
        image_width: 2560,
        image_height: 1440,
      },
    };
    const shotRes = await mcp.callToolForTest('browser_screenshot', {
      path: 'shots/capture.png',
    });
    assert.notEqual(shotRes.isError, true);
    assert.equal(shotRes.content.length, 3);
    assert.match(shotRes.content[0].text, /Screenshot successfully saved to:/);
    assert.equal(shotRes.content[1].type, 'image');
    assert.equal(shotRes.content[1].mimeType, 'image/png');
    assert.match(shotRes.content[2].text, /Viewport: 1280×720 CSS pixels, devicePixelRatio 2/);
    assert.deepEqual(readFileSync(join(cwd, 'shots/capture.png')), pngBytes);

    // Screenshot without image payload falls back to JSON text
    nextResult = { ok: false, error: 'window-covered' };
    const shotJson = await mcp.callToolForTest('browser_screenshot', {});
    assert.equal(shotJson.content[0].type, 'text');
    assert.equal(JSON.parse(shotJson.content[0].text).error, 'window-covered');

    // 5. NAV_DIALOG_ERRORS promotion
    nextResult = { ok: false, error: 'dialog-open', message: 'Alert open' };
    const navBlocked = await mcp.callToolForTest('browser_navigate', { url: 'https://example.com' });
    assert.equal(navBlocked.isError, true);

    // 6. browser_extract_token success, unknown/prototype provider, and NAV_DIALOG_ERRORS propagation
    const unknownProv = await mcp.callToolForTest('browser_extract_token', { provider: 'constructor' });
    assert.match(unknownProv.content[0].text, /Unknown provider/);

    nextResult = { ok: true, title: 'Stripe API Keys' };
    const tokenOk = await mcp.callToolForTest('browser_extract_token', { provider: 'stripe' });
    assert.notEqual(tokenOk.isError, true);
    assert.equal(gatewayCalls.at(-1).method, 'navigate');
    assert.equal(gatewayCalls.at(-1).params.url, PROVIDER_PAGES.stripe.url);
    assert.equal(gatewayCalls.at(-1).timeoutMs, 30_000);
    assert.match(tokenOk.content[0].text, /Stripe API Keys/);

    nextResult = { ok: false, error: 'beforeunload-blocked', url: 'https://example.com' };
    const tokenErr = await mcp.callToolForTest('browser_extract_token', { provider: 'stripe' });
    assert.equal(tokenErr.isError, true);
  } finally {
    await mcp.close();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('bin/cli.mjs --version prints package.json version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const out = execFileSync(process.execPath, ['bin/cli.mjs', '--version'], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
  }).trim();
  assert.equal(out, pkg.version);
});
