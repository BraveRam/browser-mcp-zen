import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installZenExtension } from '../bin/install-zen-ext.mjs';
import { PAGE_SCRIPTS } from '../src/zen/page-scripts.mjs';

const ZEN_BIN = process.env.ZEN_BIN || '/home/plxor/.local/opt/zen/zen';
const NATIVE_HOST_MODULE_URL = new URL('../bin/native-host.mjs', import.meta.url).href;

function sendSocketRpc(socketPath, payload, timeoutMs = 15_000) {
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

async function rpcCall(socketPath, method, params = {}, timeoutMs = 15_000) {
  const res = await sendSocketRpc(socketPath, { op: 'call', method, params }, timeoutMs);
  assert.equal(res.ok, true, `${method} failed: ${JSON.stringify(res)}`);
  return res.result;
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

function readEventsLog(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function waitForEvent(logPath, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = readEventsLog(logPath);
    const match = events.find(predicate);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for event in ${logPath}`);
}

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const url = req.url || '/';

    if (url === '/api/data') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, secretPayload: 'zen-native-filter-42' }));
      return;
    }

    if (url === '/page2') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Page Two</title></head>
<body>
  <h1 id="p2">Page Two Loaded</h1>
  <iframe id="subframe" src="/subframe"></iframe>
</body>
</html>`);
      return;
    }

    if (url === '/subframe') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><body><div id="sub-marker">Inside Subframe</div></body></html>`);
      return;
    }

    if (url === '/csp') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "script-src 'none';",
      });
      res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>Strict CSP</title></head>
<body><div id="csp-box">Strict CSP Page</div></body></html>`);
      return;
    }

    if (url === '/beforeunload') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>BeforeUnload</title></head>
<body>
  <button id="arm-bu" style="position:fixed;left:20px;top:20px;width:160px;height:50px;">Interact</button>
  <script>
    window.__buClicks = 0;
    document.getElementById('arm-bu').addEventListener('click', (e) => {
      window.__buClicks += 1;
    });
    window.addEventListener('beforeunload', (e) => {
      e.preventDefault();
      e.returnValue = '';
    });
  </script>
</body>
</html>`);
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Zen Native Experiment</title>
  <style>
    body { margin: 0; font-family: sans-serif; height: 2600px; }
    #click-btn { position: absolute; left: 20px; top: 20px; width: 140px; height: 48px; background: #2563eb; color: #fff; }
    #key-input { position: absolute; left: 20px; top: 90px; width: 200px; height: 32px; }
    #file-input { position: absolute; left: 20px; top: 140px; width: 220px; height: 36px; }
    #picker-input { position: absolute; left: 20px; top: 190px; width: 220px; height: 36px; }
  </style>
</head>
<body>
  <button id="click-btn">Click Me</button>
  <input id="key-input" type="text" />
  <input id="file-input" type="file" />
  <input id="picker-input" type="file" />
  <script>
    window.__webdriverAtLoad = navigator.webdriver;
    window.__mouseLog = [];
    window.__keyLog = [];

    const btn = document.getElementById('click-btn');
    for (const type of ['click', 'dblclick', 'contextmenu']) {
      btn.addEventListener(type, (e) => {
        if (type === 'contextmenu') e.preventDefault();
        window.__mouseLog.push({ type, isTrusted: e.isTrusted, button: e.button });
      });
    }

    const inp = document.getElementById('key-input');
    inp.addEventListener('keydown', (e) => {
      window.__keyLog.push({
        key: e.key,
        isTrusted: e.isTrusted,
        ctrl: e.ctrlKey,
        shift: e.shiftKey,
      });
    });

    console.log('fixture-loaded', 123);
  </script>
</body>
</html>`);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test(
  'live headless Zen exercises all zenMcpInput + background.js RPCs and events',
  { skip: !existsSync(ZEN_BIN) ? `Zen binary not found at ${ZEN_BIN}` : false, timeout: 90_000 },
  async (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'zen-native-exp-'));
    const profileDir = join(tmpRoot, 'profile');
    mkdirSync(profileDir, { recursive: true });
    const socketPath = join(tmpRoot, 'bmcp-zen.sock');
    const eventLogPath = join(tmpRoot, 'events.jsonl');
    const uploadPath = join(tmpRoot, 'sample-upload.txt');
    writeFileSync(uploadPath, 'hello zen upload\n', 'utf8');

    const tapPath = join(tmpRoot, 'native-host-tap.mjs');
    writeFileSync(
      tapPath,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { startNativeHost } from ${JSON.stringify(NATIVE_HOST_MODULE_URL)};

const eventLogPath = process.env.ZEN_TEST_EVENTS_LOG;
const host = await startNativeHost({
  onShutdown: (_reason, code) => process.exit(code),
});
for (const ev of [
  'tab.created',
  'tab.removed',
  'tab.navigated',
  'prompt.opened',
  'prompt.closed',
  'console.entry',
  'fileDialog.opened',
  'network.request',
  'network.response',
]) {
  host.transport.onEvent(ev, (params) => {
    appendFileSync(eventLogPath, JSON.stringify({ event: ev, params }) + '\\n');
  });
}
`,
      'utf8',
    );
    chmodSync(tapPath, 0o755);

    const tmpHome = join(tmpRoot, 'home');
    mkdirSync(tmpHome, { recursive: true });
    const nativeManifestDir = join(tmpHome, '.mozilla', 'native-messaging-hosts');

    const { server: httpSrv, baseUrl } = await startFixtureServer();
    let zenProc = null;
    const zenStderr = [];

    t.after(async () => {
      if (zenStderr.length) {
        // Leave available for debugging when needed
      }
      if (zenProc && zenProc.exitCode === null) {
        zenProc.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 400));
        if (zenProc.exitCode === null) zenProc.kill('SIGKILL');
      }
      await new Promise((r) => httpSrv.close(r));
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    installZenExtension({ profileDir, nativeManifestDir, nativeHostPath: tapPath });

    zenProc = spawn(
      ZEN_BIN,
      ['--headless', '--no-remote', '--profile', profileDir, 'about:blank'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HOME: tmpHome,
          ZEN_SOCKET_PATH: socketPath,
          ZEN_TEST_EVENTS_LOG: eventLogPath,
        },
      },
    );
    zenProc.stderr.on('data', (d) => zenStderr.push(d.toString('utf8')));

    const health = await waitForNativeHostConnected(socketPath, 30_000).catch((err) => {
      throw new Error(`${err.message}\nZen stderr:\n${zenStderr.join('').slice(-2000)}`);
    });
    assert.equal(health.connected, true);

    const ping = await rpcCall(socketPath, 'ping');
    assert.equal(ping.ok, true);
    assert.ok(ping.version);
    assert.ok(ping.platform);

    const createdTab = await rpcCall(socketPath, 'tabs.create', { url: 'about:blank', background: true });
    const tabId = createdTab.id;
    assert.equal(createdTab.contextId, String(tabId));

    const nav1 = await rpcCall(socketPath, 'tabs.navigate', { tabId, url: `${baseUrl}/` });
    assert.equal(nav1.ok, true, `nav1 failed: ${JSON.stringify(nav1)}`);

    const evalMain = await rpcCall(socketPath, 'script.eval', {
      tabId,
      world: 'MAIN',
      code: '({ webdriver: navigator.webdriver, atLoad: window.__webdriverAtLoad, title: document.title })',
    });
    assert.equal(evalMain.result.webdriver, false);
    assert.equal(evalMain.result.atLoad, false);
    assert.equal(evalMain.result.title, 'Zen Native Experiment');

    const consoleEv = await waitForEvent(
      eventLogPath,
      (e) => e.event === 'console.entry' && e.params.contextId === String(tabId) && e.params.text.includes('fixture-loaded 123'),
    );
    assert.equal(consoleEv.params.level, 'log');

    // Background tab capture via captureTab / drawSnapshot before activating tab.
    const bgShot = await rpcCall(socketPath, 'tabs.capture', { tabId });
    assert.ok(typeof bgShot.dataUrl === 'string' && bgShot.dataUrl.startsWith('data:image/png;base64,'));
    const bgPngBytes = Buffer.from(bgShot.dataUrl.slice('data:image/png;base64,'.length), 'base64');
    assert.equal(bgPngBytes.subarray(0, 4).toString('hex'), '89504e47');

    await rpcCall(socketPath, 'script.call', {
      tabId,
      sandbox: 'bmcp',
      fnSource: 'function(initial) { window.__bmcpTestState = { count: initial }; return window.__bmcpTestState.count; }',
      args: [10],
    });
    const call2 = await rpcCall(socketPath, 'script.call', {
      tabId,
      sandbox: 'bmcp',
      fnSource: 'function(delta) { window.__bmcpTestState.count += delta; return window.__bmcpTestState.count; }',
      args: [5],
    });
    assert.equal(call2.result, 15);

    const leakCheck = await rpcCall(socketPath, 'script.eval', {
      tabId,
      world: 'MAIN',
      code: 'typeof window.__bmcpTestState',
    });
    assert.equal(leakCheck.result, 'undefined');

    // Real PAGE_SCRIPTS pointer guard and ask-user overlay share window.__bmcp* state in sandbox 'bmcp'.
    const targetRect = await rpcCall(socketPath, 'script.call', {
      tabId,
      sandbox: 'bmcp',
      fnSource: PAGE_SCRIPTS.resolveTargetAndRect,
      args: ['#click-btn', {}],
    });
    assert.equal(targetRect.result.found, true);
    const armedGuard = await rpcCall(socketPath, 'script.call', {
      tabId,
      sandbox: 'bmcp',
      fnSource: PAGE_SCRIPTS.armPointerGuard,
      args: [targetRect.result.center.x, targetRect.result.center.y, ['click'], false],
    });
    assert.equal(armedGuard.result.armed, true);
    await rpcCall(socketPath, 'input.mouse', {
      tabId,
      mode: 'click',
      x: targetRect.result.center.x,
      y: targetRect.result.center.y,
    });
    const guardRead = await rpcCall(socketPath, 'script.call', {
      tabId,
      sandbox: 'bmcp',
      fnSource: PAGE_SCRIPTS.readPointerGuard,
      args: [],
    });
    assert.equal(guardRead.result.landed, true, `Expected landed pointer guard: ${JSON.stringify(guardRead.result)}`);

    const mounted = await rpcCall(socketPath, 'script.call', {
      tabId,
      sandbox: 'bmcp',
      fnSource: PAGE_SCRIPTS.mountAskUserOverlay,
      args: [{ askId: 'ask-test', message: 'Test overlay', fields: [] }],
    });
    assert.equal(mounted.result.mounted, true);
    const polled = await rpcCall(socketPath, 'script.call', {
      tabId,
      sandbox: 'bmcp',
      fnSource: PAGE_SCRIPTS.pollAskUserOverlay,
      args: [],
    });
    assert.equal(polled.result.status, 'pending');
    const unmounted = await rpcCall(socketPath, 'script.call', {
      tabId,
      sandbox: 'bmcp',
      fnSource: PAGE_SCRIPTS.unmountAskUserOverlay,
      args: [],
    });
    assert.equal(unmounted.result.unmounted, true);

    // 3. input.mouse (isTrusted click/double_click/right_click), input.key (Enter + text), input.wheel (scrollY > 0)
    await rpcCall(socketPath, 'input.mouse', { tabId, mode: 'click', x: 60, y: 40 });
    await rpcCall(socketPath, 'input.mouse', { tabId, mode: 'double_click', x: 60, y: 40 });
    await rpcCall(socketPath, 'input.mouse', { tabId, mode: 'right_click', x: 60, y: 40 });

    const mouseLog = await rpcCall(socketPath, 'script.eval', {
      tabId,
      code: 'window.__mouseLog',
    });
    const clickEntry = mouseLog.result.find((m) => m.type === 'click');
    const dblEntry = mouseLog.result.find((m) => m.type === 'dblclick');
    const ctxEntry = mouseLog.result.find((m) => m.type === 'contextmenu');
    assert.ok(clickEntry && clickEntry.isTrusted === true, `Expected trusted click: ${JSON.stringify(mouseLog.result)}`);
    assert.ok(dblEntry && dblEntry.isTrusted === true, `Expected trusted dblclick: ${JSON.stringify(mouseLog.result)}`);
    assert.ok(ctxEntry && ctxEntry.isTrusted === true && ctxEntry.button === 2, `Expected trusted contextmenu: ${JSON.stringify(mouseLog.result)}`);

    await rpcCall(socketPath, 'input.mouse', { tabId, mode: 'click', x: 80, y: 105 });
    await rpcCall(socketPath, 'input.key', { tabId, text: 'hello' });
    await rpcCall(socketPath, 'input.key', { tabId, key: 'Enter', modifiers: { shift: true } });
    await rpcCall(socketPath, 'input.releaseModifiers', { tabId });

    const keyCheck = await rpcCall(socketPath, 'script.eval', {
      tabId,
      code: '({ value: document.getElementById("key-input").value, log: window.__keyLog })',
    });
    assert.equal(keyCheck.result.value, 'hello');
    const enterLog = keyCheck.result.log.find((k) => k.key === 'Enter');
    assert.ok(enterLog && enterLog.isTrusted === true && enterLog.shift === true, JSON.stringify(keyCheck.result.log));

    await rpcCall(socketPath, 'tabs.activate', { tabId });
    await rpcCall(socketPath, 'script.eval', {
      tabId,
      code: 'window.__wheelLog = []; window.addEventListener("wheel", (e) => window.__wheelLog.push({ isTrusted: e.isTrusted, deltaY: e.deltaY, deltaMode: e.deltaMode, defaultPrevented: e.defaultPrevented }), { passive: true }); true',
    });
    await rpcCall(socketPath, 'input.wheel', { tabId, x: 300, y: 300, deltaX: 0, deltaY: 320 });
    const scrollAfter = await rpcCall(socketPath, 'script.eval', {
      tabId,
      code: '({ y: window.scrollY, ih: window.innerHeight, sh: document.documentElement.scrollHeight, vis: document.visibilityState, wheelLog: window.__wheelLog })',
    });
    assert.ok(scrollAfter.result.y > 0, `Expected scrollY > 0, got ${JSON.stringify(scrollAfter.result)}`);

    // 4. input.setFiles with real temp file + armFilePicker token capture
    const setFilesRes = await rpcCall(socketPath, 'input.setFiles', {
      tabId,
      selector: '#file-input',
      files: [uploadPath],
    });
    assert.equal(setFilesRes.ok, true);
    const attachedName = await rpcCall(socketPath, 'script.eval', {
      tabId,
      code: 'document.getElementById("file-input").files[0]?.name',
    });
    assert.equal(attachedName.result, 'sample-upload.txt');

    await rpcCall(socketPath, 'script.eval', { tabId, code: 'window.scrollTo(0, 0); true' });
    const pickerRect = await rpcCall(socketPath, 'script.eval', {
      tabId,
      code: '(() => { window.__pickerClicks = 0; const el = document.getElementById("picker-input"); el.addEventListener("click", (e) => { window.__pickerClicks += e.isTrusted ? 1 : 0; }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()',
    });
    await rpcCall(socketPath, 'input.armFilePicker', { tabId, timeoutMs: 5000 });
    await rpcCall(socketPath, 'input.mouse', {
      tabId,
      mode: 'click',
      x: pickerRect.result.x,
      y: pickerRect.result.y,
    });
    const pickerEv = await waitForEvent(
      eventLogPath,
      (e) => e.event === 'fileDialog.opened' && e.params.tabId === tabId,
      5000,
    ).catch(async (err) => {
      const clicks = await rpcCall(socketPath, 'script.eval', { tabId, code: 'window.__pickerClicks' });
      const evs = readEventsLog(eventLogPath).map((e) => e.event);
      throw new Error(`${err.message} (pickerClicks=${clicks.result}, events=${JSON.stringify(evs)})`);
    });
    assert.ok(pickerEv.params.token);
    await rpcCall(socketPath, 'input.setFiles', {
      tabId,
      token: pickerEv.params.token,
      files: [uploadPath],
    });
    const pickerFileName = await rpcCall(socketPath, 'script.eval', {
      tabId,
      code: 'document.getElementById("picker-input").files[0]?.name',
    });
    assert.equal(pickerFileName.result, 'sample-upload.txt');

    // 5. tabs.capture returning valid PNG data URI
    const shot = await rpcCall(socketPath, 'tabs.capture', { tabId });
    assert.ok(typeof shot.dataUrl === 'string' && shot.dataUrl.startsWith('data:image/png;base64,'));
    const pngBytes = Buffer.from(shot.dataUrl.slice('data:image/png;base64,'.length), 'base64');
    assert.equal(pngBytes.subarray(0, 4).toString('hex'), '89504e47');

    // 7a. network.wait capturing /api/data response body via filterResponseData
    const netWaitPromise = rpcCall(
      socketPath,
      'network.wait',
      { tabId, urlPattern: '/api/data', timeoutMs: 10_000 },
      12_000,
    );
    await new Promise((r) => setTimeout(r, 100));
    await rpcCall(socketPath, 'script.eval', {
      tabId,
      code: 'fetch("/api/data").then((r) => r.json())',
    });
    const netRes = await netWaitPromise;
    assert.equal(netRes.ok, true);
    assert.equal(netRes.status, 200);
    assert.match(netRes.body, /zen-native-filter-42/);

    await rpcCall(socketPath, 'script.eval', {
      tabId,
      awaitPromise: false,
      code: 'setTimeout(() => alert("hello zen alert"), 20)',
    });
    const alertEv = await waitForEvent(
      eventLogPath,
      (e) => e.event === 'prompt.opened' && e.params.tabId === tabId && e.params.type === 'alert',
    );
    assert.equal(alertEv.params.message, 'hello zen alert');
    const handledAlert = await rpcCall(socketPath, 'dialog.handle', { tabId, accept: true });
    assert.equal(handledAlert.ok, true);
    assert.equal(handledAlert.accepted, true);

    await rpcCall(socketPath, 'script.eval', {
      tabId,
      awaitPromise: false,
      code: 'setTimeout(() => { window.__promptRes = prompt("enter token", "def"); }, 20)',
    });
    const promptEv = await waitForEvent(
      eventLogPath,
      (e) => e.event === 'prompt.opened' && e.params.tabId === tabId && e.params.type === 'prompt',
    );
    assert.equal(promptEv.params.defaultValue, 'def');
    const handledPrompt = await rpcCall(socketPath, 'dialog.handle', {
      tabId,
      accept: true,
      userText: 'zen-prompt-ok',
    });
    assert.equal(handledPrompt.ok, true);
    const promptVal = await rpcCall(socketPath, 'script.eval', { tabId, code: 'window.__promptRes' });
    assert.equal(promptVal.result, 'zen-prompt-ok');

    // 6b. dialog.handle blocking beforeunload (accept: false)
    const navBu = await rpcCall(socketPath, 'tabs.navigate', { tabId, url: `${baseUrl}/beforeunload` });
    assert.equal(navBu.ok, true, `navBu failed: ${JSON.stringify(navBu)}`);
    await rpcCall(socketPath, 'input.mouse', { tabId, mode: 'click', x: 50, y: 40 });
    const buClicks = await rpcCall(socketPath, 'script.eval', { tabId, code: 'window.__buClicks' });
    assert.equal(buClicks.result, 1);
    const navBlocked = await rpcCall(
      socketPath,
      'tabs.navigate',
      { tabId, url: `${baseUrl}/page2`, timeoutMs: 5000 },
      7000,
    );
    assert.equal(
      navBlocked.ok,
      false,
      `navBlocked: ${JSON.stringify(navBlocked)}; prompts=${JSON.stringify(readEventsLog(eventLogPath).filter((e) => e.event.startsWith('prompt.')))}`,
    );
    assert.equal(
      navBlocked.error,
      'dialog-open',
      `navBlocked: ${JSON.stringify(navBlocked)}; prompts=${JSON.stringify(readEventsLog(eventLogPath).filter((e) => e.event.startsWith('prompt.')))}`,
    );
    assert.equal(navBlocked.dialogType, 'beforeunload');

    const handledBu = await rpcCall(socketPath, 'dialog.handle', { tabId, accept: false });
    assert.equal(handledBu.ok, true);
    assert.equal(handledBu.accepted, false);

    // Confirm tab stayed on /beforeunload
    const stayedUrl = await rpcCall(socketPath, 'script.eval', { tabId, code: 'location.pathname' });
    assert.equal(stayedUrl.result, '/beforeunload');

    // Re-arm user activation, trigger beforeunload again, and accept to proceed to /page2.
    await rpcCall(socketPath, 'input.mouse', { tabId, mode: 'click', x: 50, y: 40 });
    const navPage2 = await rpcCall(socketPath, 'tabs.navigate', { tabId, url: `${baseUrl}/page2` });
    assert.equal(navPage2.ok, false);
    assert.equal(navPage2.dialogType, 'beforeunload');
    await rpcCall(socketPath, 'dialog.handle', { tabId, accept: true });
    await waitForEvent(
      eventLogPath,
      (e) => e.event === 'tab.navigated' && e.params.tabId === tabId && e.params.url.endsWith('/page2'),
    );

    const framesRes = await rpcCall(socketPath, 'tabs.getFrames', { tabId });
    assert.ok(framesRes.frames.length >= 2, `Expected >=2 frames, got ${JSON.stringify(framesRes)}`);
    const childFrame = framesRes.frames.find((f) => f.frameId > 0);
    assert.ok(childFrame && childFrame.contextId === `${tabId}:${childFrame.frameId}`);
    const frameEval = await rpcCall(socketPath, 'script.eval', {
      contextId: childFrame.contextId,
      code: 'document.getElementById("sub-marker")?.textContent',
    });
    assert.equal(frameEval.result, 'Inside Subframe');

    // Verify sandbox + MAIN bypass strict CSP
    await rpcCall(socketPath, 'tabs.navigate', { tabId, url: `${baseUrl}/csp` });
    const cspMain = await rpcCall(socketPath, 'script.eval', {
      tabId,
      world: 'MAIN',
      code: 'document.getElementById("csp-box")?.textContent',
    });
    assert.equal(cspMain.result, 'Strict CSP Page');
    const cspSandbox = await rpcCall(socketPath, 'script.eval', {
      tabId,
      sandbox: 'bmcp',
      code: '(window.__cspVar = 99)',
    });
    assert.equal(cspSandbox.result, 99);

    // Cookies & Containers & Tab lifecycle
    const cookieSet = await rpcCall(socketPath, 'cookies.set', {
      url: `${baseUrl}/`,
      name: 'bmcp_cookie',
      value: 'v123',
      secure: false,
    });
    assert.equal(cookieSet.ok, true);
    const cookieGet = await rpcCall(socketPath, 'cookies.get', { url: `${baseUrl}/` });
    assert.ok(cookieGet.cookies.some((c) => c.name === 'bmcp_cookie' && c.value === 'v123'));

    const container = await rpcCall(socketPath, 'containers.create', { name: 'bmcp-test-ct' });
    assert.ok(container.cookieStoreId);
    await rpcCall(socketPath, 'containers.remove', { cookieStoreId: container.cookieStoreId });

    await rpcCall(socketPath, 'tabs.activate', { tabId });
    const listRes = await rpcCall(socketPath, 'tabs.list', {});
    assert.ok(listRes.tabs.some((tEntry) => tEntry.id === tabId && tEntry.active === true));
    await rpcCall(socketPath, 'tabs.close', { tabId });

    await waitForEvent(
      eventLogPath,
      (e) => e.event === 'tab.removed' && e.params.tabId === tabId,
    );
  },
);
