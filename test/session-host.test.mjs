import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createZenSessionHost, parseContextId } from '../src/zen/session-host.mjs';

function createFakeRegistry() {
  let nextTabId = 1;
  const chats = new Map();
  const tabsById = new Map();
  const tabsByContext = new Map();
  const openPrompts = new Map();
  const armedDialogs = new Map();
  const consoleLogs = new Map();
  const networkEntries = new Map();
  let lastCreated = null;

  return {
    ensureChat(chatId, opts = {}) {
      if (!chats.has(chatId)) {
        chats.set(chatId, {
          chatId,
          label: opts.label || chatId,
          userContext: opts.userContext || 'default',
          activeTabId: null,
        });
      }
      return chats.get(chatId);
    },
    getChat: (chatId) => chats.get(chatId) || null,
    releaseChat(chatId) {
      chats.delete(chatId);
    },
    registerTab({ ownerChatId, chatId, contextId, url = 'about:blank', title = '', userContext = 'default' }) {
      const owner = ownerChatId ?? chatId;
      const existing = tabsByContext.get(contextId);
      if (existing) return existing;
      const tab = { tabId: nextTabId++, chatId: owner, ownerChatId: owner, contextId, url, title, userContext, active: false };
      tabsById.set(tab.tabId, tab);
      tabsByContext.set(contextId, tab);
      const chat = chats.get(owner);
      if (chat && chat.activeTabId == null) chat.activeTabId = tab.tabId;
      return tab;
    },
    getByTabId: (tabId) => tabsById.get(tabId) || null,
    getByContextId: (contextId) => tabsByContext.get(contextId) || null,
    listTabsForChat: (chatId) => [...tabsById.values()].filter((t) => t.chatId === chatId),
    getActiveTabForChat(chatId, explicitTabId) {
      if (explicitTabId != null) {
        const t = tabsById.get(explicitTabId);
        return t && t.chatId === chatId ? t : null;
      }
      const chat = chats.get(chatId);
      if (chat?.activeTabId != null && tabsById.has(chat.activeTabId)) {
        return tabsById.get(chat.activeTabId);
      }
      return [...tabsById.values()].find((t) => t.chatId === chatId) || null;
    },
    setActiveTab(chatId, tabId) {
      const chat = chats.get(chatId);
      if (chat) chat.activeTabId = tabId;
      for (const t of tabsById.values()) {
        if (t.chatId === chatId) t.active = t.tabId === tabId;
      }
    },
    removeTab(tabId) {
      const tab = tabsById.get(tabId);
      if (!tab) return;
      tabsById.delete(tabId);
      tabsByContext.delete(tab.contextId);
      const chat = chats.get(tab.chatId);
      if (chat && chat.activeTabId === tabId) {
        const next = [...tabsById.values()].find((t) => t.chatId === tab.chatId);
        chat.activeTabId = next ? next.tabId : null;
      }
    },
    onContextCreated(ev) {
      lastCreated = ev;
      if (ev.originalOpener && tabsByContext.has(ev.originalOpener)) {
        const openerTab = tabsByContext.get(ev.originalOpener);
        this.registerTab({
          ownerChatId: openerTab.chatId,
          contextId: ev.context,
          url: ev.url || 'about:blank',
          userContext: ev.userContext || openerTab.userContext,
        });
      }
    },
    onContextDestroyed(contextId) {
      const tab = tabsByContext.get(contextId);
      if (tab) this.removeTab(tab.tabId);
    },
    onContextNavigated(contextId, url, title) {
      const tab = tabsByContext.get(contextId);
      if (!tab) return;
      if (url !== undefined) tab.url = url;
      if (title !== undefined) tab.title = title;
    },
    reconcileTree(nodes) {
      const live = new Set((nodes || []).map((n) => n.context));
      for (const tab of [...tabsById.values()]) {
        if (!live.has(tab.contextId)) this.removeTab(tab.tabId);
      }
      for (const node of nodes || []) {
        const tab = tabsByContext.get(node.context);
        if (tab && node.url) tab.url = node.url;
      }
    },
    getNewTabForChat(chatId) {
      if (!lastCreated) return null;
      const tab = tabsByContext.get(lastCreated.context);
      return tab && tab.chatId === chatId ? { tab } : { error: 'not-ours' };
    },
    setOpenPrompt: (contextId, prompt) => openPrompts.set(contextId, prompt),
    getOpenPrompt: (contextId) => openPrompts.get(contextId) || null,
    clearOpenPrompt: (contextId) => openPrompts.delete(contextId),
    armDialog: (contextId, spec) => armedDialogs.set(contextId, spec),
    consumeArmedDialog(contextId) {
      const d = armedDialogs.get(contextId) || null;
      armedDialogs.delete(contextId);
      return d;
    },
    pushConsoleLog(contextId, entry) {
      const tab = tabsByContext.get(contextId);
      if (!tab) return;
      const list = consoleLogs.get(tab.tabId) || [];
      list.push(entry);
      consoleLogs.set(tab.tabId, list);
    },
    getConsoleLogs: (tabId, count) => (consoleLogs.get(tabId) || []).slice(-count),
    pushNetworkEntry(contextId, entry) {
      const list = networkEntries.get(contextId) || [];
      list.push(entry);
      networkEntries.set(contextId, list);
    },
    getNetworkEntries: (contextId) => networkEntries.get(contextId) || [],
    armFileDialog() {},
    onFileDialogOpened() {},
  };
}

function createFakeTransport(handler) {
  let connected = false;
  let sessionId = null;
  let tabSeq = 100;
  const listeners = new Map();
  const calls = [];
  const tabs = [];

  function emit(method, params) {
    const set = listeners.get(method);
    if (!set) return;
    for (const fn of [...set]) fn(params);
  }

  return {
    calls,
    tabs,
    emit,
    async ensureSession() {
      if (!connected) {
        connected = true;
        sessionId = `ext-${Math.random().toString(36).slice(2, 6)}`;
      }
      return sessionId;
    },
    async send(method, params = {}, timeoutMs) {
      calls.push({ method, params, timeoutMs });
      if (handler) {
        const custom = await handler({ method, params, timeoutMs, emit, tabs });
        if (custom !== undefined) return custom;
      }
      if (method === 'tabs.list') return { tabs: [...tabs] };
      if (method === 'tabs.create') {
        const id = ++tabSeq;
        const t = { id, contextId: String(id), url: params.url || 'about:blank', title: '', userContext: params.userContext || 'default' };
        tabs.push(t);
        return t;
      }
      if (method === 'tabs.close') {
        const idx = tabs.findIndex((t) => t.id === params.tabId);
        if (idx >= 0) tabs.splice(idx, 1);
        return { ok: true };
      }
      if (method === 'tabs.activate') return { ok: true };
      if (method === 'tabs.navigate') {
        const t = tabs.find((x) => x.id === params.tabId);
        if (t) t.url = params.url;
        return { ok: true, tabId: params.tabId, url: params.url };
      }
      if (method === 'script.eval') {
        return { result: 'Test Title' };
      }
      return {};
    },
    onEvent(method, fn) {
      let set = listeners.get(method);
      if (!set) {
        set = new Set();
        listeners.set(method, set);
      }
      set.add(fn);
      return () => set.delete(fn);
    },
    once() {
      return Promise.resolve({});
    },
    async close() {
      connected = false;
      sessionId = null;
    },
    isConnected: () => connected,
    getSessionId: () => sessionId,
  };
}

function createFakeScripts() {
  return {
    resolveTargetAndRect(sel) {
      return { sel };
    },
    findElementForInput(sel) {
      return sel;
    },
    armPointerGuard() {},
    readPointerGuard() {},
    armKeyGuard() {},
    readKeyGuard() {},
    armFileChangeGuard() {},
    readFileChangeGuard() {},
    readPageContent() {},
    extractListStep() {},
    fillElementValue() {},
    setDate() {},
    setCombobox() {},
    selectOption() {},
    dismissOverlays() {},
    detectCaptcha() {},
    mountAskUserOverlay() {},
    pollAskUserOverlay() {},
    unmountAskUserOverlay() {},
    inspectFileInputs() {},
    getViewportMetrics() {},
    storageOp() {},
  };
}

function makePngBase64(width, height) {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString('base64');
}

test('navigate eget_vindue falls back to tab creation with honest non-window flags', async () => {
  const transport = createFakeTransport();
  const registry = createFakeRegistry();
  const host = createZenSessionHost({ transport, registry, scripts: createFakeScripts() });

  const res = await host.dispatch('chat-1', 'navigate', {
    url: 'https://example.com',
    eget_vindue: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.eget_vindue, true);
  assert.equal(res.fokuseret, false);
  assert.equal(res.placeret_som_bedt, false);
  assert.equal(res.tabId, res.tab_id);
  assert.match(res.note, /does not support creating separate OS windows/);
});

test('navigate reuses sole about:blank tab even when new_tab is true', async () => {
  const transport = createFakeTransport();
  const registry = createFakeRegistry();
  const host = createZenSessionHost({ transport, registry, scripts: createFakeScripts() });

  const blankRes = await host.dispatch('chat-1', 'navigate', { url: 'about:blank' });
  const createCountBefore = transport.calls.filter((c) => c.method === 'tabs.create').length;
  assert.equal(createCountBefore, 1);

  const res = await host.dispatch('chat-1', 'navigate', {
    url: 'https://example.org',
    new_tab: true,
  });

  assert.equal(res.tab_id, blankRes.tab_id);
  assert.equal(transport.calls.filter((c) => c.method === 'tabs.create').length, 1);
});

test('navigate handles beforeunload with Stay by default and allows Leave with leave_page: true', async () => {
  let rejectNav;
  const transport = createFakeTransport(async ({ method, params, emit }) => {
    if (method === 'tabs.navigate') {
      if (params.url === 'https://next.example/stay') {
        queueMicrotask(() => {
          emit('prompt.opened', {
            contextId: String(params.tabId),
            tabId: params.tabId,
            type: 'beforeunload',
            message: 'Leave site?',
          });
        });
        return new Promise((_, reject) => {
          rejectNav = reject;
        });
      }
      if (params.url === 'https://next.example/leave') {
        queueMicrotask(() => {
          emit('prompt.opened', {
            contextId: String(params.tabId),
            tabId: params.tabId,
            type: 'beforeunload',
            message: 'Leave site?',
          });
        });
        return new Promise((resolve) => {
          setTimeout(() => resolve({ ok: true, tabId: params.tabId, url: params.url }), 25);
        });
      }
    }
    if (method === 'dialog.handle' && !params.accept && rejectNav) {
      rejectNav(new Error('Beforeunload prompt was rejected'));
      return { ok: true };
    }
    return undefined;
  });

  const registry = createFakeRegistry();
  const host = createZenSessionHost({ transport, registry, scripts: createFakeScripts() });

  await host.dispatch('chat-1', 'navigate', { url: 'https://form.example/edit' });

  const blocked = await host.dispatch('chat-1', 'navigate', { url: 'https://next.example/stay' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'beforeunload-blocked');
  assert.equal(blocked.answered_by, 'default_stay');
  assert.equal(blocked.sent, true);
  assert.equal(blocked.url, 'https://form.example/edit');

  const promptCalls = transport.calls.filter((c) => c.method === 'dialog.handle');
  assert.equal(promptCalls.at(-1).params.accept, false);

  const left = await host.dispatch('chat-1', 'navigate', {
    url: 'https://next.example/leave',
    leave_page: true,
  });
  assert.equal(left.ok, true);
  assert.equal(left.url, 'https://next.example/leave');
  assert.equal(transport.calls.filter((c) => c.method === 'dialog.handle').at(-1).params.accept, true);
});

test('cookie handlers enforce open-tab domain policy and map no_restriction', async () => {
  const storedCookies = [
    { name: 'sid', value: 'sec-123', domain: '.stripe.com', path: '/', secure: true },
    { name: 'other', value: 'nope', domain: 'github.com', path: '/', secure: true },
    { name: 'http_sec', value: 'leak', domain: 'plain.example', path: '/', secure: true },
    { name: 'http_pub', value: 'ok', domain: 'plain.example', path: '/', secure: false },
  ];

  const transport = createFakeTransport(async ({ method }) => {
    if (method === 'cookies.get') return { cookies: storedCookies };
    if (method === 'cookies.set') return { ok: true };
    return undefined;
  });

  const registry = createFakeRegistry();
  const host = createZenSessionHost({ transport, registry, scripts: createFakeScripts() });

  await host.dispatch('chat-1', 'navigate', { url: 'https://dashboard.stripe.com/home' });
  await host.dispatch('chat-1', 'navigate', { url: 'http://plain.example/app', new_tab: true });

  const deniedRead = await host.dispatch('chat-1', 'get_cookies', { domain: 'github.com' });
  assert.equal(deniedRead.ok, false);
  assert.equal(deniedRead.error, 'domain-not-in-session');

  const stripeRead = await host.dispatch('chat-1', 'get_cookies', { domain: '.stripe.com' });
  assert.deepEqual(stripeRead.cookies, [{ name: 'sid', value: 'sec-123', domain: '.stripe.com', path: '/' }]);

  const plainRead = await host.dispatch('chat-1', 'get_cookies', { domain: 'plain.example' });
  assert.deepEqual(plainRead.cookies, [{ name: 'http_pub', value: 'ok', domain: 'plain.example', path: '/' }]);

  const writeRes = await host.dispatch('chat-1', 'set_cookies', {
    cookies: [
      { name: 'cross', value: '1', domain: '.stripe.com', sameSite: 'no_restriction' },
      { name: 'evil', value: '2', domain: 'evil.com', sameSite: 'lax' },
    ],
  });

  assert.equal(writeRes.results[0].ok, true);
  assert.equal(writeRes.results[1].ok, false);
  assert.equal(writeRes.results[1].error, 'domain-not-in-session');

  const setCall = transport.calls.find((c) => c.method === 'cookies.set');
  assert.equal(setCall.params.sameSite, 'no_restriction');
  assert.equal(setCall.params.name, 'cross');
});

test('upload_file uses input.setFiles with selector directly', async () => {
  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'script.call') {
      if (params.fnSource.includes('armFileChangeGuard')) {
        return { result: { armed: true } };
      }
      if (params.fnSource.includes('readFileChangeGuard')) {
        return { result: { currentFiles: ['report.pdf'], seenInField: ['report.pdf'] } };
      }
      return { result: undefined };
    }
    if (method === 'input.setFiles') return { ok: true, files: ['report.pdf'] };
    return undefined;
  });

  const registry = createFakeRegistry();
  const host = createZenSessionHost({ transport, registry, scripts: createFakeScripts() });

  await host.dispatch('chat-1', 'navigate', { url: 'https://upload.example/form' });
  const res = await host.dispatch('chat-1', 'upload_file', {
    selector: '#file-input',
    files: ['/work/report.pdf'],
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.attached, ['report.pdf']);
  const setFilesCall = transport.calls.find((c) => c.method === 'input.setFiles');
  assert.ok(setFilesCall);
  assert.equal(setFilesCall.params.selector, '#file-input');
  assert.deepEqual(setFilesCall.params.files, ['/work/report.pdf']);
});

test('screenshot parses PNG IHDR dimensions and merges viewport metrics', async () => {
  const pngBase64 = makePngBase64(2560, 1440);
  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'tabs.capture') return { dataUrl: `data:image/png;base64,${pngBase64}` };
    if (method === 'script.call' && params.fnSource.includes('getViewportMetrics')) {
      return { result: { css_width: 1280, css_height: 720, device_pixel_ratio: 2 } };
    }
    return undefined;
  });

  const registry = createFakeRegistry();
  const host = createZenSessionHost({ transport, registry, scripts: createFakeScripts() });

  await host.dispatch('chat-1', 'navigate', { url: 'https://app.example' });
  const shot = await host.dispatch('chat-1', 'screenshot', {});

  assert.equal(shot.image, `data:image/png;base64,${pngBase64}`);
  assert.deepEqual(shot.viewport, {
    css_width: 1280,
    css_height: 720,
    device_pixel_ratio: 2,
    image_width: 2560,
    image_height: 1440,
  });
});

test('InputMutex does not block navigate while ask_user is polling, and serializes concurrent inputs', async () => {
  let pollCount = 0;
  let releaseAsk;
  const askDoneGate = new Promise((r) => {
    releaseAsk = r;
  });
  const activeInputs = [];
  let maxConcurrentInputs = 0;
  let currentInputs = 0;

  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'script.call') {
      const fn = params.fnSource;
      if (fn.includes('pollAskUserOverlay')) {
        pollCount++;
        if (pollCount >= 2) {
          return { result: { status: 'done', values: { otp: '999' } } };
        }
        return { result: { status: 'pending' } };
      }
      if (fn.includes('resolveTargetAndRect')) {
        return { result: { found: true, center: { x: 10, y: 20 }, tag: 'BUTTON' } };
      }
      if (fn.includes('readPointerGuard')) {
        return { result: { landed: true } };
      }
      return { result: undefined };
    }
    if (method === 'input.mouse') {
      currentInputs++;
      maxConcurrentInputs = Math.max(maxConcurrentInputs, currentInputs);
      activeInputs.push(params.tabId);
      await new Promise((r) => setTimeout(r, 20));
      currentInputs--;
      return { ok: true };
    }
    return undefined;
  });

  const registry = createFakeRegistry();
  const host = createZenSessionHost({ transport, registry, scripts: createFakeScripts() });

  await host.dispatch('chat-a', 'navigate', { url: 'https://app-a.example' });
  await host.dispatch('chat-b', 'navigate', { url: 'https://app-b.example' });

  const askPromise = host
    .dispatch('chat-a', 'ask_user', { message: 'Enter OTP', timeout: 5000 })
    .finally(releaseAsk);

  const navB = await host.dispatch('chat-b', 'navigate', { url: 'https://app-b.example/next' });
  assert.equal(navB.ok, true);

  const [clickA, clickB] = await Promise.all([
    host.dispatch('chat-a', 'click', { selector: '#btn-a' }),
    host.dispatch('chat-b', 'click', { selector: '#btn-b' }),
  ]);
  assert.equal(clickA.ok, true);
  assert.equal(clickB.ok, true);
  assert.equal(maxConcurrentInputs, 1);

  const askRes = await askPromise;
  await askDoneGate;
  assert.equal(askRes.acknowledged, true);
  assert.equal(askRes.action, 'done');
  assert.deepEqual(askRes.values, { otp: '999' });
});

test('closeChat closes only that chat tabs and leaves other chats intact', async () => {
  const transport = createFakeTransport();
  const registry = createFakeRegistry();
  const host = createZenSessionHost({
    transport,
    registry,
    scripts: createFakeScripts(),
    isolateContainers: true,
  });

  const origSend = transport.send.bind(transport);
  let ucSeq = 0;
  transport.send = async (method, params, timeoutMs) => {
    if (method === 'containers.create') {
      transport.calls.push({ method, params, timeoutMs });
      return { userContext: `firefox-container-${++ucSeq}` };
    }
    if (method === 'containers.remove') {
      transport.calls.push({ method, params, timeoutMs });
      return { ok: true };
    }
    return origSend(method, params, timeoutMs);
  };

  const navA = await host.dispatch('chat-a', 'navigate', { url: 'https://a.example' });
  const navB = await host.dispatch('chat-b', 'navigate', { url: 'https://b.example' });

  const tabA = registry.getByTabId(navA.tab_id);
  const tabB = registry.getByTabId(navB.tab_id);

  await host.closeChat('chat-a');

  const closedTabs = transport.calls
    .filter((c) => c.method === 'tabs.close')
    .map((c) => String(c.params.tabId));
  assert.deepEqual(closedTabs, [tabA.contextId]);
  assert.equal(registry.listTabsForChat('chat-a').length, 0);
  assert.equal(registry.listTabsForChat('chat-b').length, 1);
  assert.equal(registry.getByTabId(tabB.tabId).url, 'https://b.example');

  const removedUc = transport.calls
    .filter((c) => c.method === 'containers.remove')
    .map((c) => c.params.userContext);
  assert.deepEqual(removedUc, ['firefox-container-1']);
});

test('wait_for_network delegates to network.wait on extension', async () => {
  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'network.wait') {
      return { ok: true, url: 'https://api.example/v1/users', status: 200, mimeType: 'application/json', body: '{"ok":true}' };
    }
    if (method === 'tabs.navigate') {
      return { ok: true, tabId: params.tabId, url: params.url };
    }
    return undefined;
  });

  const host = createZenSessionHost({
    transport,
    registry: createFakeRegistry(),
    scripts: createFakeScripts(),
  });
  await host.dispatch('chat-1', 'navigate', { url: 'https://api.example' });

  const netRes = await host.dispatch('chat-1', 'wait_for_network', {
    url_pattern: '/v1/users',
    timeout: 2000,
  });

  assert.equal(netRes.ok, true);
  assert.equal(netRes.status, 200);
  assert.equal(netRes.body, '{"ok":true}');
});

test('parseContextId parses top-level tabId and subframe tabId:frameId', () => {
  assert.deepEqual(parseContextId('42'), { tabId: 42, frameId: 0 });
  assert.deepEqual(parseContextId('42:7'), { tabId: 42, frameId: 7 });
});

test('click reports covered without dispatching mouse actions, and press_key maps modifiers and Enter', async () => {
  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'script.call') {
      const fn = params.fnSource;
      if (fn.includes('resolveTargetAndRect')) {
        const sel = params.args?.[0];
        if (sel === '#covered') {
          return { result: { found: true, covered: true, covered_by: 'div.modal-backdrop', tag: 'BUTTON' } };
        }
        return { result: { found: true, center: { x: 50, y: 60 }, tag: 'BUTTON' } };
      }
      if (fn.includes('readKeyGuard')) {
        return { result: { seen: true } };
      }
      return { result: undefined };
    }
    return undefined;
  });

  const host = createZenSessionHost({
    transport,
    registry: createFakeRegistry(),
    scripts: createFakeScripts(),
  });
  await host.dispatch('chat-1', 'navigate', { url: 'https://app.example' });

  const coveredRes = await host.dispatch('chat-1', 'click', { selector: '#covered' });
  assert.equal(coveredRes.ok, false);
  assert.equal(coveredRes.error, 'covered');
  assert.equal(coveredRes.covered_by, 'div.modal-backdrop');
  assert.equal(transport.calls.some((c) => c.method === 'input.mouse'), false);

  const keyRes = await host.dispatch('chat-1', 'press_key', { key: 'Enter', ctrl: true });
  assert.equal(keyRes.ok, true);
  assert.equal(keyRes.landed, true);
  const keyCall = transport.calls.find((c) => c.method === 'input.key');
  assert.equal(keyCall.params.key, 'Enter');
  assert.equal(keyCall.params.modifiers.ctrl, true);
  assert.equal(transport.calls.some((c) => c.method === 'input.releaseModifiers'), true);
});

test('execute_script runs once on exception, list_frames/select_frame target child contexts, and reattach_debugger recovers', async () => {
  let evalCount = 0;
  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'tabs.getFrames') {
      return {
        frames: [
          { frameId: 0, parentFrameId: -1, url: 'https://parent.example' },
          { frameId: 12, parentFrameId: 0, url: 'https://child.example' },
        ],
      };
    }
    if (method === 'script.eval') {
      evalCount++;
      if (params.code.includes('throw Boom')) {
        throw new Error('Error: Boom');
      }
      if (params.frameId === 12) {
        return { result: 'child-value' };
      }
      return { result: 'Title' };
    }
    return undefined;
  });

  const host = createZenSessionHost({
    transport,
    registry: createFakeRegistry(),
    scripts: createFakeScripts(),
  });
  await host.dispatch('chat-1', 'navigate', { url: 'https://parent.example' });

  const beforeEvalCount = evalCount;
  const exRes = await host.dispatch('chat-1', 'execute_script', { code: '(() => { throw Boom; })()' });
  assert.equal(exRes.ok, false);
  assert.match(exRes.error, /Boom/);
  assert.equal(evalCount - beforeEvalCount, 1);

  const frames = await host.dispatch('chat-1', 'list_frames', {});
  assert.equal(frames.frames.length, 2);
  assert.equal(frames.frames[1].frame_id, `${frames.frames[0].frame_id}:12`);

  const frameRes = await host.dispatch('chat-1', 'select_frame', { frame_index: 1, code: '1+1' });
  assert.equal(frameRes.result, 'child-value');
  assert.equal(frameRes.frame_url, 'https://child.example');

  const rec = await host.dispatch('chat-1', 'reattach_debugger', {});
  assert.equal(rec.ok, true);
});

test('fetch uses credentials omit and blocks non-https non-loopback URLs; dispatch blocks prototype keys', async () => {
  const fetchCalls = [];
  const host = createZenSessionHost({
    transport: createFakeTransport(),
    registry: createFakeRegistry(),
    scripts: createFakeScripts(),
    fetchImpl: async (url, opts) => {
      fetchCalls.push({ url, opts });
      return { ok: true, status: 200, text: async () => '{"ok":1}' };
    },
  });

  const blocked = await host.dispatch('chat-1', 'fetch', { url: 'http://example.com/secret' });
  assert.equal(blocked.ok, false);
  assert.equal(fetchCalls.length, 0);

  const okLocal = await host.dispatch('chat-1', 'fetch', { url: 'http://127.0.0.1:8080/health' });
  assert.equal(okLocal.ok, true);
  assert.equal(fetchCalls[0].opts.credentials, 'omit');

  await assert.rejects(() => host.dispatch('chat-1', 'constructor', {}), /Unknown browser method/);
});
