(() => {
  'use strict';

  const NATIVE_HOST_NAME = 'com.braveram.browser_mcp_zen';
  const MIN_BACKOFF_MS = 250;
  const MAX_BACKOFF_MS = 5000;
  const DEFAULT_NAV_TIMEOUT_MS = 30_000;
  const DEFAULT_NETWORK_WAIT_MS = 15_000;
  const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

  const {
    PROTOCOL_VERSION,
    splitMessageIntoFrames,
    createChunkedReassembler,
  } = globalThis.NativeFraming;

  let port = null;
  let reassembler = null;
  let reconnectTimer = null;
  let backoffMs = MIN_BACKOFF_MS;
  let stopping = false;

  const promptOpenedSubscribers = new Set();

  function postEnvelope(msg) {
    if (!port) return;
    const frames = splitMessageIntoFrames(msg);
    for (const frame of frames) {
      port.postMessage(frame);
    }
  }

  function emitEvent(event, params) {
    postEnvelope({ v: PROTOCOL_VERSION, kind: 'event', event, params });
  }

  function formatContextId(tabId, frameId = 0) {
    return frameId && frameId > 0 ? `${tabId}:${frameId}` : String(tabId);
  }

  function parseContextString(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const trimmed = raw.trim();
    const colon = trimmed.indexOf(':');
    if (colon === -1) {
      const tabId = Number.parseInt(trimmed, 10);
      return Number.isInteger(tabId) ? { tabId, frameId: 0 } : null;
    }
    const tabId = Number.parseInt(trimmed.slice(0, colon), 10);
    const frameId = Number.parseInt(trimmed.slice(colon + 1), 10);
    if (!Number.isInteger(tabId)) return null;
    return { tabId, frameId: Number.isInteger(frameId) ? frameId : 0 };
  }

  function formatTab(tab) {
    return {
      id: tab.id,
      tabId: tab.id,
      contextId: String(tab.id),
      windowId: tab.windowId,
      url: tab.url || '',
      title: tab.title || '',
      active: Boolean(tab.active),
      cookieStoreId: tab.cookieStoreId || 'firefox-default',
      userContext: tab.cookieStoreId || 'default',
      incognito: Boolean(tab.incognito),
    };
  }

  async function resolveTargetTabId(requestedTabId) {
    if (Number.isInteger(requestedTabId)) {
      return requestedTabId;
    }
    const active = await browser.tabs.query({ active: true, currentWindow: true });
    if (active.length > 0 && Number.isInteger(active[0].id)) {
      return active[0].id;
    }
    const all = await browser.tabs.query({});
    if (all.length > 0 && Number.isInteger(all[0].id)) {
      return all[0].id;
    }
    const created = await browser.tabs.create({ url: 'about:blank', active: false });
    return created.id;
  }

  async function resolveTarget(params) {
    const parsed = parseContextString(params?.contextId ?? params?.context);
    const requestedTabId = Number.isInteger(params?.tabId) ? params.tabId : parsed?.tabId;
    const tabId = await resolveTargetTabId(requestedTabId);
    const frameId = Number.isInteger(params?.frameId)
      ? params.frameId
      : parsed?.frameId ?? 0;
    return { tabId, frameId };
  }

  function waitForTabLoad(tabId, timeoutMs = DEFAULT_NAV_TIMEOUT_MS, initialUrl = '', targetUrl = '') {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        finish({ ok: false, error: 'timeout', tabId, contextId: String(tabId) });
      }, timeoutMs);

      function finish(outcome) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        browser.webNavigation.onCompleted.removeListener(onCompleted);
        browser.webNavigation.onErrorOccurred.removeListener(onErrorOccurred);
        browser.webNavigation.onReferenceFragmentUpdated.removeListener(onFragment);
        browser.webNavigation.onHistoryStateUpdated.removeListener(onHistory);
        browser.tabs.onRemoved.removeListener(onRemoved);
        promptOpenedSubscribers.delete(onPrompt);
        resolve(outcome);
      }

      function onCompleted(details) {
        if (details.tabId !== tabId || details.frameId !== 0) return;
        if (details.url === 'about:blank' && targetUrl && targetUrl !== 'about:blank') return;
        finish({ ok: true, url: details.url });
      }

      function onFragment(details) {
        if (details.tabId !== tabId || details.frameId !== 0) return;
        finish({ ok: true, url: details.url });
      }

      function onHistory(details) {
        if (details.tabId !== tabId || details.frameId !== 0) return;
        finish({ ok: true, url: details.url });
      }

      function onErrorOccurred(details) {
        if (details.tabId !== tabId || details.frameId !== 0) return;
        // Ignore NS_BINDING_ABORTED (0x804b0002 = 2152398850) triggered by Fission process swaps.
        if (details.error === 'Error code 2152398850' || details.error === 'NS_BINDING_ABORTED') {
          return;
        }
        finish({ ok: false, error: details.error || 'navigation-error', url: details.url });
      }

      function onRemoved(removedTabId) {
        if (removedTabId !== tabId) return;
        finish({ ok: false, error: 'tab-closed', tabId });
      }

      function onPrompt(details) {
        if (details.tabId !== tabId) return;
        finish({
          ok: false,
          error: 'dialog-open',
          dialogType: details.type,
          message: details.message,
          tabId,
          contextId: String(tabId),
          url: initialUrl,
        });
      }

      browser.webNavigation.onCompleted.addListener(onCompleted);
      browser.webNavigation.onErrorOccurred.addListener(onErrorOccurred);
      browser.webNavigation.onReferenceFragmentUpdated.addListener(onFragment);
      browser.webNavigation.onHistoryStateUpdated.addListener(onHistory);
      browser.tabs.onRemoved.addListener(onRemoved);
      promptOpenedSubscribers.add(onPrompt);
    });
  }

  function mapSameSite(raw) {
    const val = String(raw || 'lax').toLowerCase();
    if (val === 'none' || val === 'no_restriction') return 'no_restriction';
    if (val === 'default' || val === 'unspecified') return 'unspecified';
    if (val === 'strict') return 'strict';
    return 'lax';
  }

  const RPC_HANDLERS = {
    async ping() {
      return browser.zenMcpInput.ping();
    },

    async 'tabs.list'(params) {
      const query = {};
      if (Number.isInteger(params?.windowId)) query.windowId = params.windowId;
      if (typeof params?.cookieStoreId === 'string') query.cookieStoreId = params.cookieStoreId;
      const tabs = await browser.tabs.query(query);
      return { tabs: tabs.map(formatTab) };
    },

    async 'tabs.create'(params) {
      const url = params?.url ? String(params.url) : 'about:blank';
      const active =
        params?.active !== undefined
          ? Boolean(params.active)
          : params?.background !== undefined
            ? !params.background
            : false;

      const createOpts = { url, active };
      if (Number.isInteger(params?.windowId)) createOpts.windowId = params.windowId;
      const storeId = params?.cookieStoreId || (params?.userContext && params.userContext !== 'default' ? params.userContext : null);
      if (storeId) createOpts.cookieStoreId = String(storeId);

      const earlyCompleted = new Map();
      const earlyErrors = new Map();
      const onEarlyComplete = (d) => {
        if (d.frameId === 0) earlyCompleted.set(d.tabId, d);
      };
      const onEarlyError = (d) => {
        if (d.frameId === 0) earlyErrors.set(d.tabId, d);
      };
      browser.webNavigation.onCompleted.addListener(onEarlyComplete);
      browser.webNavigation.onErrorOccurred.addListener(onEarlyError);

      let tab;
      try {
        tab = await browser.tabs.create(createOpts);
      } finally {
        browser.webNavigation.onCompleted.removeListener(onEarlyComplete);
        browser.webNavigation.onErrorOccurred.removeListener(onEarlyError);
      }

      if (url && url !== 'about:blank' && params?.wait !== 'none') {
        if (!earlyCompleted.has(tab.id) && !earlyErrors.has(tab.id)) {
          const fresh = await browser.tabs.get(tab.id).catch(() => tab);
          if (!(fresh.status === 'complete' && fresh.url && fresh.url !== 'about:blank')) {
            await waitForTabLoad(tab.id, Number(params?.timeoutMs) || DEFAULT_NAV_TIMEOUT_MS, url);
          }
        }
        tab = await browser.tabs.get(tab.id).catch(() => tab);
      }

      return formatTab(tab);
    },

    async 'tabs.activate'(params) {
      const { tabId } = await resolveTarget(params);
      const tab = await browser.tabs.update(tabId, { active: true });
      if (params?.bringToFront && Number.isInteger(tab?.windowId)) {
        await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return { ok: true, ...formatTab(tab) };
    },

    async 'tabs.close'(params) {
      const { tabId } = await resolveTarget(params);
      await browser.tabs.remove(tabId);
      return { ok: true, tabId, contextId: String(tabId) };
    },

    async 'tabs.navigate'(params) {
      const url = String(params?.url || '');
      if (!url) {
        throw Object.assign(new Error('tabs.navigate requires a non-empty url'), { name: 'TypeError' });
      }
      const { tabId } = await resolveTarget(params);
      const beforeTab = await browser.tabs.get(tabId);
      const timeoutMs = Number(params?.timeoutMs) || DEFAULT_NAV_TIMEOUT_MS;
      const loadPromise = params?.wait === 'none'
        ? null
        : waitForTabLoad(tabId, timeoutMs, beforeTab.url || '', url);

      await browser.tabs.update(tabId, { url });

      if (loadPromise) {
        const outcome = await loadPromise;
        if (!outcome.ok) {
          return outcome;
        }
      }

      const afterTab = await browser.tabs.get(tabId).catch(() => beforeTab);
      return {
        ok: true,
        tabId,
        contextId: String(tabId),
        url: afterTab.url || url,
        title: afterTab.title || '',
      };
    },

    async 'tabs.getFrames'(params) {
      const { tabId } = await resolveTarget(params);
      const rawFrames = (await browser.webNavigation.getAllFrames({ tabId })) || [];
      return {
        tabId,
        frames: rawFrames.map((f, index) => ({
          index,
          frameId: f.frameId,
          parentFrameId: f.parentFrameId,
          contextId: formatContextId(tabId, f.frameId),
          url: f.url || '',
        })),
      };
    },

    async 'tabs.capture'(params) {
      const { tabId } = await resolveTarget(params);
      const format = params?.format === 'jpeg' ? 'jpeg' : 'png';
      const quality = Number.isInteger(params?.quality) ? params.quality : 92;

      let dataUrl;
      try {
        dataUrl = await browser.tabs.captureTab(tabId, {
          format,
          ...(format === 'jpeg' ? { quality } : {}),
        });
      } catch {
        const fallback = await browser.zenMcpInput.captureTab({ tabId, format, quality });
        dataUrl = fallback.dataUrl;
      }

      return {
        ok: true,
        tabId,
        contextId: String(tabId),
        dataUrl,
        image: dataUrl,
      };
    },

    async 'containers.create'(params) {
      const identity = await browser.contextualIdentities.create({
        name: String(params?.name || 'MCP'),
        color: String(params?.color || 'blue'),
        icon: String(params?.icon || 'circle'),
      });
      return {
        cookieStoreId: identity.cookieStoreId,
        userContext: identity.cookieStoreId,
        name: identity.name,
        color: identity.color,
        icon: identity.icon,
      };
    },

    async 'containers.remove'(params) {
      const storeId = String(params?.cookieStoreId || params?.userContext || '');
      if (!storeId) {
        throw Object.assign(new Error('containers.remove requires cookieStoreId'), { name: 'TypeError' });
      }
      await browser.contextualIdentities.remove(storeId);
      return { ok: true, cookieStoreId: storeId };
    },

    async 'script.eval'(params) {
      const code = params?.code;
      if (typeof code !== 'string' || !code.trim()) {
        throw Object.assign(new Error('script.eval requires a non-empty string code'), {
          name: 'TypeError',
        });
      }
      const { tabId, frameId } = await resolveTarget(params);
      const res = await browser.zenMcpInput.evalInTab({
        tabId,
        frameId,
        code,
        world: params?.world || 'MAIN',
        ...(params?.sandbox ? { sandbox: String(params.sandbox) } : {}),
        awaitPromise: params?.awaitPromise !== false,
      });
      if (!res?.ok) {
        throw new Error(res?.error || 'evalInTab failed');
      }
      const resolvedFrame = res.frameId ?? frameId;
      return {
        tabId,
        frameId: resolvedFrame,
        contextId: formatContextId(tabId, resolvedFrame),
        result: res.result,
      };
    },

    async 'script.call'(params) {
      const fnSource = params?.fnSource;
      if (typeof fnSource !== 'string' || !fnSource.trim()) {
        throw Object.assign(new Error('script.call requires a non-empty string fnSource'), {
          name: 'TypeError',
        });
      }
      const { tabId, frameId } = await resolveTarget(params);
      const res = await browser.zenMcpInput.callInTab({
        tabId,
        frameId,
        fnSource,
        args: Array.isArray(params?.args) ? params.args : [],
        world: params?.world || 'MAIN',
        ...(params?.sandbox ? { sandbox: String(params.sandbox) } : {}),
        awaitPromise: params?.awaitPromise !== false,
      });
      if (!res?.ok) {
        throw new Error(res?.error || 'callInTab failed');
      }
      const resolvedFrame = res.frameId ?? frameId;
      return {
        tabId,
        frameId: resolvedFrame,
        contextId: formatContextId(tabId, resolvedFrame),
        result: res.result,
      };
    },

    async 'input.mouse'(params) {
      const { tabId, frameId } = await resolveTarget(params);
      const mode = String(params?.mode || 'click');
      const x = Number(params?.x);
      const y = Number(params?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw Object.assign(new Error('input.mouse requires finite numeric x and y'), {
          name: 'TypeError',
        });
      }
      await browser.zenMcpInput.dispatchMouse({
        tabId,
        frameId,
        mode,
        x,
        y,
        ...(Number.isInteger(params?.button) ? { button: params.button } : {}),
        ...(Number.isFinite(params?.duration) ? { duration: Number(params.duration) } : {}),
      });
      return { ok: true, tabId, frameId, mode, x, y };
    },

    async 'input.wheel'(params) {
      const { tabId, frameId } = await resolveTarget(params);
      const x = Number.isFinite(params?.x) ? Number(params.x) : 10;
      const y = Number.isFinite(params?.y) ? Number(params.y) : 10;
      const deltaX = Number.isFinite(params?.deltaX) ? Number(params.deltaX) : 0;
      const deltaY = Number.isFinite(params?.deltaY) ? Number(params.deltaY) : 0;
      await browser.zenMcpInput.dispatchWheel({ tabId, frameId, x, y, deltaX, deltaY });
      return { ok: true, tabId, frameId, x, y, deltaX, deltaY };
    },

    async 'input.key'(params) {
      const { tabId, frameId } = await resolveTarget(params);
      await browser.zenMcpInput.dispatchKey({
        tabId,
        frameId,
        ...(params?.key !== undefined ? { key: String(params.key) } : {}),
        ...(params?.text !== undefined ? { text: String(params.text) } : {}),
        ...(params?.modifiers && typeof params.modifiers === 'object'
          ? { modifiers: params.modifiers }
          : {}),
      });
      return {
        ok: true,
        tabId,
        frameId,
        key: params?.key ?? null,
        text: params?.text ?? null,
      };
    },

    async 'input.releaseModifiers'(params) {
      const { tabId, frameId } = await resolveTarget(params);
      await browser.zenMcpInput.releaseModifiers({ tabId, frameId });
      return { ok: true, tabId, frameId };
    },

    async 'input.setFiles'(params) {
      const { tabId, frameId } = await resolveTarget(params);
      const files = Array.isArray(params?.files) ? params.files.map(String) : [];
      const res = await browser.zenMcpInput.setInputFiles({
        tabId,
        frameId,
        ...(params?.selector ? { selector: String(params.selector) } : {}),
        ...(params?.containerSelector ? { containerSelector: String(params.containerSelector) } : {}),
        ...(params?.token ? { token: String(params.token) } : {}),
        files,
      });
      if (!res?.ok) {
        throw new Error(res?.error || 'setInputFiles failed');
      }
      return { ...res, tabId, frameId };
    },

    async 'input.armFilePicker'(params) {
      const { tabId } = await resolveTarget(params);
      const timeoutMs = Number.isInteger(params?.timeoutMs) ? params.timeoutMs : 10_000;
      return browser.zenMcpInput.armFilePicker({ tabId, timeoutMs });
    },

    async 'dialog.handle'(params) {
      const { tabId } = await resolveTarget(params);
      const accept = params?.accept !== false;
      const userText = params?.userText ?? params?.text;
      const res = await browser.zenMcpInput.handleUserPrompt({
        tabId,
        accept: Boolean(accept),
        ...(userText !== undefined ? { userText: String(userText) } : {}),
      });
      if (!res?.ok) {
        throw new Error(res?.error || 'handleUserPrompt failed');
      }
      return res;
    },

    async 'cookies.get'(params) {
      const details = {};
      if (params?.domain) details.domain = String(params.domain).replace(/^\.+/, '');
      if (params?.url) details.url = String(params.url);
      if (params?.name) details.name = String(params.name);
      const storeId = params?.storeId || params?.cookieStoreId || (params?.userContext && params.userContext !== 'default' ? params.userContext : null);
      if (storeId) details.storeId = String(storeId);
      const cookies = await browser.cookies.getAll(details);
      return {
        cookies: cookies.map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          secure: c.secure,
          httpOnly: c.httpOnly,
          sameSite: c.sameSite,
          expirationDate: c.expirationDate,
          storeId: c.storeId,
        })),
      };
    },

    async 'cookies.set'(params) {
      const list = Array.isArray(params?.cookies) ? params.cookies : [params];
      const results = [];
      for (const c of list) {
        const domain = c?.domain ? String(c.domain) : undefined;
        const path = c?.path ? String(c.path) : '/';
        const secure = c?.secure !== undefined ? Boolean(c.secure) : true;
        const url = c?.url
          ? String(c.url)
          : domain
            ? `${secure ? 'https' : 'http'}://${domain.replace(/^\.+/, '')}${path}`
            : undefined;
        if (!url) {
          results.push({ ok: false, name: c?.name, error: 'url or domain is required' });
          continue;
        }
        const spec = {
          url,
          name: String(c?.name ?? ''),
          value: String(c?.value ?? ''),
          path,
          secure,
          httpOnly: Boolean(c?.httpOnly),
          sameSite: mapSameSite(c?.sameSite),
        };
        if (domain) spec.domain = domain;
        const exp = c?.expirationDate ?? c?.expiry;
        if (exp !== undefined && exp !== null) spec.expirationDate = Number(exp);
        const storeId = c?.storeId || c?.cookieStoreId || (c?.userContext && c.userContext !== 'default' ? c.userContext : null);
        if (storeId) spec.storeId = String(storeId);

        const setRes = await browser.cookies.set(spec);
        results.push({ ok: Boolean(setRes), name: spec.name, cookie: setRes || null });
      }
      return { ok: results.every((r) => r.ok), results };
    },

    async 'network.wait'(params) {
      const { tabId } = await resolveTarget(params);
      const urlPattern = params?.urlPattern ? String(params.urlPattern) : '';
      const timeoutMs = Number(params?.timeoutMs) || DEFAULT_NETWORK_WAIT_MS;
      const captureBody = params?.captureBody !== false;
      const maxBodyBytes = Number(params?.maxBodyBytes) || DEFAULT_MAX_BODY_BYTES;

      return new Promise((resolve) => {
        const pending = new Map();
        let settled = false;

        const cleanup = () => {
          browser.webRequest.onBeforeRequest.removeListener(onBeforeRequest);
          browser.webRequest.onCompleted.removeListener(onCompleted);
          browser.webRequest.onErrorOccurred.removeListener(onErrorOccurred);
        };

        const finish = (payload) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          for (const entry of pending.values()) {
            try {
              entry.filter?.disconnect();
            } catch {}
          }
          pending.clear();
          resolve(payload);
        };

        const timer = setTimeout(() => {
          finish({ ok: false, error: 'No matching request within timeout' });
        }, timeoutMs);

        const tryResolveEntry = (requestId) => {
          const entry = pending.get(requestId);
          if (!entry || !entry.completed || !entry.bodyDone) return;
          pending.delete(requestId);

          let body = null;
          if (captureBody) {
            const merged = new Uint8Array(entry.totalBytes);
            let offset = 0;
            for (const chunk of entry.chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            body = new TextDecoder('utf-8', { fatal: false }).decode(merged);
          }

          const headers = entry.completed.responseHeaders || [];
          const ctHeader = headers.find((h) => String(h.name).toLowerCase() === 'content-type');
          finish({
            ok: true,
            requestId,
            tabId,
            contextId: String(tabId),
            url: entry.completed.url,
            status: entry.completed.statusCode,
            method: entry.method,
            mimeType: ctHeader ? ctHeader.value : '',
            headers,
            body,
            truncated: entry.truncated,
          });
        };

        const onBeforeRequest = (details) => {
          if (settled || details.tabId !== tabId) return;
          if (urlPattern && !details.url.includes(urlPattern)) return;

          const entry = {
            method: details.method,
            chunks: [],
            totalBytes: 0,
            truncated: false,
            bodyDone: !captureBody,
            completed: null,
            filter: null,
          };
          pending.set(details.requestId, entry);

          if (captureBody) {
            const filter = browser.webRequest.filterResponseData(details.requestId);
            entry.filter = filter;
            filter.ondata = (ev) => {
              const chunk = new Uint8Array(ev.data);
              if (entry.totalBytes < maxBodyBytes) {
                const remain = maxBodyBytes - entry.totalBytes;
                const slice = chunk.byteLength <= remain ? chunk : chunk.subarray(0, remain);
                if (slice.byteLength < chunk.byteLength) entry.truncated = true;
                entry.chunks.push(slice);
                entry.totalBytes += slice.byteLength;
              } else {
                entry.truncated = true;
              }
              filter.write(ev.data);
            };
            filter.onstop = () => {
              entry.bodyDone = true;
              try {
                filter.disconnect();
              } catch {}
              tryResolveEntry(details.requestId);
            };
            filter.onerror = () => {
              entry.bodyDone = true;
              try {
                filter.disconnect();
              } catch {}
              tryResolveEntry(details.requestId);
            };
          }
        };

        const onCompleted = (details) => {
          const entry = pending.get(details.requestId);
          if (!entry) return;
          entry.completed = details;
          tryResolveEntry(details.requestId);
        };

        const onErrorOccurred = (details) => {
          const entry = pending.get(details.requestId);
          if (!entry) return;
          try {
            entry.filter?.disconnect();
          } catch {}
          pending.delete(details.requestId);
        };

        const filterSpec = { urls: ['<all_urls>'], tabId };
        if (captureBody) {
          browser.webRequest.onBeforeRequest.addListener(onBeforeRequest, filterSpec, ['blocking']);
        } else {
          browser.webRequest.onBeforeRequest.addListener(onBeforeRequest, filterSpec);
        }
        browser.webRequest.onCompleted.addListener(onCompleted, filterSpec, ['responseHeaders']);
        browser.webRequest.onErrorOccurred.addListener(onErrorOccurred, filterSpec);
      });
    },
  };

  async function handleRpc(msg) {
    const { id, method, params } = msg;
    const handler = Object.hasOwn(RPC_HANDLERS, method) ? RPC_HANDLERS[method] : null;
    if (!handler) {
      postEnvelope({
        v: PROTOCOL_VERSION,
        kind: 'rpc_res',
        id,
        ok: false,
        error: { name: 'Error', message: `Unknown method: ${String(method)}` },
      });
      return;
    }

    try {
      const result = await handler(params || {});
      postEnvelope({ v: PROTOCOL_VERSION, kind: 'rpc_res', id, ok: true, result });
    } catch (err) {
      postEnvelope({
        v: PROTOCOL_VERSION,
        kind: 'rpc_res',
        id,
        ok: false,
        error: {
          name: err?.name || 'Error',
          message: err?.message || String(err),
        },
      });
    }
  }

  function wireExtensionEvents() {
    browser.tabs.onCreated.addListener((tab) => {
      emitEvent('tab.created', formatTab(tab));
    });

    browser.tabs.onRemoved.addListener((tabId, removeInfo) => {
      emitEvent('tab.removed', {
        tabId,
        contextId: String(tabId),
        windowId: removeInfo?.windowId,
        isWindowClosing: Boolean(removeInfo?.isWindowClosing),
      });
    });

    browser.webNavigation.onCompleted.addListener(async (details) => {
      if (details.tabId < 0) return;
      let title = '';
      if (details.frameId === 0) {
        const tab = await browser.tabs.get(details.tabId).catch(() => null);
        title = tab?.title || '';
      }
      emitEvent('tab.navigated', {
        tabId: details.tabId,
        frameId: details.frameId,
        contextId: formatContextId(details.tabId, details.frameId),
        url: details.url,
        title,
      });
    });

    browser.zenMcpInput.onPromptOpened.addListener((details) => {
      for (const fn of [...promptOpenedSubscribers]) {
        try {
          fn(details);
        } catch {}
      }
      emitEvent('prompt.opened', details);
    });

    browser.zenMcpInput.onPromptClosed.addListener((details) => {
      emitEvent('prompt.closed', details);
    });

    browser.zenMcpInput.onConsoleEntry.addListener((entry) => {
      emitEvent('console.entry', entry);
    });

    browser.zenMcpInput.onFilePickerOpening.addListener((details) => {
      emitEvent('fileDialog.opened', details);
    });

    browser.webRequest.onBeforeRequest.addListener(
      (details) => {
        if (details.tabId < 0) return;
        emitEvent('network.request', {
          tabId: details.tabId,
          frameId: details.frameId,
          contextId: formatContextId(details.tabId, details.frameId),
          requestId: details.requestId,
          url: details.url,
          method: details.method,
          type: details.type,
          timestamp: details.timeStamp,
        });
      },
      { urls: ['<all_urls>'] },
    );

    browser.webRequest.onCompleted.addListener(
      (details) => {
        if (details.tabId < 0) return;
        const headers = details.responseHeaders || [];
        const ctHeader = headers.find((h) => String(h.name).toLowerCase() === 'content-type');
        emitEvent('network.response', {
          tabId: details.tabId,
          frameId: details.frameId,
          contextId: formatContextId(details.tabId, details.frameId),
          requestId: details.requestId,
          url: details.url,
          status: details.statusCode,
          method: details.method,
          mimeType: ctHeader ? ctHeader.value : '',
          headers,
          timestamp: details.timeStamp,
        });
      },
      { urls: ['<all_urls>'] },
      ['responseHeaders'],
    );
  }

  function handleNativeMessage(msg) {
    if (msg.kind === 'hello_ack') {
      backoffMs = MIN_BACKOFF_MS;
      return;
    }
    if (msg.kind === 'rpc_req') {
      void handleRpc(msg);
    }
  }

  function scheduleReconnect() {
    if (stopping || reconnectTimer !== null) return;
    const delay = backoffMs;
    backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectNative();
    }, delay);
  }

  function connectNative() {
    if (stopping || port) return;
    try {
      port = browser.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (err) {
      console.error('[browser-mcp-zen] connectNative failed:', err);
      port = null;
      scheduleReconnect();
      return;
    }

    reassembler = createChunkedReassembler({
      timeoutMs: 30_000,
      onMessage: handleNativeMessage,
      onError: (err) => console.error('[browser-mcp-zen] framing error:', err),
    });

    port.onMessage.addListener((frame) => {
      reassembler?.push(frame);
    });

    port.onDisconnect.addListener(() => {
      reassembler?.dispose();
      reassembler = null;
      port = null;
      if (!stopping) {
        scheduleReconnect();
      }
    });

    const manifest = browser.runtime.getManifest();
    postEnvelope({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      extensionId: browser.runtime.id,
      extensionVersion: manifest.version,
      capabilities: Object.keys(RPC_HANDLERS),
    });
  }

  browser.runtime.onSuspend?.addListener(() => {
    stopping = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reassembler?.dispose();
    reassembler = null;
    port?.disconnect();
    port = null;
  });

  wireExtensionEvents();
  connectNative();
})();
