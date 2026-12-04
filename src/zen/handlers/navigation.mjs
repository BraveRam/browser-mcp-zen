const EGET_VINDUE_NOTE =
  'Zen BiDi does not support creating separate OS windows; opened tab in active window instead.';

/**
 * Navigation, tab lifecycle, dialog handling, network wait, and BiDi session recovery handlers.
 */
export function createNavigationHandlers(ctx) {
  const { transport } = ctx;

  async function createOwnedTab(chatId, userContext) {
    const created = await transport.send('browsingContext.create', {
      type: 'tab',
      background: true,
      ...(userContext && userContext !== 'default' ? { userContext } : {}),
    });
    const reg = ctx.registry.registerTab({
      ownerChatId: chatId,
      contextId: created.context,
      url: 'about:blank',
      title: '',
      userContext: userContext || 'default',
    });
    const tab = reg?.tab ?? reg;
    ctx.registry.setActiveTab?.(chatId, tab.tabId);
    return tab;
  }

  async function selectNavigationTab(chatId, params) {
    const chat = ctx.registry.getChat?.(chatId) || (await ctx.openChat(chatId));
    const userContext = chat?.userContext || 'default';

    if (params.eget_vindue) {
      return { tab: await createOwnedTab(chatId, userContext), chat, openedFallbackTab: true };
    }

    const ownedTabs = ctx.registry.listTabsForChat ? ctx.registry.listTabsForChat(chatId) : [];
    const soleBlank =
      ownedTabs.length === 1 && (!ownedTabs[0].url || ownedTabs[0].url === 'about:blank');

    if (params.new_tab && !soleBlank) {
      return { tab: await createOwnedTab(chatId, userContext), chat, openedFallbackTab: false };
    }

    const tab = await ctx.getActiveTab(chatId, { createIfMissing: true });
    return { tab, chat, openedFallbackTab: false };
  }

  async function raceNavigateWithPrompts(tab, url, params, timeoutMs) {
    const contextId = tab.contextId;
    const currentUrl = tab.url || 'about:blank';
    const leavePage = params.leave_page === true;

    let offPrompt = () => {};
    let settled = false;
    let beforeunloadBlockedPayload = null;

    const navPromise = transport.send(
      'browsingContext.navigate',
      { context: contextId, url, wait: 'complete' },
      timeoutMs,
    );
    navPromise.catch(() => {});

    const promptInterrupt = new Promise((resolve) => {
      offPrompt = ctx.waitPromptOpened(contextId, async (prompt) => {
        if (settled) return;

        if (prompt.armedResolution) {
          if (prompt.armedResolution.action === 'dismiss' && prompt.type === 'beforeunload') {
            settled = true;
            beforeunloadBlockedPayload = {
              ok: false,
              error: 'beforeunload-blocked',
              tab_id: tab.tabId,
              requested_url: url,
              sent: true,
              url: currentUrl,
              answered_by: 'handle_dialog',
              note: 'The page asked "Leave site?" and an armed browser_handle_dialog answered Stay.',
            };
            resolve({
              intercepted: true,
              payload: beforeunloadBlockedPayload,
            });
          }
          return;
        }

        if (prompt.type === 'beforeunload') {
          if (!leavePage) {
            settled = true;
            beforeunloadBlockedPayload = {
              ok: false,
              error: 'beforeunload-blocked',
              tab_id: tab.tabId,
              requested_url: url,
              sent: true,
              url: currentUrl,
              answered_by: 'default_stay',
              note: 'The page asked "Leave site?" and the answer was Stay (default_stay). Ask the user before calling browser_navigate with leave_page: true.',
            };
            await transport
              .send('browsingContext.handleUserPrompt', { context: contextId, accept: false })
              .catch(() => {});
            ctx.registry.clearOpenPrompt?.(contextId);
            resolve({
              intercepted: true,
              payload: beforeunloadBlockedPayload,
            });
            return;
          }

          await transport
            .send('browsingContext.handleUserPrompt', { context: contextId, accept: true })
            .catch(() => {});
          ctx.registry.clearOpenPrompt?.(contextId);
          return;
        }

        settled = true;
        resolve({
          intercepted: true,
          payload: {
            ok: false,
            error: 'dialog-open',
            sent: true,
            tab_id: tab.tabId,
            requested_url: url,
            dialog_type: prompt.type,
            message: prompt.message,
            note: 'The address was sent, and the page opened a dialog. Answer it with browser_handle_dialog.',
          },
        });
      });
    });

    try {
      const outcome = await Promise.race([
        navPromise.then((res) => ({ intercepted: false, res })),
        promptInterrupt,
      ]);
      settled = true;
      return outcome;
    } catch (err) {
      if (beforeunloadBlockedPayload || /Beforeunload prompt was rejected/i.test(err?.message || '')) {
        return {
          intercepted: true,
          payload: beforeunloadBlockedPayload || {
            ok: false,
            error: 'beforeunload-blocked',
            tab_id: tab.tabId,
            requested_url: url,
            sent: true,
            url: currentUrl,
            answered_by: 'default_stay',
            note: 'The page asked "Leave site?" and the answer was Stay (default_stay). Ask the user before calling browser_navigate with leave_page: true.',
          },
        };
      }
      throw err;
    } finally {
      offPrompt();
    }
  }

  return {
    async navigate({ chatId, params, timeoutMs }) {
      const url = String(params.url || '');
      if (!url) return { ok: false, error: 'url is required' };

      await ctx.ensureSession();
      const { tab, chat, openedFallbackTab } = await selectNavigationTab(chatId, params);
      const sessionLabel = chat?.label || chatId;

      return ctx.withTabLock(tab.tabId, async () => {
        const existingPrompt = ctx.registry.getOpenPrompt?.(tab.contextId);
        if (existingPrompt) {
          return {
            ok: false,
            error: 'dialog-open',
            sent: false,
            tab_id: tab.tabId,
            requested_url: url,
            dialog_type: existingPrompt.type,
            message: existingPrompt.message,
            pending_url: null,
            note: 'A dialog is open on this tab, and nothing was sent. Answer it with browser_handle_dialog first.',
          };
        }

        let outcome;
        try {
          outcome = await raceNavigateWithPrompts(tab, url, params, timeoutMs);
        } catch (err) {
          const openAfter = ctx.registry.getOpenPrompt?.(tab.contextId);
          if (openAfter) {
            return {
              ok: false,
              error: 'dialog-open',
              sent: true,
              tab_id: tab.tabId,
              requested_url: url,
              dialog_type: openAfter.type,
              message: openAfter.message,
              note: 'A dialog opened during navigation. Answer it with browser_handle_dialog.',
            };
          }
          return {
            ok: false,
            error: 'navigation-failed',
            sent: true,
            tab_id: tab.tabId,
            requested_url: url,
            detail: err?.message || String(err),
          };
        }

        if (outcome.intercepted) return outcome.payload;

        const finalUrl = outcome.res?.url || url;
        const title = await ctx.evalScript(tab.contextId, 'document.title').catch(() => '');
        ctx.registry.onContextNavigated?.(tab.contextId, finalUrl, typeof title === 'string' ? title : '');
        ctx.registry.setActiveTab?.(chatId, tab.tabId);

        const base = {
          ok: true,
          title: typeof title === 'string' ? title : '',
          url: finalUrl,
          tab_id: tab.tabId,
          session: sessionLabel,
        };

        if (params.eget_vindue || openedFallbackTab) {
          return {
            ...base,
            tabId: tab.tabId,
            eget_vindue: true,
            fokuseret: false,
            placeret_som_bedt: false,
            note: EGET_VINDUE_NOTE,
          };
        }
        return base;
      });
    },

    async list_tabs({ chatId }) {
      await ctx.ensureSession();
      const tree = await transport.send('browsingContext.getTree', {});
      ctx.registry.reconcileTree?.(tree?.contexts ?? tree?.nodes ?? []);
      const chat = ctx.registry.getChat?.(chatId);
      const activeTab = ctx.registry.getActiveTabForChat?.(chatId);
      const owned = ctx.registry.listTabsForChat ? ctx.registry.listTabsForChat(chatId) : [];

      return {
        tabs: owned.map((t) => ({
          id: t.tabId,
          url: t.url,
          title: t.title,
          active: Boolean(t.active || (activeTab && t.tabId === activeTab.tabId)),
        })),
        session: chat?.label || chatId,
      };
    },

    async get_new_tab({ chatId }) {
      await ctx.ensureSession();
      const res = ctx.registry.getNewTabForChat
        ? ctx.registry.getNewTabForChat(chatId)
        : ctx.registry.getLastCreatedForChat?.(chatId);

      if (!res) return { error: 'No new tab detected' };
      if (res.error) return res;
      const tab = res.tab ?? res;
      return {
        id: tab.tabId ?? tab.id,
        url: tab.url,
        title: tab.title,
      };
    },

    async switch_tab({ chatId, params }) {
      await ctx.ensureSession();
      const tab = ctx.registry.getByTabId?.(params.tab_id);
      const owner = tab?.ownerChatId ?? tab?.chatId;
      if (!tab || owner !== chatId) {
        throw new Error(`Tab ${params.tab_id} does not belong to this session (${chatId})`);
      }

      await transport.send('browsingContext.activate', { context: tab.contextId });
      ctx.registry.setActiveTab?.(chatId, tab.tabId);
      const visibility = await ctx
        .evalScript(tab.contextId, 'document.visibilityState')
        .catch(() => 'visible');

      return {
        id: tab.tabId,
        url: tab.url,
        title: tab.title,
        windowFocused: Boolean(params.bring_to_front),
        visibility: visibility || 'visible',
      };
    },

    async close_tab({ chatId, params }) {
      await ctx.ensureSession();
      const tab = ctx.registry.getByTabId?.(params.tab_id);
      const owner = tab?.ownerChatId ?? tab?.chatId;
      if (!tab || owner !== chatId) {
        throw new Error(`Tab ${params.tab_id} does not belong to this session (${chatId})`);
      }

      await transport.send('browsingContext.close', { context: tab.contextId });
      ctx.registry.removeTab?.(tab.tabId);
      const remaining = ctx.registry.listTabsForChat ? ctx.registry.listTabsForChat(chatId).length : 0;
      return { ok: true, remaining };
    },

    async handle_dialog({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const action = params.action === 'dismiss' ? 'dismiss' : 'accept';
      const accept = action !== 'dismiss';
      const timeout = Number(params.timeout) || 60_000;

      const open = ctx.registry.getOpenPrompt?.(tab.contextId);
      if (open) {
        await transport.send('browsingContext.handleUserPrompt', {
          context: tab.contextId,
          accept,
          ...(params.text !== undefined ? { userText: String(params.text) } : {}),
        });
        ctx.registry.clearOpenPrompt?.(tab.contextId);
        return {
          ok: true,
          dialog_type: open.type,
          message: open.message,
          action,
          answered_by: 'handle_dialog',
        };
      }

      if (params.wait === true) {
        return new Promise((resolve) => {
          let done = false;
          const timer = setTimeout(() => {
            if (done) return;
            done = true;
            ctx.registry.consumeArmedDialog?.(tab.contextId);
            resolve({ ok: false, error: `No dialog appeared within ${timeout} ms` });
          }, timeout);

          ctx.registry.armDialog?.(tab.contextId, {
            accept,
            action,
            text: params.text,
            timeoutMs: timeout,
            resolve: (result) => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resolve({ ...result, answered_by: 'handle_dialog' });
            },
          });
        });
      }

      ctx.registry.armDialog?.(tab.contextId, {
        accept,
        action,
        text: params.text,
        timeoutMs: timeout,
      });

      return {
        ok: true,
        armed: true,
        action,
        expires_in_ms: timeout,
        note: 'The next dialog on this tab is handled automatically. Now click whatever opens it.',
      };
    },

    async wait_for_network({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const urlPattern = params.url_pattern || '';
      const timeout = Number(params.timeout) || 15_000;

      let collectorId = null;
      try {
        const added = await transport.send('network.addDataCollector', {
          dataTypes: ['response'],
          maxEncodedDataSize: 1048576,
          contexts: [tab.contextId],
        });
        collectorId = added?.collector ?? null;
      } catch {
        try {
          const added = await transport.send('network.addDataCollector', {
            dataTypes: ['response'],
            maxEncodedDataSize: 1048576,
          });
          collectorId = added?.collector ?? null;
        } catch {}
      }

      try {
        const match = await new Promise((resolve) => {
          let off = () => {};
          const timer = setTimeout(() => {
            off();
            resolve(null);
          }, timeout);

          off = ctx.waitNetworkResponse(tab.contextId, ({ entry }) => {
            if (!urlPattern || entry.url.includes(urlPattern)) {
              clearTimeout(timer);
              off();
              resolve(entry);
            }
          });
        });

        if (!match) {
          return { ok: false, error: 'No matching request within timeout' };
        }

        let body = null;
        if (match.requestId) {
          try {
            const dataRes = await transport.send('network.getData', {
              dataType: 'response',
              request: match.requestId,
              ...(collectorId ? { collector: collectorId } : {}),
            });
            const bytes = dataRes?.bytes;
            if (bytes?.type === 'base64') {
              body = Buffer.from(bytes.value || '', 'base64').toString('utf8').slice(0, 5000);
            } else if (bytes?.type === 'string') {
              body = String(bytes.value ?? '').slice(0, 5000);
            }
          } catch {}
        }

        return {
          ok: true,
          url: match.url,
          status: match.status,
          mimeType: match.mimeType,
          body,
        };
      } finally {
        if (collectorId) {
          await transport.send('network.removeDataCollector', { collector: collectorId }).catch(() => {});
        }
      }
    },

    async reattach_debugger() {
      try {
        const tree = await transport.send('browsingContext.getTree', {}, 5000);
        ctx.registry.reconcileTree?.(tree?.contexts ?? tree?.nodes ?? []);
        return { ok: true, recovered: false, reattached: true };
      } catch {
        await transport.close().catch(() => {});
        ctx.resetSubscriptionState();
        await ctx.ensureSession();
        return { ok: true, recovered: true, reattached: true };
      }
    },
  };
}
