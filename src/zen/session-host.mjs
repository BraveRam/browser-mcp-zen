import { BiDiSessionError, DEFAULT_TOOL_TIMEOUT_MS } from '../domain/types.mjs';
import { createNavigationHandlers } from './handlers/navigation.mjs';
import { createInputHandlers } from './handlers/input.mjs';
import { createDomScriptHandlers } from './handlers/dom-script.mjs';
import { createStorageHandlers } from './handlers/storage.mjs';

const BIDI_EVENTS = Object.freeze([
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.navigationStarted',
  'browsingContext.load',
  'browsingContext.userPromptOpened',
  'browsingContext.userPromptClosed',
  'input.fileDialogOpened',
  'log.entryAdded',
  'network.beforeRequestSent',
  'network.responseCompleted',
]);

/** Convert a plain JS argument into a W3C WebDriver BiDi RemoteValue. */
export function toBiDiArg(value) {
  if (value === undefined) return { type: 'undefined' };
  if (value === null) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'boolean', value };
  if (typeof value === 'string') return { type: 'string', value };
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { type: 'number', value: 'NaN' };
    if (value === Infinity) return { type: 'number', value: 'Infinity' };
    if (value === -Infinity) return { type: 'number', value: '-Infinity' };
    if (Object.is(value, -0)) return { type: 'number', value: '-0' };
    return { type: 'number', value };
  }
  if (Array.isArray(value)) return { type: 'array', value: value.map(toBiDiArg) };
  if (typeof value === 'object') {
    return {
      type: 'object',
      value: Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, toBiDiArg(v)]),
    };
  }
  return { type: 'string', value: String(value) };
}

/** Convert a W3C WebDriver BiDi RemoteValue into a plain JS value. */
export function fromBiDiValue(rv) {
  if (!rv || typeof rv !== 'object') return rv;
  switch (rv.type) {
    case 'undefined':
      return undefined;
    case 'null':
      return null;
    case 'boolean':
    case 'string':
    case 'date':
      return rv.value;
    case 'number':
      if (rv.value === 'NaN') return NaN;
      if (rv.value === 'Infinity') return Infinity;
      if (rv.value === '-Infinity') return -Infinity;
      if (rv.value === '-0') return -0;
      return rv.value;
    case 'bigint':
      return String(rv.value);
    case 'array':
    case 'set':
      return Array.isArray(rv.value) ? rv.value.map(fromBiDiValue) : [];
    case 'object':
    case 'map':
      if (!Array.isArray(rv.value)) return {};
      return Object.fromEntries(
        rv.value.map(([k, v]) => [typeof k === 'string' ? k : String(fromBiDiValue(k)), fromBiDiValue(v)]),
      );
    case 'regexp':
      return String(rv.value?.pattern ?? '');
    case 'node':
      return { sharedId: rv.sharedId, ...(rv.value || {}) };
    default:
      return rv.value !== undefined ? rv.value : rv;
  }
}

function formatExceptionText(details) {
  if (!details) return 'Script execution threw an exception';
  return details.text || details.exception?.value?.message || fromBiDiValue(details.exception) || 'Script exception';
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
 * Coordinates the live Zen WebDriver BiDi session across concurrent MCP chat sessions.
 * Owns event subscription, per-tab serialization, short global input locking, and handler routing.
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
      transport.onEvent('browsingContext.contextCreated', (ev) => {
        registry?.onContextCreated?.(ev);
      }),
      transport.onEvent('browsingContext.contextDestroyed', (ev) => {
        registry?.onContextDestroyed?.(ev.context);
        notifyWaiters(promptClosedWaiters, ev.context, { context: ev.context, tabClosed: true });
      }),
      transport.onEvent('browsingContext.navigationStarted', (ev) => {
        if (ev?.context && ev?.url) registry?.onContextNavigated?.(ev.context, ev.url);
      }),
      transport.onEvent('browsingContext.load', (ev) => {
        if (ev?.context && ev?.url) registry?.onContextNavigated?.(ev.context, ev.url);
      }),
      transport.onEvent('browsingContext.userPromptOpened', async (ev) => {
        const prompt = {
          context: ev.context,
          type: ev.type,
          message: ev.message || '',
          defaultValue: ev.defaultValue,
          handler: ev.handler,
        };
        registry?.setOpenPrompt?.(ev.context, prompt);

        const armed = registry?.consumeArmedDialog?.(ev.context);
        if (armed) {
          const accept = armed.accept ?? (armed.action !== 'dismiss');
          let resolution;
          try {
            await transport.send('browsingContext.handleUserPrompt', {
              context: ev.context,
              accept: Boolean(accept),
              ...(armed.text !== undefined && ev.type === 'prompt' ? { userText: String(armed.text) } : {}),
            });
            registry?.clearOpenPrompt?.(ev.context);
            resolution = {
              ok: true,
              dialog_type: ev.type,
              message: prompt.message,
              action: accept ? 'accept' : 'dismiss',
              answered_by: 'armed_handle_dialog',
            };
          } catch (err) {
            resolution = { ok: false, error: err?.message || 'handleUserPrompt failed', dialog_type: ev.type };
          }
          armedResolutions.set(ev.context, resolution);
          if (typeof armed.resolve === 'function') armed.resolve(resolution);
          notifyWaiters(promptOpenedWaiters, ev.context, { ...prompt, armedResolution: resolution });
          return;
        }

        notifyWaiters(promptOpenedWaiters, ev.context, prompt);
      }),
      transport.onEvent('browsingContext.userPromptClosed', (ev) => {
        registry?.clearOpenPrompt?.(ev.context);
        notifyWaiters(promptClosedWaiters, ev.context, ev);
      }),
      transport.onEvent('input.fileDialogOpened', (ev) => {
        registry?.onFileDialogOpened?.(ev);
        notifyWaiters(fileDialogWaiters, ev.context, ev);
      }),
      transport.onEvent('log.entryAdded', (ev) => {
        const contextId = ev?.source?.context;
        if (!contextId) return;
        registry?.pushConsoleLog?.(contextId, {
          type: ev.level || ev.type || 'log',
          text: ev.text ?? '',
          timestamp: ev.timestamp ?? Date.now(),
        });
      }),
      transport.onEvent('network.beforeRequestSent', (ev) => {
        if (!ev?.context) return;
        registry?.pushNetworkEntry?.(ev.context, {
          kind: 'request',
          requestId: ev.request?.request,
          url: ev.request?.url || '',
          method: ev.request?.method || 'GET',
          timestamp: ev.timestamp ?? Date.now(),
        });
      }),
      transport.onEvent('network.responseCompleted', (ev) => {
        if (!ev?.context) return;
        const entry = {
          kind: 'response',
          requestId: ev.request?.request,
          url: ev.response?.url || ev.request?.url || '',
          status: ev.response?.status,
          mimeType: ev.response?.mimeType || '',
          headers: ev.response?.headers || [],
          timestamp: ev.timestamp ?? Date.now(),
        };
        registry?.pushNetworkEntry?.(ev.context, entry);
        notifyWaiters(networkWaiters, ev.context, { event: ev, entry });
      }),
    );
  }

  async function ensureSession() {
    await resolveDependencies();
    wireEventsOnce();
    const sid = await transport.ensureSession();
    if (subscribedSessionId !== sid) {
      await transport.send('session.subscribe', { events: BIDI_EVENTS });
      const tree = await transport.send('browsingContext.getTree', {});
      registry.reconcileTree?.(tree?.contexts ?? tree?.nodes ?? []);
      subscribedSessionId = sid;
    }
    return sid;
  }

  async function openChat(chatId, opts = {}) {
    await ensureSession();
    const existing = registry.getChat?.(chatId);
    if (existing) return existing;

    let userContext = opts.userContext || 'default';
    let createdContainer = false;
    if (isolateContainers || opts.isolateContainers) {
      const res = await transport.send('browser.createUserContext', {});
      if (res?.userContext) {
        userContext = res.userContext;
        createdContainer = true;
        chatContainers.set(chatId, userContext);
      }
    }
    return registry.ensureChat(chatId, { ...opts, userContext, createdContainer });
  }

  async function closeChat(chatId) {
    await resolveDependencies();
    const tabs = registry.listTabsForChat ? [...registry.listTabsForChat(chatId)] : [];
    for (const tab of tabs) {
      await transport.send('browsingContext.close', { context: tab.contextId }).catch(() => {});
      registry.removeTab?.(tab.tabId);
    }
    registry.releaseChat?.(chatId);

    const ownedContainer = chatContainers.get(chatId);
    if (ownedContainer) {
      chatContainers.delete(chatId);
      await transport.send('browser.removeUserContext', { userContext: ownedContainer }).catch(() => {});
    }
  }

  async function getActiveTab(chatId, { createIfMissing = true, tabId } = {}) {
    await ensureSession();
    let tab = registry.getActiveTabForChat?.(chatId, tabId);
    if (tab) return tab;

    const tree = await transport.send('browsingContext.getTree', {});
    registry.reconcileTree?.(tree?.contexts ?? tree?.nodes ?? []);
    tab = registry.getActiveTabForChat?.(chatId, tabId);
    if (tab) return tab;

    if (!createIfMissing) {
      throw new BiDiSessionError('tab-not-responding', `No active tab for chat ${chatId}`);
    }

    const chat = registry.getChat?.(chatId) || (await openChat(chatId));
    const userContext = chat?.userContext || 'default';
    const created = await transport.send('browsingContext.create', {
      type: 'tab',
      background: true,
      ...(userContext !== 'default' ? { userContext } : {}),
    });
    const reg = registry.registerTab({
      ownerChatId: chatId,
      contextId: created.context,
      url: 'about:blank',
      title: '',
      userContext,
    });
    tab = reg?.tab ?? reg;
    registry.setActiveTab?.(chatId, tab.tabId);
    return tab;
  }

  async function evalScript(contextId, expression, { sandbox, awaitPromise = true, resultOwnership = 'none', timeoutMs } = {}) {
    const target = sandbox ? { context: contextId, sandbox } : { context: contextId };
    const res = await transport.send(
      'script.evaluate',
      { expression, target, awaitPromise, resultOwnership },
      timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    );
    if (res?.type === 'exception') {
      throw new Error(formatExceptionText(res.exceptionDetails));
    }
    return resultOwnership === 'root' ? res?.result : fromBiDiValue(res?.result);
  }

  async function callPageScript(contextId, fnOrDecl, args = [], { sandbox, awaitPromise = true, resultOwnership = 'none', timeoutMs } = {}) {
    if (!fnOrDecl) throw new Error('Missing page script helper');
    const functionDeclaration = typeof fnOrDecl === 'function' ? fnOrDecl.toString() : String(fnOrDecl);
    const target = sandbox ? { context: contextId, sandbox } : { context: contextId };
    const res = await transport.send(
      'script.callFunction',
      {
        functionDeclaration,
        target,
        arguments: args.map(toBiDiArg),
        awaitPromise,
        resultOwnership,
      },
      timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    );
    if (res?.type === 'exception') {
      throw new Error(formatExceptionText(res.exceptionDetails));
    }
    return resultOwnership === 'root' ? res?.result : fromBiDiValue(res?.result);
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
    ensureSession,
    openChat,
    closeChat,
    getActiveTab,
    evalScript,
    callPageScript,
    toBiDiArg,
    fromBiDiValue,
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
