const EGET_VINDUE_NOTE =
  'Zen does not support creating separate OS windows via MCP; opened tab in active window instead.';

function makeBeforeUnloadPayload(tabId, requestedUrl, currentUrl, answeredBy) {
  const note =
    answeredBy === 'handle_dialog'
      ? 'The page asked "Leave site?" and an armed browser_handle_dialog answered Stay.'
      : 'The page asked "Leave site?" and the answer was Stay (default_stay). Ask the user before calling browser_navigate with leave_page: true.';
  return {
    ok: false,
    error: 'beforeunload-blocked',
    tab_id: tabId,
    requested_url: requestedUrl,
    sent: true,
    url: currentUrl,
    answered_by: answeredBy,
    note,
  };
}

/**
 * Navigation, tab lifecycle, dialog handling, network wait, and session recovery handlers.
 */
export function createNavigationHandlers(ctx) {
  const { transport } = ctx;

  async function createOwnedTab(chatId, userContext) {
    const uc = userContext && userContext !== 'default' ? userContext : undefined;
    const created = await transport.send('tabs.create', {
      url: 'about:blank',
      active: false,
      ...(uc ? { userContext: uc } : {}),
    });
    const reg = ctx.registry.registerTab({
      ownerChatId: chatId,
      contextId: created.contextId ?? String(created.id ?? created.tabId),
      url: created.url || 'about:blank',
      title: created.title || '',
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
    const { tabId } = ctx.parseContextId(contextId);
    const currentUrl = tab.url || 'about:blank';
    const leavePage = params.leave_page === true;

    let offPrompt = () => {};
    let offNavigated = () => {};
    let leaveTimer = null;
    let settled = false;
    let beforeunloadAccepted = false;
    let beforeunloadBlockedPayload = null;
    let resolveLeaveNav = () => {};
    let rejectLeaveNav = () => {};

    const leaveNavPromise = new Promise((resolve, reject) => {
      resolveLeaveNav = resolve;
      rejectLeaveNav = reject;
    });
    leaveNavPromise.catch(() => {});

    offNavigated = transport.onEvent('tab.navigated', (ev) => {
      if (settled || !beforeunloadAccepted) return;
      if (ev?.tabId !== tabId || (ev?.frameId && ev.frameId > 0)) return;
      settled = true;
      resolveLeaveNav({
        intercepted: false,
        res: { ok: true, url: ev.url || url, title: ev.title || '' },
      });
    });

    function armLeaveTimer() {
      if (leaveTimer) return;
      const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000;
      leaveTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          rejectLeaveNav(new Error('Timed out waiting for navigation after leaving page'));
        }
      }, waitMs);
      leaveTimer.unref?.();
    }

    const promptInterrupt = new Promise((resolve) => {
      offPrompt = ctx.waitPromptOpened(contextId, async (prompt) => {
        if (settled) return;

        if (prompt.armedResolution) {
          if (prompt.armedResolution.action === 'dismiss' && prompt.type === 'beforeunload') {
            settled = true;
            beforeunloadBlockedPayload = makeBeforeUnloadPayload(tab.tabId, url, currentUrl, 'handle_dialog');
            resolve({ intercepted: true, payload: beforeunloadBlockedPayload });
          } else if (prompt.armedResolution.action === 'accept' && prompt.type === 'beforeunload') {
            beforeunloadAccepted = true;
            armLeaveTimer();
          }
          return;
        }

        if (prompt.type === 'beforeunload') {
          if (!leavePage) {
            settled = true;
            beforeunloadBlockedPayload = makeBeforeUnloadPayload(tab.tabId, url, currentUrl, 'default_stay');
            await transport.send('dialog.handle', { tabId, accept: false }).catch(() => {});
            ctx.registry.clearOpenPrompt?.(contextId);
            resolve({ intercepted: true, payload: beforeunloadBlockedPayload });
            return;
          }

          beforeunloadAccepted = true;
          armLeaveTimer();
          await transport.send('dialog.handle', { tabId, accept: true }).catch(() => {});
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

    const navPromise = transport.send('tabs.navigate', { tabId, url, timeoutMs }, timeoutMs);
    navPromise.catch(() => {});

    const navOutcomePromise = navPromise.then(async (res) => {
      if (res && res.ok === false) {
        if (res.error === 'dialog-open') {
          // Let synchronous/queued prompt.opened listeners run first.
          await Promise.resolve();
          if (settled || beforeunloadAccepted) {
            return leaveNavPromise;
          }
          if (res.dialogType === 'beforeunload') {
            if (!leavePage) {
              settled = true;
              beforeunloadBlockedPayload = makeBeforeUnloadPayload(tab.tabId, url, currentUrl, 'default_stay');
              await transport.send('dialog.handle', { tabId, accept: false }).catch(() => {});
              ctx.registry.clearOpenPrompt?.(contextId);
              return { intercepted: true, payload: beforeunloadBlockedPayload };
            }
            beforeunloadAccepted = true;
            armLeaveTimer();
            await transport.send('dialog.handle', { tabId, accept: true }).catch(() => {});
            ctx.registry.clearOpenPrompt?.(contextId);
            return leaveNavPromise;
          }
          settled = true;
          return {
            intercepted: true,
            payload: {
              ok: false,
              error: 'dialog-open',
              sent: true,
              tab_id: tab.tabId,
              requested_url: url,
              dialog_type: res.dialogType || 'alert',
              message: res.message || '',
              note: 'The address was sent, and the page opened a dialog. Answer it with browser_handle_dialog.',
            },
          };
        }

        return {
          intercepted: true,
          payload: {
            ok: false,
            error: res.error === 'tab-closed' ? 'tab-closed' : 'navigation-failed',
            sent: true,
            tab_id: tab.tabId,
            requested_url: url,
            detail: res.error || 'navigation-failed',
          },
        };
      }
      return { intercepted: false, res };
    });

    try {
      const outcome = await Promise.race([navOutcomePromise, promptInterrupt, leaveNavPromise]);
      settled = true;
      return outcome;
    } catch (err) {
      if (beforeunloadBlockedPayload) {
        return { intercepted: true, payload: beforeunloadBlockedPayload };
      }
      throw err;
    } finally {
      if (leaveTimer) clearTimeout(leaveTimer);
      offPrompt();
      offNavigated();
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
        let title = outcome.res?.title;
        if (!title) {
          title = await ctx.evalScript(tab.contextId, 'document.title').catch(() => '');
        }
        const safeTitle = typeof title === 'string' ? title : '';
        ctx.registry.onContextNavigated?.(tab.contextId, finalUrl, safeTitle);
        ctx.registry.setActiveTab?.(chatId, tab.tabId);

        const base = {
          ok: true,
          title: safeTitle,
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
      const res = await transport.send('tabs.list', {});
      ctx.registry.reconcileTree?.(ctx.toTreeNodes(res?.tabs));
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

      const { tabId } = ctx.parseContextId(tab.contextId);
      await transport.send('tabs.activate', {
        tabId,
        ...(params.bring_to_front ? { bringToFront: true } : {}),
      });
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

      const { tabId } = ctx.parseContextId(tab.contextId);
      await transport.send('tabs.close', { tabId });
      ctx.registry.removeTab?.(tab.tabId);
      const remaining = ctx.registry.listTabsForChat ? ctx.registry.listTabsForChat(chatId).length : 0;
      return { ok: true, remaining };
    },

    async handle_dialog({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const { tabId } = ctx.parseContextId(tab.contextId);
      const action = params.action === 'dismiss' ? 'dismiss' : 'accept';
      const accept = action !== 'dismiss';
      const timeout = Number(params.timeout) || 60_000;

      const open = ctx.registry.getOpenPrompt?.(tab.contextId);
      if (open) {
        await transport.send('dialog.handle', {
          tabId,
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
      const { tabId } = ctx.parseContextId(tab.contextId);
      const urlPattern = params.url_pattern || '';
      const timeoutMs = Number(params.timeout) || 15_000;

      const res = await transport.send(
        'network.wait',
        { tabId, urlPattern, timeoutMs },
        timeoutMs + 2000,
      );

      if (!res || res.ok === false) {
        return { ok: false, error: res?.error || 'No matching request within timeout' };
      }

      return {
        ok: true,
        url: res.url,
        status: res.status,
        mimeType: res.mimeType ?? '',
        body: typeof res.body === 'string' ? res.body.slice(0, 5000) : (res.body ?? null),
      };
    },

    async reattach_debugger() {
      try {
        const res = await transport.send('tabs.list', {}, 5000);
        ctx.registry.reconcileTree?.(ctx.toTreeNodes(res?.tabs));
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
