import {
  MAX_TABS_PER_SESSION,
  MAX_CONSOLE_LOGS,
  MAX_NETWORK_ENTRIES,
  OAUTH_DOMAINS,
  BiDiSessionError,
} from '../domain/types.mjs';

const MAX_RECENT_OPENERS = 500;

/**
 * In-memory registry of chat sessions, BiDi browsing contexts, dialog states,
 * and per-context console/network/file-dialog buffers.
 */
export function createTabRegistry({
  maxTabsPerSession = MAX_TABS_PER_SESSION,
  maxConsoleLogs = MAX_CONSOLE_LOGS,
  maxNetworkEntries = MAX_NETWORK_ENTRIES,
  oauthDomains = OAUTH_DOMAINS,
} = {}) {
  let nextTabId = 1;

  const chats = new Map();
  const byTabId = new Map();
  const byContextId = new Map();

  const recentOpeners = new Map();
  const recentContextOwners = new Map();
  let lastCreated = null;

  const openPrompts = new Map();
  const armedDialogs = new Map();
  const consoleLogs = new Map();
  const networkEntries = new Map();
  const fileDialogWaiters = new Map();

  function isOAuthUrl(url) {
    if (typeof url !== 'string' || !url) return false;
    return oauthDomains.some((domain) => url.includes(domain));
  }

  function rememberBounded(map, key, value) {
    map.set(key, value);
    if (map.size > MAX_RECENT_OPENERS) {
      map.delete(map.keys().next().value);
    }
  }

  function resolveContextKey(contextIdOrTabId) {
    if (typeof contextIdOrTabId === 'number') {
      return byTabId.get(contextIdOrTabId)?.contextId ?? null;
    }
    return contextIdOrTabId || null;
  }

  function cleanupContextState(contextId, { closeWaiter = true } = {}) {
    openPrompts.delete(contextId);
    armedDialogs.delete(contextId);
    consoleLogs.delete(contextId);
    networkEntries.delete(contextId);
    const waiter = fileDialogWaiters.get(contextId);
    if (waiter && closeWaiter) {
      fileDialogWaiters.delete(contextId);
      clearTimeout(waiter.timer);
      waiter.resolve({ closed: true, element: null, multiple: false });
    }
  }

  function migrateContextState(oldContextId, newContextId) {
    if (oldContextId === newContextId) return;
    for (const store of [openPrompts, armedDialogs, consoleLogs, networkEntries, fileDialogWaiters]) {
      if (store.has(oldContextId)) {
        store.set(newContextId, store.get(oldContextId));
        store.delete(oldContextId);
      }
    }
    if (recentOpeners.has(oldContextId)) {
      recentOpeners.set(newContextId, recentOpeners.get(oldContextId));
      recentOpeners.delete(oldContextId);
    }
    if (recentContextOwners.has(oldContextId)) {
      recentContextOwners.set(newContextId, recentContextOwners.get(oldContextId));
      recentContextOwners.delete(oldContextId);
    }
    if (lastCreated?.contextId === oldContextId) {
      lastCreated.contextId = newContextId;
    }
  }

  function ensureChat(chatId, { ownerPid = null, userContext = 'default', label } = {}) {
    const existing = chats.get(chatId);
    if (existing) {
      if (ownerPid != null) existing.ownerPid = ownerPid;
      if (label !== undefined) existing.label = label;
      if (userContext && existing.tabIds.size === 0) existing.userContext = userContext;
      return existing;
    }
    const chat = {
      chatId,
      ownerPid,
      userContext,
      label: label ?? chatId,
      tabIds: new Set(),
      activeTabId: null,
      createdAt: Date.now(),
    };
    chats.set(chatId, chat);
    return chat;
  }

  function getChat(chatId) {
    return chats.get(chatId) ?? null;
  }

  function adoptChatByPid(ownerPid, newChatId) {
    if (ownerPid == null) {
      return { adopted: false, chat: getChat(newChatId) };
    }
    const candidates = [...chats.values()].filter(
      (c) => c.ownerPid === ownerPid && c.chatId !== newChatId,
    );
    const existingNew = chats.get(newChatId) ?? null;
    if (candidates.length === 0) {
      return { adopted: false, chat: existingNew };
    }
    const newIsEmpty = !existingNew || existingNew.tabIds.size === 0;
    if (candidates.length > 1 && !newIsEmpty) {
      return { adopted: false, chat: existingNew };
    }

    // Prefer a candidate that still owns tabs, otherwise the most recently created one.
    const prior = candidates
      .slice()
      .sort((a, b) => (b.tabIds.size > 0) - (a.tabIds.size > 0) || b.createdAt - a.createdAt)[0];

    const target = ensureChat(newChatId, {
      ownerPid,
      userContext: newIsEmpty ? prior.userContext : existingNew.userContext,
      label: existingNew?.label ?? prior.label,
    });
    if (newIsEmpty) {
      target.userContext = prior.userContext;
    }

    for (const tabId of prior.tabIds) {
      const tab = byTabId.get(tabId);
      if (tab) {
        tab.ownerChatId = newChatId;
        target.tabIds.add(tabId);
      }
    }
    if (target.activeTabId == null && prior.activeTabId != null && target.tabIds.has(prior.activeTabId)) {
      target.activeTabId = prior.activeTabId;
    }
    if (lastCreated?.ownerChatId === prior.chatId) {
      lastCreated.ownerChatId = newChatId;
    }
    for (const meta of recentContextOwners.values()) {
      if (meta.ownerChatId === prior.chatId) meta.ownerChatId = newChatId;
    }
    chats.delete(prior.chatId);
    return { adopted: true, chat: target };
  }

  function setActiveTab(chatId, tabId) {
    const chat = chats.get(chatId);
    if (!chat || !chat.tabIds.has(tabId)) return null;
    chat.activeTabId = tabId;
    for (const id of chat.tabIds) {
      const t = byTabId.get(id);
      if (t) t.active = id === tabId;
    }
    return byTabId.get(tabId) ?? null;
  }

  function removeTab(tabId) {
    const tab = byTabId.get(tabId);
    if (!tab) return null;
    byTabId.delete(tabId);
    byContextId.delete(tab.contextId);
    const chat = chats.get(tab.ownerChatId);
    if (chat) {
      chat.tabIds.delete(tabId);
      if (chat.activeTabId === tabId) {
        const nextId = chat.tabIds.size > 0 ? [...chat.tabIds][chat.tabIds.size - 1] : null;
        chat.activeTabId = nextId;
        if (nextId != null) {
          const nextTab = byTabId.get(nextId);
          if (nextTab) nextTab.active = true;
        }
      }
    }
    cleanupContextState(tab.contextId, { closeWaiter: true });
    return tab;
  }

  function releaseChat(chatId) {
    const chat = chats.get(chatId);
    if (!chat) return [];
    const owned = [];
    for (const tabId of [...chat.tabIds]) {
      const tab = byTabId.get(tabId);
      if (tab) owned.push(tab);
      byTabId.delete(tabId);
      if (tab) {
        byContextId.delete(tab.contextId);
        cleanupContextState(tab.contextId, { closeWaiter: true });
      }
    }
    chats.delete(chatId);
    if (lastCreated?.ownerChatId === chatId) {
      lastCreated.ownerChatId = null;
    }
    return owned;
  }

  function registerTab({
    contextId,
    ownerChatId,
    openerTabId = null,
    clientWindow = null,
    userContext = 'default',
    url = 'about:blank',
    title = '',
    active = false,
    createdWithUrl = false,
  }) {
    const existing = byContextId.get(contextId);
    if (existing) {
      if (existing.ownerChatId !== ownerChatId) {
        const oldChat = chats.get(existing.ownerChatId);
        if (oldChat) {
          oldChat.tabIds.delete(existing.tabId);
          if (oldChat.activeTabId === existing.tabId) {
            oldChat.activeTabId = oldChat.tabIds.size > 0 ? [...oldChat.tabIds][0] : null;
          }
        }
        const newChat = ensureChat(ownerChatId, { userContext });
        existing.ownerChatId = ownerChatId;
        newChat.tabIds.add(existing.tabId);
      }
      if (url !== undefined) existing.url = url;
      if (title !== undefined) existing.title = title;
      if (active) setActiveTab(ownerChatId, existing.tabId);
      return { tab: existing, evicted: [] };
    }

    const chat = ensureChat(ownerChatId, { userContext });
    const evicted = [];
    while (chat.tabIds.size >= maxTabsPerSession) {
      let evictId = null;
      for (const id of chat.tabIds) {
        if (id !== chat.activeTabId) {
          evictId = id;
          break;
        }
      }
      if (evictId === null) evictId = chat.tabIds.values().next().value;
      const removed = removeTab(evictId);
      if (removed) evicted.push(removed);
      else break;
    }

    const tabId = nextTabId++;
    const tab = {
      tabId,
      contextId,
      ownerChatId,
      openerTabId,
      clientWindow,
      userContext,
      url,
      title,
      active: false,
      createdWithUrl: Boolean(createdWithUrl),
      createdAt: Date.now(),
    };
    byTabId.set(tabId, tab);
    byContextId.set(contextId, tab);
    chat.tabIds.add(tabId);

    if (active || chat.activeTabId === null) {
      setActiveTab(ownerChatId, tabId);
    }

    return { tab, evicted };
  }

  function getByTabId(tabId) {
    return byTabId.get(tabId) ?? null;
  }

  function getByContextId(contextId) {
    return byContextId.get(contextId) ?? null;
  }

  function listTabsForChat(chatId) {
    const chat = chats.get(chatId);
    if (!chat) return [];
    const list = [];
    for (const tabId of chat.tabIds) {
      const tab = byTabId.get(tabId);
      if (tab) list.push(tab);
    }
    return list;
  }

  function getActiveTabForChat(chatId, explicitTabId) {
    const chat = chats.get(chatId);
    if (!chat) return null;
    if (explicitTabId !== undefined && explicitTabId !== null) {
      return chat.tabIds.has(explicitTabId) ? (byTabId.get(explicitTabId) ?? null) : null;
    }
    const activeTab =
      chat.activeTabId != null && chat.tabIds.has(chat.activeTabId)
        ? byTabId.get(chat.activeTabId) ?? null
        : null;
    if (activeTab && !activeTab.url.startsWith('about:')) {
      return activeTab;
    }
    let firstOwned = null;
    for (const tabId of chat.tabIds) {
      const tab = byTabId.get(tabId);
      if (!tab) continue;
      if (!firstOwned) firstOwned = tab;
      if (!tab.url.startsWith('about:')) return tab;
    }
    return activeTab ?? firstOwned;
  }

  function onContextCreated(ev) {
    if (!ev || !ev.context || ev.parent) {
      return { adopted: false, tab: null, ownerChatId: null };
    }
    const contextId = ev.context;
    const openerContextId = ev.originalOpener || null;
    const url = ev.url || 'about:blank';
    const userContext = ev.userContext || 'default';
    const clientWindow = ev.clientWindow ?? null;

    rememberBounded(recentOpeners, contextId, openerContextId);
    const openerTab = openerContextId ? byContextId.get(openerContextId) ?? null : null;
    const ownerChatId =
      openerTab && chats.has(openerTab.ownerChatId) ? openerTab.ownerChatId : null;

    rememberBounded(recentContextOwners, contextId, {
      openerContextId,
      openerTabId: openerTab?.tabId ?? null,
      ownerChatId,
      userContext,
      clientWindow,
    });

    lastCreated = {
      contextId,
      openerContextId,
      ownerChatId,
      url,
      userContext,
      clientWindow,
    };

    if (ownerChatId && isOAuthUrl(url) && !byContextId.has(contextId)) {
      const { tab } = registerTab({
        contextId,
        ownerChatId,
        openerTabId: openerTab?.tabId ?? null,
        clientWindow,
        userContext,
        url,
        active: true,
      });
      return { adopted: true, tab, ownerChatId };
    }

    return { adopted: false, tab: byContextId.get(contextId) ?? null, ownerChatId };
  }

  function onContextDestroyed(contextId) {
    if (lastCreated?.contextId === contextId) {
      lastCreated = null;
    }
    recentOpeners.delete(contextId);
    recentContextOwners.delete(contextId);
    const existing = byContextId.get(contextId);
    if (existing) {
      return removeTab(existing.tabId);
    }
    cleanupContextState(contextId, { closeWaiter: true });
    return null;
  }

  function onContextNavigated(contextId, url, title) {
    if (lastCreated?.contextId === contextId && url !== undefined) {
      lastCreated.url = url;
    }
    const existing = byContextId.get(contextId);
    if (existing) {
      if (url !== undefined) existing.url = url;
      if (title !== undefined) existing.title = title;
      return { tab: existing, adopted: false };
    }

    const meta = recentContextOwners.get(contextId);
    if (meta && url && isOAuthUrl(url)) {
      const openerTab = meta.openerContextId ? byContextId.get(meta.openerContextId) ?? null : null;
      const ownerChatId =
        (meta.ownerChatId && chats.has(meta.ownerChatId) && meta.ownerChatId) ||
        (openerTab && chats.has(openerTab.ownerChatId) && openerTab.ownerChatId) ||
        null;
      if (ownerChatId) {
        const { tab } = registerTab({
          contextId,
          ownerChatId,
          openerTabId: openerTab?.tabId ?? meta.openerTabId ?? null,
          clientWindow: meta.clientWindow,
          userContext: meta.userContext,
          url,
          title: title ?? '',
          active: true,
        });
        return { tab, adopted: true };
      }
    }
    return { tab: null, adopted: false };
  }

  function getNewTabForChat(chatId) {
    if (!lastCreated) {
      return {
        error: 'not-ours',
        hint: 'No recently created tab was observed.',
        tab_id: null,
      };
    }
    const existing = byContextId.get(lastCreated.contextId);
    if (existing) {
      if (existing.ownerChatId === chatId) {
        setActiveTab(chatId, existing.tabId);
        return { tab: existing };
      }
      return {
        error: 'not-ours',
        hint: 'The most recently created tab belongs to another chat session.',
        tab_id: existing.tabId,
      };
    }

    const openerTab = lastCreated.openerContextId
      ? byContextId.get(lastCreated.openerContextId) ?? null
      : null;
    const ownedByChat =
      lastCreated.ownerChatId === chatId || openerTab?.ownerChatId === chatId;
    if (!ownedByChat) {
      return {
        error: 'not-ours',
        hint: 'The most recently created tab was not opened by this chat session.',
        tab_id: null,
      };
    }

    const { tab } = registerTab({
      contextId: lastCreated.contextId,
      ownerChatId: chatId,
      openerTabId: openerTab?.tabId ?? null,
      clientWindow: lastCreated.clientWindow,
      userContext: lastCreated.userContext,
      url: lastCreated.url,
      active: true,
    });
    return { tab };
  }

  function reconcileTree(treeNodes) {
    const nodes = Array.isArray(treeNodes) ? treeNodes.filter((n) => n && n.context && !n.parent) : [];
    const claimed = new Set();
    let matched = 0;
    let rebound = 0;
    let removed = 0;

    const unmatchedTabs = [];
    for (const tab of byTabId.values()) {
      const exact = nodes.find((n) => n.context === tab.contextId && !claimed.has(n.context));
      if (exact) {
        claimed.add(exact.context);
        if (exact.url !== undefined) tab.url = exact.url;
        if (exact.title !== undefined) tab.title = exact.title;
        if (exact.userContext !== undefined) tab.userContext = exact.userContext;
        if (exact.clientWindow !== undefined) tab.clientWindow = exact.clientWindow;
        matched++;
      } else {
        unmatchedTabs.push(tab);
      }
    }

    for (const tab of unmatchedTabs) {
      const candidate = nodes.find((n) => {
        if (claimed.has(n.context)) return false;
        const nodeUserCtx = n.userContext ?? 'default';
        const tabUserCtx = tab.userContext ?? 'default';
        if (nodeUserCtx !== tabUserCtx) return false;
        if ((n.url ?? '') !== (tab.url ?? '')) return false;
        if (tab.clientWindow != null && n.clientWindow != null && n.clientWindow !== tab.clientWindow) {
          return false;
        }
        return true;
      });
      if (candidate) {
        claimed.add(candidate.context);
        const oldContextId = tab.contextId;
        byContextId.delete(oldContextId);
        tab.contextId = candidate.context;
        if (candidate.clientWindow !== undefined) tab.clientWindow = candidate.clientWindow;
        byContextId.set(candidate.context, tab);
        migrateContextState(oldContextId, candidate.context);
        rebound++;
      } else {
        removeTab(tab.tabId);
        removed++;
      }
    }

    return { matched, rebound, removed };
  }

  function setOpenPrompt(contextId, prompt) {
    openPrompts.set(contextId, prompt);
  }

  function getOpenPrompt(contextId) {
    return openPrompts.get(contextId) ?? null;
  }

  function clearOpenPrompt(contextId) {
    return openPrompts.delete(contextId);
  }

  function armDialog(contextId, { action, text, timeoutMs, resolve } = {}) {
    const now = Date.now();
    armedDialogs.set(contextId, {
      action,
      text,
      timeoutMs: timeoutMs ?? null,
      resolve: typeof resolve === 'function' ? resolve : null,
      armedAt: now,
      expiresAt: typeof timeoutMs === 'number' && timeoutMs > 0 ? now + timeoutMs : null,
    });
  }

  function consumeArmedDialog(contextId) {
    const entry = armedDialogs.get(contextId);
    if (!entry) return null;
    armedDialogs.delete(contextId);
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      return null;
    }
    return {
      action: entry.action,
      text: entry.text,
      timeoutMs: entry.timeoutMs,
      resolve: entry.resolve,
      armedAt: entry.armedAt,
    };
  }

  function pushConsoleLog(contextId, entry) {
    let list = consoleLogs.get(contextId);
    if (!list) {
      list = [];
      consoleLogs.set(contextId, list);
    }
    list.push(entry);
    if (list.length > maxConsoleLogs) {
      list.splice(0, list.length - maxConsoleLogs);
    }
  }

  function getConsoleLogs(contextIdOrTabId, count) {
    const contextId = resolveContextKey(contextIdOrTabId);
    if (!contextId) return [];
    const list = consoleLogs.get(contextId);
    if (!list) return [];
    if (typeof count === 'number' && count > 0) {
      return list.slice(-count);
    }
    return list.slice();
  }

  function pushNetworkEntry(contextId, entry) {
    let list = networkEntries.get(contextId);
    if (!list) {
      list = [];
      networkEntries.set(contextId, list);
    }
    list.push(entry);
    if (list.length > maxNetworkEntries) {
      list.splice(0, list.length - maxNetworkEntries);
    }
  }

  function getNetworkEntries(contextIdOrTabId) {
    const contextId = resolveContextKey(contextIdOrTabId);
    if (!contextId) return [];
    const list = networkEntries.get(contextId);
    return list ? list.slice() : [];
  }

  function armFileDialog(contextId, timeoutMs = 10_000) {
    const existing = fileDialogWaiters.get(contextId);
    if (existing) {
      clearTimeout(existing.timer);
      fileDialogWaiters.delete(contextId);
      existing.resolve({ closed: true, element: null, multiple: false });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (fileDialogWaiters.get(contextId)?.resolve === resolve) {
          fileDialogWaiters.delete(contextId);
        }
        reject(new BiDiSessionError('timeout', `Timed out waiting for file dialog (${timeoutMs}ms)`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      fileDialogWaiters.set(contextId, { resolve, reject, timer });
    });
  }

  function onFileDialogOpened(ev) {
    if (!ev || !ev.context) return false;
    const waiter = fileDialogWaiters.get(ev.context);
    if (!waiter) return false;
    fileDialogWaiters.delete(ev.context);
    clearTimeout(waiter.timer);
    waiter.resolve({
      element: ev.element ?? null,
      multiple: Boolean(ev.multiple),
    });
    return true;
  }

  return {
    ensureChat,
    getChat,
    adoptChatByPid,
    releaseChat,
    registerTab,
    getByTabId,
    getByContextId,
    listTabsForChat,
    setActiveTab,
    removeTab,
    getActiveTabForChat,
    onContextCreated,
    onContextDestroyed,
    onContextNavigated,
    getNewTabForChat,
    reconcileTree,
    setOpenPrompt,
    getOpenPrompt,
    clearOpenPrompt,
    armDialog,
    consumeArmedDialog,
    pushConsoleLog,
    getConsoleLogs,
    pushNetworkEntry,
    getNetworkEntries,
    armFileDialog,
    onFileDialogOpened,
  };
}
