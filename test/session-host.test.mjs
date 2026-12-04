import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createZenSessionHost, toBiDiArg, fromBiDiValue } from '../src/zen/session-host.mjs';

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
          chatId: openerTab.chatId,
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
      return tab && tab.chatId === chatId ? tab : { error: 'not-ours' };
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
  let ctxCounter = 0;
  const listeners = new Map();
  const calls = [];
  const treeNodes = [];

  function emit(method, params) {
    const set = listeners.get(method);
    if (!set) return;
    for (const fn of [...set]) fn(params);
  }

  return {
    calls,
    treeNodes,
    emit,
    async ensureSession() {
      if (!connected) {
        connected = true;
        sessionId = `sess-${Math.random().toString(36).slice(2, 6)}`;
      }
      return sessionId;
    },
    async send(method, params = {}, timeoutMs) {
      calls.push({ method, params, timeoutMs });
      if (handler) {
        const custom = await handler({ method, params, timeoutMs, emit, treeNodes });
        if (custom !== undefined) return custom;
      }
      if (method === 'session.subscribe') return {};
      if (method === 'browsingContext.getTree') return { nodes: treeNodes };
      if (method === 'browsingContext.create') {
        const context = `ctx-${++ctxCounter}`;
        treeNodes.push({ context, url: 'about:blank', children: [] });
        return { context };
      }
      if (method === 'browsingContext.close') {
        const idx = treeNodes.findIndex((n) => n.context === params.context);
        if (idx >= 0) treeNodes.splice(idx, 1);
        return {};
      }
      if (method === 'browsingContext.activate') return {};
      if (method === 'browsingContext.navigate') {
        const node = treeNodes.find((n) => n.context === params.context);
        if (node) node.url = params.url;
        return { navigation: 'nav-1', url: params.url };
      }
      if (method === 'script.evaluate') {
        return { type: 'success', result: toBiDiArg('Test Title') };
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
    resolveElementRef(sel) {
      return sel;
    },
    armPointerGuard() {},
    readPointerGuard() {},
    armKeyGuard() {},
    readKeyGuard() {},
    armFileChangeGuard() {},
    readFileChangeGuard() {},
    readPageContent() {},
    extractListRound() {},
    fillElementValue() {},
    setDateElement() {},
    setComboboxStep() {},
    selectOptionElement() {},
    dismissOverlaysPass() {},
    detectCaptcha() {},
    mountAskUserOverlay() {},
    pollAskUserOverlay() {},
    unmountAskUserOverlay() {},
    inspectFileInputs() {},
    getViewportMetrics() {},
    getStorageItems() {},
    setStorageItem() {},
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
    new_tab: true,
    eget_vindue: true,
  });

  const createCalls = transport.calls.filter((c) => c.method === 'browsingContext.create');
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].params.type, 'tab');
  assert.equal(res.ok, true);
  assert.equal(res.eget_vindue, true);
  assert.equal(res.fokuseret, false);
  assert.equal(res.placeret_som_bedt, false);
  assert.equal(res.tab_id, res.tabId);
  assert.match(res.note, /does not support creating separate OS windows/i);
});

test('navigate reuses sole about:blank tab even when new_tab is true', async () => {
  const transport = createFakeTransport();
  const registry = createFakeRegistry();
  const host = createZenSessionHost({ transport, registry, scripts: createFakeScripts() });

  await host.openChat('chat-1');
  transport.treeNodes.push({ context: 'ctx-blank', url: 'about:blank', children: [] });
  const blankTab = registry.registerTab({ chatId: 'chat-1', contextId: 'ctx-blank', url: 'about:blank' });

  const res = await host.dispatch('chat-1', 'navigate', {
    url: 'https://example.org',
    new_tab: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.tab_id, blankTab.tabId);
  assert.equal(transport.calls.filter((c) => c.method === 'browsingContext.create').length, 0);
});

test('navigate handles beforeunload with Stay by default and allows Leave with leave_page: true', async () => {
  let rejectNav;
  const transport = createFakeTransport(async ({ method, params, emit }) => {
    if (method === 'browsingContext.navigate') {
      if (params.url === 'https://next.example/stay') {
        queueMicrotask(() => {
          emit('browsingContext.userPromptOpened', {
            context: params.context,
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
          emit('browsingContext.userPromptOpened', {
            context: params.context,
            type: 'beforeunload',
            message: 'Leave site?',
          });
        });
        return new Promise((resolve) => {
          setTimeout(() => resolve({ navigation: 'nav-2', url: params.url }), 25);
        });
      }
    }
    if (method === 'browsingContext.handleUserPrompt' && !params.accept && rejectNav) {
      rejectNav(new Error('Navigation aborted by user prompt'));
      return {};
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

  const promptCalls = transport.calls.filter((c) => c.method === 'browsingContext.handleUserPrompt');
  assert.equal(promptCalls.at(-1).params.accept, false);

  const left = await host.dispatch('chat-1', 'navigate', {
    url: 'https://next.example/leave',
    leave_page: true,
  });
  assert.equal(left.ok, true);
  assert.equal(left.url, 'https://next.example/leave');
  assert.equal(transport.calls.filter((c) => c.method === 'browsingContext.handleUserPrompt').at(-1).params.accept, true);
});

test('cookie handlers enforce open-tab domain policy and map no_restriction to none', async () => {
  const storedCookies = [
    { name: 'sid', value: { type: 'string', value: 'sec-123' }, domain: '.stripe.com', path: '/', secure: true },
    { name: 'other', value: { type: 'string', value: 'nope' }, domain: 'github.com', path: '/', secure: true },
    { name: 'http_sec', value: { type: 'string', value: 'leak' }, domain: 'plain.example', path: '/', secure: true },
    { name: 'http_pub', value: { type: 'string', value: 'ok' }, domain: 'plain.example', path: '/', secure: false },
  ];

  const transport = createFakeTransport(async ({ method }) => {
    if (method === 'storage.getCookies') return { cookies: storedCookies };
    if (method === 'storage.setCookie') return {};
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

  const setCall = transport.calls.find((c) => c.method === 'storage.setCookie');
  assert.equal(setCall.params.cookie.sameSite, 'none');
  assert.equal(setCall.params.partition.type, 'context');
});

test('upload_file uses input.setFiles with sharedId and never browsingContext.setFiles', async () => {
  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'script.callFunction') {
      const fn = params.functionDeclaration;
      if (fn.includes('resolveElementRef')) {
        return { type: 'success', result: { type: 'node', sharedId: 'shared-file-42' } };
      }
      if (fn.includes('readFileChangeGuard')) {
        return { type: 'success', result: toBiDiArg({ attached: ['report.pdf'] }) };
      }
      return { type: 'success', result: { type: 'undefined' } };
    }
    if (method === 'input.setFiles') return {};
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
  assert.equal(transport.calls.some((c) => c.method === 'browsingContext.setFiles'), false);
  const setFilesCall = transport.calls.find((c) => c.method === 'input.setFiles');
  assert.ok(setFilesCall);
  assert.deepEqual(setFilesCall.params.element, { sharedId: 'shared-file-42' });
  assert.deepEqual(setFilesCall.params.files, ['/work/report.pdf']);
});

test('screenshot parses PNG IHDR dimensions and merges viewport metrics', async () => {
  const pngBase64 = makePngBase64(2560, 1440);
  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'browsingContext.captureScreenshot') return { data: pngBase64 };
    if (method === 'script.callFunction' && params.functionDeclaration.includes('getViewportMetrics')) {
      return {
        type: 'success',
        result: toBiDiArg({ css_width: 1280, css_height: 720, device_pixel_ratio: 2 }),
      };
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
    if (method === 'script.callFunction') {
      const fn = params.functionDeclaration;
      if (fn.includes('pollAskUserOverlay')) {
        pollCount++;
        if (pollCount >= 2) {
          return { type: 'success', result: toBiDiArg({ action: 'done', values: { otp: '999' } }) };
        }
        return { type: 'success', result: toBiDiArg({ action: 'pending' }) };
      }
      if (fn.includes('resolveTargetAndRect')) {
        return { type: 'success', result: toBiDiArg({ found: true, center: { x: 10, y: 20 }, tag: 'BUTTON' }) };
      }
      if (fn.includes('readPointerGuard')) {
        return { type: 'success', result: toBiDiArg({ landed: true }) };
      }
      return { type: 'success', result: { type: 'undefined' } };
    }
    if (method === 'input.performActions') {
      currentInputs++;
      maxConcurrentInputs = Math.max(maxConcurrentInputs, currentInputs);
      activeInputs.push(params.context);
      await new Promise((r) => setTimeout(r, 20));
      currentInputs--;
      return {};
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

  // Override createUserContext for isolated container cleanup verification.
  const origSend = transport.send.bind(transport);
  let ucSeq = 0;
  transport.send = async (method, params, timeoutMs) => {
    if (method === 'browser.createUserContext') {
      transport.calls.push({ method, params, timeoutMs });
      return { userContext: `uc-${++ucSeq}` };
    }
    if (method === 'browser.removeUserContext') {
      transport.calls.push({ method, params, timeoutMs });
      return {};
    }
    return origSend(method, params, timeoutMs);
  };

  const navA = await host.dispatch('chat-a', 'navigate', { url: 'https://a.example' });
  const navB = await host.dispatch('chat-b', 'navigate', { url: 'https://b.example' });

  const tabA = registry.getByTabId(navA.tab_id);
  const tabB = registry.getByTabId(navB.tab_id);

  await host.closeChat('chat-a');

  const closedContexts = transport.calls
    .filter((c) => c.method === 'browsingContext.close')
    .map((c) => c.params.context);
  assert.deepEqual(closedContexts, [tabA.contextId]);
  assert.equal(registry.listTabsForChat('chat-a').length, 0);
  assert.equal(registry.listTabsForChat('chat-b').length, 1);
  assert.equal(registry.getByTabId(tabB.tabId).url, 'https://b.example');

  const removedUc = transport.calls
    .filter((c) => c.method === 'browser.removeUserContext')
    .map((c) => c.params.userContext);
  assert.deepEqual(removedUc, ['uc-1']);
});

test('wait_for_network uses addDataCollector, getData, and cleans up collector', async () => {
  const transport = createFakeTransport(async ({ method, params, emit }) => {
    if (method === 'network.addDataCollector') {
      return { collector: 'col-1' };
    }
    if (method === 'network.getData') {
      return { bytes: { type: 'base64', value: Buffer.from('{"ok":true}').toString('base64') } };
    }
    if (method === 'network.removeDataCollector') {
      return {};
    }
    if (method === 'browsingContext.navigate') {
      return { navigation: 'nav-1', url: params.url };
    }
    return undefined;
  });

  const registry = createFakeRegistry();
  const host = createZenSessionHost({ transport, registry, scripts: createFakeScripts() });

  const nav = await host.dispatch('chat-1', 'navigate', { url: 'https://api.example' });
  const tab = registry.getByTabId(nav.tab_id);

  const waitPromise = host.dispatch('chat-1', 'wait_for_network', {
    url_pattern: '/v1/users',
    timeout: 2000,
  });

  await new Promise((r) => setTimeout(r, 15));
  transport.emit('network.responseCompleted', {
    context: tab.contextId,
    request: { request: 'req-9', url: 'https://api.example/v1/users', method: 'GET' },
    response: { url: 'https://api.example/v1/users', status: 200, mimeType: 'application/json' },
  });

  const netRes = await waitPromise;
  assert.equal(netRes.ok, true);
  assert.equal(netRes.status, 200);
  assert.equal(netRes.body, '{"ok":true}');
  assert.equal(transport.calls.some((c) => c.method === 'network.removeDataCollector'), true);
});

test('BiDi argument/value conversion roundtrips primitives, arrays, objects, and special numbers', () => {
  const bidi = toBiDiArg({ a: 1, b: 'x', c: [true, null, NaN] });
  assert.deepEqual(fromBiDiValue(bidi), { a: 1, b: 'x', c: [true, null, NaN] });
});

test('click reports covered without dispatching mouse actions, and press_key maps modifiers and Enter', async () => {
  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'script.callFunction') {
      const fn = params.functionDeclaration;
      if (fn.includes('resolveTargetAndRect')) {
        const sel = params.arguments?.[0]?.value;
        if (sel === '#covered') {
          return {
            type: 'success',
            result: toBiDiArg({ found: true, covered: true, covered_by: 'div.modal-backdrop', tag: 'BUTTON' }),
          };
        }
        return { type: 'success', result: toBiDiArg({ found: true, center: { x: 50, y: 60 }, tag: 'BUTTON' }) };
      }
      if (fn.includes('readKeyGuard')) {
        return { type: 'success', result: toBiDiArg({ landed: true }) };
      }
      return { type: 'success', result: { type: 'undefined' } };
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
  assert.equal(transport.calls.some((c) => c.method === 'input.performActions'), false);

  const keyRes = await host.dispatch('chat-1', 'press_key', { key: 'Enter', ctrl: true });
  assert.equal(keyRes.ok, true);
  assert.equal(keyRes.landed, true);
  const keyCall = transport.calls.find((c) => c.method === 'input.performActions');
  assert.deepEqual(
    keyCall.params.actions[0].actions.map((a) => `${a.type}:${a.value}`),
    ['keyDown:\uE009', 'keyDown:\uE007', 'keyUp:\uE007', 'keyUp:\uE009'],
  );
  assert.equal(transport.calls.some((c) => c.method === 'input.releaseActions'), true);
});

test('execute_script runs once on exception, list_frames/select_frame target child contexts, and reattach_debugger recovers', async () => {
  let treeFailOnce = true;
  let evalCount = 0;
  const transport = createFakeTransport(async ({ method, params }) => {
    if (method === 'browsingContext.getTree') {
      if (params.root) {
        return {
          nodes: [
            {
              context: params.root,
              url: 'https://parent.example',
              children: [{ context: 'frame-1', url: 'https://child.example', children: [] }],
            },
          ],
        };
      }
      if (treeFailOnce) {
        treeFailOnce = false;
        return { nodes: [] };
      }
      return { nodes: [] };
    }
    if (method === 'script.evaluate') {
      evalCount++;
      if (params.expression.includes('throw Boom')) {
        return { type: 'exception', exceptionDetails: { text: 'Error: Boom' } };
      }
      if (params.target?.context === 'frame-1') {
        return { type: 'success', result: toBiDiArg('child-value') };
      }
      return { type: 'success', result: toBiDiArg('Title') };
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
  assert.equal(frames.frames[1].frame_id, 'frame-1');

  const frameRes = await host.dispatch('chat-1', 'select_frame', { frame_index: 1, code: '1+1' });
  assert.equal(frameRes.result, 'child-value');
  assert.equal(frameRes.frame_url, 'https://child.example');

  // Force getTree failure during reattach_debugger
  const origSend = transport.send.bind(transport);
  let failHealth = true;
  transport.send = async (method, params, timeoutMs) => {
    if (method === 'browsingContext.getTree' && failHealth) {
      failHealth = false;
      throw new Error('wedged');
    }
    return origSend(method, params, timeoutMs);
  };
  const rec = await host.dispatch('chat-1', 'reattach_debugger', {});
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, true);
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

