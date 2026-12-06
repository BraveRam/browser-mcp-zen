import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectBrokerGateway } from '../src/ipc/broker.mjs';
import { installZenExtension } from '../bin/install-zen-ext.mjs';

const ZEN_BIN = process.env.ZEN_BIN || '/home/plxor/.local/opt/zen/zen';

function startFixtureServer() {
  const htmlMain = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Zen Extension E2E</title></head>
<body>
  <h1 id="heading">Hello Zen Extension</h1>
  <p>Fixture body text for extraction.</p>
  <input id="name" type="text" placeholder="Your name" />
  <button id="btn" type="button">Click Me</button>
  <span id="count">0</span>
  <select id="sel">
    <option value="alpha">Alpha</option>
    <option value="beta">Beta</option>
  </select>
  <input id="fileInput" type="file" />
  <button id="alertBtn" type="button">Trigger Alert</button>
  <button id="fetchBtn" type="button">Fetch Data</button>
  <div id="netOut"></div>
  <script>
    window.__webdriverAtLoad = navigator.webdriver;
    let clicks = 0;
    document.getElementById('btn').addEventListener('click', (e) => {
      if (e.isTrusted) {
        clicks++;
        document.getElementById('count').textContent = String(clicks);
        console.log('btn-clicked:' + clicks);
      }
    });
    document.getElementById('name').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        document.getElementById('heading').textContent = 'Entered:' + e.target.value;
      }
    });
    document.getElementById('alertBtn').addEventListener('click', () => {
      alert('zen-alert-ok');
    });
    document.getElementById('fetchBtn').addEventListener('click', async () => {
      const r = await fetch('/api/data');
      const j = await r.json();
      document.getElementById('netOut').textContent = j.from;
    });
    window.__setDirty = (v) => {
      window.onbeforeunload = v ? (e) => { e.preventDefault(); e.returnValue = ''; } : null;
    };
  </script>
</body>
</html>`;

  const htmlPage2 = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Zen Page 2</title></head>
<body><h1>Page Two</h1></body>
</html>`;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, from: 'zen-ext-e2e' }));
      return;
    }
    if (url.pathname === '/page2') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlPage2);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(htmlMain);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function waitForSocketReady(socketPath, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(socketPath)) {
      const gw = connectBrokerGateway({ socketPath, chatId: 'health-probe' });
      try {
        await gw.call('list_tabs', {}, 5000);
        await gw.close();
        return;
      } catch {
        await gw.close().catch(() => {});
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Native host socket ${socketPath} not ready within ${timeoutMs}ms`);
}

test(
  'live headless Zen extension e2e through NativeHost + 2 concurrent chats with navigator.webdriver === false',
  { skip: !existsSync(ZEN_BIN) ? `Zen binary not found at ${ZEN_BIN}` : false, timeout: 60_000 },
  async (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'zen-ext-e2e-'));
    const fakeHome = join(tmpRoot, 'home');
    const profileDir = join(tmpRoot, 'profile');
    const nativeManifestDir = join(fakeHome, '.mozilla', 'native-messaging-hosts');
    const socketPath = join(tmpRoot, 'bmcp-zen.sock');
    const uploadPath = join(tmpRoot, 'sample.txt');
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(nativeManifestDir, { recursive: true });
    writeFileSync(uploadPath, 'hello from zen extension e2e\n', 'utf8');

    const { server: httpSrv, baseUrl } = await startFixtureServer();
    installZenExtension({ profileDir, nativeManifestDir });

    const zenProc = spawn(
      ZEN_BIN,
      ['--headless', '--no-remote', '--profile', profileDir, 'about:blank'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOME: fakeHome, ZEN_SOCKET_PATH: socketPath },
      },
    );

    let gwA = null;
    let gwB = null;

    t.after(async () => {
      await gwA?.close().catch(() => {});
      await gwB?.close().catch(() => {});
      if (zenProc.exitCode === null) {
        zenProc.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 400));
        if (zenProc.exitCode === null) zenProc.kill('SIGKILL');
      }
      await new Promise((r) => httpSrv.close(r));
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    await waitForSocketReady(socketPath);

    gwA = connectBrokerGateway({ socketPath, chatId: 'chat-alpha' });
    gwB = connectBrokerGateway({ socketPath, chatId: 'chat-beta' });

    // 1. Navigate two concurrent chats & verify tab isolation.
    const [navA, navB] = await Promise.all([
      gwA.call('navigate', { url: `${baseUrl}/` }),
      gwB.call('navigate', { url: `${baseUrl}/page2` }),
    ]);
    assert.equal(navA.url, `${baseUrl}/`, JSON.stringify(navA));
    assert.equal(navB.url, `${baseUrl}/page2`, JSON.stringify(navB));

    const listA = await gwA.call('list_tabs', {});
    const listB = await gwB.call('list_tabs', {});
    assert.equal(listA.tabs.length, 1);
    assert.equal(listB.tabs.length, 1);
    assert.notEqual(listA.tabs[0].id, listB.tabs[0].id);

    // 2. Verify navigator.webdriver === false and read page content.
    const wdCheck = await gwA.call('execute_script', {
      code: '({ wd: navigator.webdriver, atLoad: window.__webdriverAtLoad })',
    });
    assert.deepEqual(wdCheck.result, { wd: false, atLoad: false });

    const content = await gwA.call('get_page_content', { format: 'text' });
    assert.match(content.content, /Hello Zen Extension/);

    // 3. Fill + press Enter + trusted click + select option.
    const fillRes = await gwA.call('fill', { selector: '#name', value: 'Plxor' });
    assert.equal(fillRes.ok, true, JSON.stringify(fillRes));
    assert.equal(fillRes.actual, 'Plxor');

    const keyRes = await gwA.call('press_key', { key: 'Enter', selector: '#name' });
    assert.equal(keyRes.ok, true, JSON.stringify(keyRes));

    const clickRes = await gwA.call('click', { selector: '#btn' });
    assert.equal(clickRes.ok, true, JSON.stringify(clickRes));

    const selRes = await gwA.call('select_option', { selector: '#sel', value: 'beta' });
    assert.equal(selRes.ok, true, JSON.stringify(selRes));

    // 4. Execute script & read console logs.
    const evalRes = await gwA.call('execute_script', {
      code: '({ h: document.getElementById("heading").textContent, c: document.getElementById("count").textContent, s: document.getElementById("sel").value })',
    });
    assert.deepEqual(evalRes.result, { h: 'Entered:Plxor', c: '1', s: 'beta' });

    const logsRes = await gwA.call('console_logs', { count: 20 });
    assert.ok(logsRes.logs.some((l) => String(l.text).includes('btn-clicked:1')));

    // 5. Screenshot returns valid PNG data URI + viewport dimensions.
    const shot = await gwA.call('screenshot', {});
    assert.ok(shot.image.startsWith('data:image/png;base64,'));
    assert.ok(shot.viewport?.css_width > 0);
    assert.ok(shot.viewport?.image_width > 0);

    // 6. Set & get cookies scoped to 127.0.0.1.
    const setCk = await gwA.call('set_cookies', {
      cookies: [{ name: 'zen_ext_test', value: 'ok456', url: `${baseUrl}/` }],
    });
    assert.equal(setCk.results[0].ok, true, JSON.stringify(setCk));
    const getCk = await gwA.call('get_cookies', { domain: '127.0.0.1' });
    assert.ok(getCk.cookies.some((c) => c.name === 'zen_ext_test' && c.value === 'ok456'));

    // 7. File upload via zenMcpInput.setInputFiles.
    const upRes = await gwA.call('upload_file', { selector: '#fileInput', files: [uploadPath] });
    assert.equal(upRes.ok, true, JSON.stringify(upRes));
    assert.deepEqual(upRes.attached, ['sample.txt']);

    // 8. Network capture via wait_for_network.
    const netPromise = gwA.call('wait_for_network', { url_pattern: '/api/data', timeout: 5000 });
    await new Promise((r) => setTimeout(r, 80));
    await gwA.call('click', { selector: '#fetchBtn' });
    const netRes = await netPromise;
    assert.equal(netRes.ok, true, JSON.stringify(netRes));
    assert.ok(netRes.url.includes('/api/data'));
    assert.equal(netRes.status, 200);
    assert.match(String(netRes.body), /zen-ext-e2e/);

    // 9. Dialog handling (armed alert + beforeunload leave_page).
    const armRes = await gwA.call('handle_dialog', { action: 'accept' });
    assert.equal(armRes.armed, true);
    await gwA.call('click', { selector: '#alertBtn' });

    await gwA.call('execute_script', { code: 'window.__setDirty(true)' });
    const blockedNav = await gwA.call('navigate', { url: `${baseUrl}/page2` });
    assert.equal(blockedNav.error, 'beforeunload-blocked', JSON.stringify(blockedNav));
    assert.equal(blockedNav.answered_by, 'default_stay');

    const leftNav = await gwA.call('navigate', { url: `${baseUrl}/page2`, leave_page: true });
    assert.equal(leftNav.url, `${baseUrl}/page2`);

    // 10. Close tab cleanly.
    const closeRes = await gwB.call('close_tab', { tab_id: listB.tabs[0].id });
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.remaining, 0);
  },
);
