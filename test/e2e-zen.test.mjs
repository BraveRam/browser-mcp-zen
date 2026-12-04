import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBrokerDaemon, connectBrokerGateway } from '../src/ipc/broker.mjs';

const ZEN_BIN = process.env.ZEN_BIN || '/home/plxor/.local/opt/zen/zen';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForBiDiReady(port, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const sock = net.connect(port, '127.0.0.1');
      await new Promise((resolve, reject) => {
        sock.once('connect', () => {
          sock.destroy();
          resolve();
        });
        sock.once('error', reject);
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error(`Zen BiDi port ${port} did not open within ${timeoutMs}ms`);
}

function startFixtureServer() {
  const htmlMain = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Zen E2E Fixture</title></head>
<body>
  <h1 id="heading">Hello Zen BiDi</h1>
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
    let clicks = 0;
    document.getElementById('btn').addEventListener('click', () => {
      clicks++;
      document.getElementById('count').textContent = String(clicks);
      console.log('btn-clicked:' + clicks);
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
      res.end(JSON.stringify({ ok: true, from: 'zen-e2e' }));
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

test(
  'live headless Zen 1.24.3b e2e through BrokerDaemon + 2 concurrent chats',
  { skip: !existsSync(ZEN_BIN) ? `Zen binary not found at ${ZEN_BIN}` : false, timeout: 60_000 },
  async (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'zen-mcp-e2e-'));
    const profileDir = join(tmpRoot, 'profile');
    mkdirSync(profileDir, { recursive: true });
    const socketPath = join(tmpRoot, 'broker.sock');
    const uploadPath = join(tmpRoot, 'sample.txt');
    writeFileSync(uploadPath, 'hello from zen e2e\n', 'utf8');

    const port = await getFreePort();
    const { server: httpSrv, baseUrl } = await startFixtureServer();

    const zenProc = spawn(
      ZEN_BIN,
      ['--headless', '--no-remote', '--profile', profileDir, `--remote-debugging-port=${port}`, 'about:blank'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let broker = null;
    let gwA = null;
    let gwB = null;

    t.after(async () => {
      await gwA?.close().catch(() => {});
      await gwB?.close().catch(() => {});
      await broker?.close().catch(() => {});
      if (zenProc.exitCode === null) {
        zenProc.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 300));
        if (zenProc.exitCode === null) zenProc.kill('SIGKILL');
      }
      await new Promise((r) => httpSrv.close(r));
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    await waitForBiDiReady(port);
    const bidiUrl = `ws://127.0.0.1:${port}/session`;

    broker = await startBrokerDaemon({ bidiUrl, socketPath, idleGraceMs: 5000 });
    gwA = await connectBrokerGateway({ bidiUrl, socketPath, chatId: 'chat-alpha', label: 'alpha' });
    gwB = await connectBrokerGateway({ bidiUrl, socketPath, chatId: 'chat-beta', label: 'beta' });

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

    // 2. Read page content.
    const content = await gwA.call('get_page_content', { format: 'text' });
    assert.match(content.content, /Hello Zen BiDi/);

    // 3. Fill + press Enter key + click + select option.
    const fillRes = await gwA.call('fill', { selector: '#name', value: 'Plxor' });
    assert.equal(fillRes.ok, true);
    assert.equal(fillRes.actual, 'Plxor');

    const keyRes = await gwA.call('press_key', { key: 'Enter', selector: '#name' });
    assert.equal(keyRes.ok, true);

    const clickRes = await gwA.call('click', { selector: '#btn' });
    assert.equal(clickRes.ok, true);

    const selRes = await gwA.call('select_option', { selector: '#sel', value: 'beta' });
    assert.equal(selRes.ok, true);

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
      cookies: [{ name: 'zen_test', value: 'ok123', url: `${baseUrl}/` }],
    });
    assert.equal(setCk.results[0].ok, true);
    const getCk = await gwA.call('get_cookies', { domain: '127.0.0.1' });
    assert.ok(getCk.cookies.some((c) => c.name === 'zen_test' && c.value === 'ok123'));

    // 7. File upload via input.setFiles.
    const upRes = await gwA.call('upload_file', { selector: '#fileInput', files: [uploadPath] });
    assert.equal(upRes.ok, true);
    assert.deepEqual(upRes.attached, ['sample.txt']);

    // 8. Network capture via wait_for_network.
    const netPromise = gwA.call('wait_for_network', { url_pattern: '/api/data', timeout: 5000 });
    await new Promise((r) => setTimeout(r, 80));
    await gwA.call('click', { selector: '#fetchBtn' });
    const netRes = await netPromise;
    assert.equal(netRes.ok, true, JSON.stringify(netRes));
    assert.ok(netRes.url.includes('/api/data'));
    assert.equal(netRes.status, 200);
    assert.match(String(netRes.body), /zen-e2e/);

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
