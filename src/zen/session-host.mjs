import { BiDiSessionError, DEFAULT_TOOL_TIMEOUT_MS } from '../domain/types.mjs';
import { createNavigationHandlers } from './handlers/navigation.mjs';
import { createInputHandlers } from './handlers/input.mjs';
import { createDomScriptHandlers } from './handlers/dom-script.mjs';
import { createStorageHandlers } from './handlers/storage.mjs';

/**
 * Parse an extension context identifier (`"<tabId>"` or `"<tabId>:<frameId>"`) into integer IDs.
 * @param {string|number} contextId
 * @returns {{ tabId: number, frameId: number }}
 */
export function parseContextId(contextId) {
  if (typeof contextId === 'number' && Number.isInteger(contextId)) {
    return { tabId: contextId, frameId: 0 };
  }
  const raw = String(contextId ?? '').trim();
  if (!raw) {
    throw new BiDiSessionError('tab-not-responding', `Invalid contextId: ${contextId}`);
  }
  const colon = raw.indexOf(':');
  if (colon === -1) {
    const tabId = Number.parseInt(raw, 10);
    if (!Number.isInteger(tabId)) {
      throw new BiDiSessionError('tab-not-responding', `Invalid contextId: ${contextId}`);
    }
    return { tabId, frameId: 0 };
  }
  const tabId = Number.parseInt(raw.slice(0, colon), 10);
  const frameId = Number.parseInt(raw.slice(colon + 1), 10);
  if (!Number.isInteger(tabId)) {
    throw new BiDiSessionError('tab-not-responding', `Invalid contextId: ${contextId}`);
  }
  return { tabId, frameId: Number.isInteger(frameId) ? frameId : 0 };
}

export function normalizeUserContext(raw) {
  if (!raw || raw === 'firefox-default') return 'default';
  return String(raw);
}

export function toTreeNodes(tabs) {
  return (Array.isArray(tabs) ? tabs : []).map((t) => ({
    context: t.contextId ?? String(t.id ?? t.tabId),
    url: t.url || 'about:blank',
    title: t.title || '',
    userContext: normalizeUserContext(t.userContext || t.cookieStoreId),
    clientWindow: t.windowId ?? null,
    parent: null,
  }));
}

function resolveTabContextKey(ev) {
  if (ev?.tabId != null) return String(ev.tabId);
  if (typeof ev?.contextId === 'string' && ev.contextId) {
    return ev.contextId.split(':')[0];
  }
  if (ev?.id != null) return String(ev.id);
  return null;
}

function createKeyedMutex() {
  const tails = new Map();
  return async function withLock(key, fn) {
    const prev = tails.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => {
      release = r;
    });
    tails.set(key, next);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === next) tails.delete(key);
    }
  };
}

/**
 * Coordinates the live Zen WebExtension session across concurrent MCP chat sessions.
 * Owns event wiring, per-tab serialization, short global input locking, and handler routing.
 */
export function createZenSessionHost({
  transport,
  registry: initialRegistry,
  scripts: initialScripts,
  fetchImpl = globalThis.fetch,
  isolateContainers = false,
} = {}) {
  let registry = initialRegistry || null;
  let scripts = initialScripts || null;
  let subscribedSessionId = null;
  let eventsWired = false;
  let lastError = null;
  const unsubscribers = [];
  const chatContainers = new Map();
  const withTabLock = createKeyedMutex();
  const withSingleLock = createKeyedMutex();
  const promptOpenedWaiters = new Map();
  const promptClosedWaiters = new Map();
  const fileDialogWaiters = new Map();
  const networkWaiters = new Map();
  const armedResolutions = new Map();

  function addWaiter(map, key, waiter) {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(waiter);
    return () => {
      set.delete(waiter);
      if (set.size === 0) map.delete(key);
    };
  }

  function notifyWaiters(map, key, payload) {
    const set = map.get(key);
    if (!set) return;
    for (const waiter of [...set]) waiter(payload);
  }

  async function resolveDependencies() {
    if (!registry) {
      const mod = await import('./tab-registry.mjs');
      registry = mod.createTabRegistry();
    }
    if (!scripts) {
      const mod = await import('./page-scripts.mjs');
      scripts = mod.PAGE_SCRIPTS;
    }
  }

  function wireEventsOnce() {
    if (eventsWired) return;
    eventsWired = true;

    unsubscribers.push(
      transport.onEvent('tab.created', (ev) => {
        const context = resolveTabContextKey(ev);
        if (!context) return;
        registry?.onContextCreated?.({
          context,
          url: ev.url || 'about:blank',
          userContext: normalizeUserContext(ev.userContext || ev.cookieStoreId),
          clientWindow: ev.windowId ?? null,
          originalOpener: ev.openerTabId != null ? String(ev.openerTabId) : null,
        });
      }),
      transport.onEvent('tab.removed', (ev) => {
        const context = resolveTabContextKey(ev);
        if (!context) return;
        registry?.onContextDestroyed?.(context);
        notifyWaiters(promptClosedWaiters, context, { context, tabClosed: true });
      }),
      transport.onEvent('tab.navigated', (ev) => {
        if (ev?.frameId && ev.frameId > 0) return;
        const context = resolveTabContextKey(ev);
        if (!context || !ev?.url) return;
        registry?.onContextNavigated?.(context, ev.url, ev.title);
      }),
      transport.onEvent('prompt.opened', async (ev) => {
        const context = resolveTabContextKey(ev);
        if (!context) return;
        const { tabId } = parseContextId(context);
        const prompt = {
          context,
          tabId,
          type: ev.type,
          message: ev.message || '',
          defaultValue: ev.defaultValue,
        };
        registry?.setOpenPrompt?.(context, prompt);

        const armed = registry?.consumeArmedDialog?.(context);
        if (armed) {
          const accept = armed.accept ?? armed.action !== 'dismiss';
          let resolution;
          try {
            await transport.send('dialog.handle', {
              tabId,
              accept: Boolean(accept),
              ...(armed.text !== undefined && ev.type === 'prompt' ? { userText: String(armed.text) } : {}),
            });
            registry?.clearOpenPrompt?.(context);
            resolution = {
              ok: true,
              dialog_type: ev.type,
              message: prompt.message,
              action: accept ? 'accept' : 'dismiss',
              answered_by: 'armed_handle_dialog',
            };
          } catch (err) {
            resolution = { ok: false, error: err?.message || 'dialog.handle failed', dialog_type: ev.type };
          }
          armedResolutions.set(context, resolution);
          if (typeof armed.resolve === 'function') armed.resolve(resolution);
          notifyWaiters(promptOpenedWaiters, context, { ...prompt, armedResolution: resolution });
          return;
        }

        notifyWaiters(promptOpenedWaiters, context, prompt);
      }),
      transport.onEvent('prompt.closed', (ev) => {
        const context = resolveTabContextKey(ev);
        if (!context) return;
        registry?.clearOpenPrompt?.(context);
        notifyWaiters(promptClosedWaiters, context, ev);
      }),
      transport.onEvent('fileDialog.opened', (ev) => {
        const context = resolveTabContextKey(ev);
        if (!context) return;
        const normalized = { ...ev, context };
        registry?.onFileDialogOpened?.(normalized);
        notifyWaiters(fileDialogWaiters, context, normalized);
      }),
      transport.onEvent('console.entry', (ev) => {
        const context = resolveTabContextKey(ev);
        if (!context) return;
        registry?.pushConsoleLog?.(context, {
          type: ev.level || ev.type || 'log',
          text: ev.text ?? '',
          timestamp: ev.timestamp ?? Date.now(),
        });
      }),
      transport.onEvent('network.request', (ev) => {
        const context = resolveTabContextKey(ev);
        if (!context) return;
        registry?.pushNetworkEntry?.(context, {
          kind: 'request',
          requestId: ev.requestId,
          url: ev.url || '',
          method: ev.method || 'GET',
          timestamp: ev.timestamp ?? Date.now(),
        });
      }),
      transport.onEvent('network.response', (ev) => {
        const context = resolveTabContextKey(ev);
        if (!context) return;
        const entry = {
          kind: 'response',
          requestId: ev.requestId,
          url: ev.url || '',
          status: ev.status,
          mimeType: ev.mimeType || '',
          headers: ev.headers || [],
          timestamp: ev.timestamp ?? Date.now(),
        };
        registry?.pushNetworkEntry?.(context, entry);
        notifyWaiters(networkWaiters, context, { event: ev, entry });
      }),
    );
  }

  async function ensureSession() {
    await resolveDependencies();
    wireEventsOnce();
    const sid = await transport.ensureSession();
    if (subscribedSessionId !== sid) {
      const res = await transport.send('tabs.list', {});
      registry.reconcileTree?.(toTreeNodes(res?.tabs));
      subscribedSessionId = sid;
    }
    return sid;
  }

  async function openChat(chatId, opts = {}) {
    await ensureSession();
    const existing = registry.getChat?.(chatId);
    if (existing) return existing;

    let userContext = normalizeUserContext(opts.userContext);
    let createdContainer = false;
    if (isolateContainers || opts.isolateContainers) {
      const res = await transport.send('containers.create', {
        name: `bmcp-${String(chatId).slice(0, 12)}`,
      });
      const uc = res?.userContext || res?.cookieStoreId;
      if (uc) {
        userContext = uc;
        createdContainer = true;
        chatContainers.set(chatId, uc);
      }
    }
    return registry.ensureChat(chatId, { ...opts, userContext, createdContainer });
  }

  async function closeChat(chatId) {
    await resolveDependencies();
    const tabs = registry.listTabsForChat ? [...registry.listTabsForChat(chatId)] : [];
    for (const tab of tabs) {
      const { tabId } = parseContextId(tab.contextId);
      await transport.send('tabs.close', { tabId }).catch(() => {});
      registry.removeTab?.(tab.tabId);
    }
    registry.releaseChat?.(chatId);

    const ownedContainer = chatContainers.get(chatId);
    if (ownedContainer) {
      chatContainers.delete(chatId);
      await transport.send('containers.remove', { userContext: ownedContainer }).catch(() => {});
    }
  }

  async function getActiveTab(chatId, { createIfMissing = true, tabId } = {}) {
    await ensureSession();
    let tab = registry.getActiveTabForChat?.(chatId, tabId);
    if (tab) return tab;

    const listRes = await transport.send('tabs.list', {});
    registry.reconcileTree?.(toTreeNodes(listRes?.tabs));
    tab = registry.getActiveTabForChat?.(chatId, tabId);
    if (tab) return tab;

    if (!createIfMissing) {
      throw new BiDiSessionError('tab-not-responding', `No active tab for chat ${chatId}`);
    }

    const chat = registry.getChat?.(chatId) || (await openChat(chatId));
    const userContext = normalizeUserContext(chat?.userContext);
    const created = await transport.send('tabs.create', {
      url: 'about:blank',
      active: false,
      ...(userContext !== 'default' ? { userContext } : {}),
    });
    const reg = registry.registerTab({
      ownerChatId: chatId,
      contextId: created.contextId ?? String(created.id ?? created.tabId),
      url: created.url || 'about:blank',
      title: created.title || '',
      userContext,
    });
    tab = reg?.tab ?? reg;
    registry.setActiveTab?.(chatId, tab.tabId);
    return tab;
  }

  async function evalScript(
    contextId,
    expression,
    { world = 'MAIN', sandbox, awaitPromise = true, timeoutMs } = {},
  ) {
    const { tabId, frameId } = parseContextId(contextId);
    const res = await transport.send(
      'script.eval',
      {
        tabId,
        ...(frameId ? { frameId } : {}),
        code: expression,
        world: sandbox ? 'ISOLATED' : world,
        ...(sandbox ? { sandbox } : {}),
        awaitPromise,
      },
      timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    );
    return res?.result;
  }

  async function callPageScript(
    contextId,
    fnOrDecl,
    args = [],
    { world = 'MAIN', sandbox, awaitPromise = true, timeoutMs } = {},
  ) {
    if (!fnOrDecl) throw new Error('Missing page script helper');
    const { tabId, frameId } = parseContextId(contextId);
    const fnSource = typeof fnOrDecl === 'function' ? fnOrDecl.toString() : String(fnOrDecl);
    const res = await transport.send(
      'script.call',
      {
        tabId,
        ...(frameId ? { frameId } : {}),
        fnSource,
        args,
        world: sandbox ? 'ISOLATED' : world,
        ...(sandbox ? { sandbox } : {}),
        awaitPromise,
      },
      timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    );
    return res?.result;
  }

  const ctx = {
    transport,
    get registry() {
      return registry;
    },
    get scripts() {
      return scripts;
    },
    fetchImpl,
    parseContextId,
    toTreeNodes,
    ensureSession,
    openChat,
    closeChat,
    getActiveTab,
    evalScript,
    callPageScript,
    withTabLock,
    withInputLock: (fn) => withSingleLock('__input__', fn),
    waitPromptOpened: (contextId, handler) => addWaiter(promptOpenedWaiters, contextId, handler),
    waitPromptClosed: (contextId, handler) => addWaiter(promptClosedWaiters, contextId, handler),
    waitFileDialog: (contextId, handler) => addWaiter(fileDialogWaiters, contextId, handler),
    waitNetworkResponse: (contextId, handler) => addWaiter(networkWaiters, contextId, handler),
    consumeArmedResolution: (contextId) => {
      const res = armedResolutions.get(contextId) || null;
      armedResolutions.delete(contextId);
      return res;
    },
    resetSubscriptionState: () => {
      subscribedSessionId = null;
    },
  };

  const handlerTable = {
    ...createNavigationHandlers(ctx),
    ...createInputHandlers(ctx),
    ...createDomScriptHandlers(ctx),
    ...createStorageHandlers(ctx),
  };

  async function dispatch(chatId, method, params = {}, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS) {
    if (!Object.hasOwn(handlerTable, method)) {
      throw new Error(`Unknown browser method: ${method}`);
    }
    try {
      await openChat(chatId);
      return await handlerTable[method]({ chatId, params: params || {}, timeoutMs });
    } catch (err) {
      lastError = err?.message || String(err);
      throw err;
    }
  }

  async function dispose() {
    while (unsubscribers.length) {
      const off = unsubscribers.pop();
      try {
        off();
      } catch {}
    }
    eventsWired = false;
    subscribedSessionId = null;
    await transport.close();
  }

  function getHealth() {
    return {
      connected: transport.isConnected(),
      sessionId: transport.getSessionId(),
      subscribed: Boolean(subscribedSessionId && subscribedSessionId === transport.getSessionId()),
      lastError,
    };
  }

  return {
    openChat,
    closeChat,
    dispatch,
    dispose,
    getHealth,
  };
}
