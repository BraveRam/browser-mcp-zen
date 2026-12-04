function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function flattenFrames(nodes, parentId = null, out = []) {
  for (const node of nodes || []) {
    out.push({
      index: out.length,
      url: node.url || '',
      frame_id: node.context,
      parent_frame_id: parentId,
    });
    if (Array.isArray(node.children) && node.children.length > 0) {
      flattenFrames(node.children, node.context, out);
    }
  }
  return out;
}

function getAskOrigin(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
    if (parsed.protocol === 'file:') return parsed.href.split(/[?#]/)[0];
    return null;
  } catch {
    return null;
  }
}

/**
 * DOM reading, script evaluation, waiting, overlays, frames, localStorage, console, ask_user, and CAPTCHA handlers.
 */
export function createDomScriptHandlers(ctx) {
  const { transport } = ctx;

  function resolveTargetFn() {
    return ctx.scripts.resolveTargetAndRect || ctx.scripts.resolveAndCheckTarget;
  }

  return {
    async get_page_content({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const format = params.format || 'text';
      const selector = params.selector || null;
      const maxChars = Number(params.max_chars) > 0 ? Number(params.max_chars) : 30_000;

      const res = await ctx.callPageScript(
        tab.contextId,
        ctx.scripts.readPageContent,
        [format, selector, maxChars],
        { sandbox: 'bmcp' },
      );

      if (res?.ok === false || res?.found === false) {
        return {
          ok: false,
          error: res?.error || `Element not found: ${selector}`,
          note: 'Without a match the answer would be the whole page.',
        };
      }

      const raw = typeof res?.content === 'string' ? res.content : String(res?.content ?? res ?? '');
      if (raw.length > maxChars) {
        return {
          content: raw.slice(0, maxChars),
          url: tab.url,
          title: tab.title,
          truncated: true,
          total_chars: raw.length,
          note: `The page is ${raw.length} characters; returned first ${maxChars}.`,
        };
      }

      return {
        content: raw,
        url: tab.url,
        title: tab.title,
      };
    },

    async execute_script({ chatId, params, timeoutMs }) {
      const code = params.code ?? params.script;
      if (typeof code !== 'string' || !code.trim()) {
        return {
          ok: false,
          error: 'Missing code. Pass a JavaScript expression in `code` (e.g. an IIFE (() => { ...; return x; })()).',
        };
      }
      const tab = await ctx.getActiveTab(chatId);
      try {
        const value = await ctx.evalScript(tab.contextId, `(${code}\n)`, {
          awaitPromise: true,
          timeoutMs,
        });
        return { result: value, method: 'bidi-main' };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || String(err),
          method: 'bidi-main',
        };
      }
    },

    async extract_list({ chatId, params }) {
      const rowSel = params.selector;
      if (!rowSel) throw new Error('extract_list requires `selector`');
      const tab = await ctx.getActiveTab(chatId);
      const containerSel = params.container || null;
      const maxRows = Math.min(Number(params.max_rows) || 500, 5000);
      const stableNeeded = Number(params.stable_rounds) || 3;
      const waitMs = Number(params.wait_ms) || 350;
      const scrollStep = Number(params.scroll_step) || 0;

      const seen = new Set();
      let rounds = 0;
      let stable = 0;
      let bottomRounds = 0;
      let atEnd = false;
      let lastHeight = null;
      let lastPos = null;
      const MAX_ROUNDS = 300;

      const stepFn = ctx.scripts.extractListStep || ctx.scripts.extractListRound;
      while (seen.size < maxRows && rounds < MAX_ROUNDS) {
        rounds++;
        const round = await ctx.callPageScript(
          tab.contextId,
          stepFn,
          [rowSel, containerSel, [...seen], scrollStep],
          { sandbox: 'bmcp' },
        );
        const rows = Array.isArray(round?.newRows) ? round.newRows : Array.isArray(round?.texts) ? round.texts : [];
        const before = seen.size;
        for (const row of rows) seen.add(row);
        const added = seen.size - before;
        const height = round?.scrollHeight ?? round?.height;
        const pos = round?.scrollTop ?? round?.pos;
        const grew = lastHeight !== null && height > lastHeight;
        const moved = lastPos !== null && pos !== lastPos;
        lastHeight = height ?? lastHeight;
        lastPos = pos ?? lastPos;

        if (added === 0 && !grew && !moved) stable++;
        else stable = 0;

        if (round?.atBottom && added === 0 && !grew && !moved) bottomRounds++;
        else bottomRounds = 0;

        if (bottomRounds >= stableNeeded) {
          atEnd = true;
          break;
        }
        if (stable >= stableNeeded && bottomRounds === 0) break;
        if (!rows.length && rounds > 2) break;

        await sleep(waitMs);
      }

      const collected = [...seen].slice(0, maxRows);
      if (!collected.length) {
        return { rows: [], count: 0, rounds, reached_end: false, truncated: false, error: 'no-rows' };
      }
      return {
        rows: collected,
        count: collected.length,
        rounds,
        reached_end: atEnd,
        truncated: seen.size >= maxRows,
      };
    },

    async wait({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const timeout = Number(params.timeout) || 10_000;
      const deadline = Date.now() + timeout;
      const targetFn = resolveTargetFn();

      while (Date.now() < deadline) {
        const res = await ctx
          .callPageScript(tab.contextId, targetFn, [params.selector, { checkOnly: true }], { sandbox: 'bmcp' })
          .catch(() => null);
        if (res?.found && !res.hidden) return { found: true };
        await sleep(Math.min(300, Math.max(20, deadline - Date.now())));
      }
      return { found: false };
    },

    async dismiss_overlays({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const scope = params.scope || 'non_critical';
      const maxPasses = params.max_passes ?? 3;
      const dismissed = [];
      const skipped = [];

      const dismissFn = ctx.scripts.dismissOverlays || ctx.scripts.dismissOverlaysPass;
      for (let i = 0; i < maxPasses; i++) {
        const pass = await ctx.callPageScript(tab.contextId, dismissFn, [scope], {
          sandbox: 'bmcp',
        });
        if (Array.isArray(pass?.dismissed)) dismissed.push(...pass.dismissed);
        if (Array.isArray(pass?.skipped)) skipped.push(...pass.skipped);
        if (!pass?.dismissed?.length) break;
      }

      return { ok: true, dismissed, skipped, count: dismissed.length };
    },

    async list_frames({ chatId }) {
      const tab = await ctx.getActiveTab(chatId);
      const tree = await transport.send('browsingContext.getTree', { root: tab.contextId });
      const frames = flattenFrames(tree?.contexts ?? tree?.nodes ?? []);
      return { frames };
    },

    async select_frame({ chatId, params, timeoutMs }) {
      const tab = await ctx.getActiveTab(chatId);
      const frameIndex = params.frame_index ?? 0;
      const tree = await transport.send('browsingContext.getTree', { root: tab.contextId });
      const frames = flattenFrames(tree?.contexts ?? tree?.nodes ?? []);

      if (frameIndex < 0 || frameIndex >= frames.length) {
        return {
          error: `Frame ${frameIndex} not found. Available: ${frames.length} frames`,
          frames,
        };
      }

      const targetFrame = frames[frameIndex];
      const code = params.code ?? params.script ?? 'document.body.innerText.slice(0, 5000)';
      try {
        const result = await ctx.evalScript(targetFrame.frame_id, `(${code}\n)`, {
          awaitPromise: true,
          timeoutMs,
        });
        return { result, frame_url: targetFrame.url };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || String(err),
          frame_url: targetFrame.url,
        };
      }
    },

    async get_local_storage({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      if (ctx.scripts.storageOp) {
        const value = await ctx.callPageScript(tab.contextId, ctx.scripts.storageOp, ['get', params.key ?? null]);
        return { value };
      }
      const value = await ctx.callPageScript(tab.contextId, ctx.scripts.getStorageItems, [params.key ?? null]);
      return { value };
    },

    async set_local_storage({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      if (ctx.scripts.storageOp) {
        await ctx.callPageScript(tab.contextId, ctx.scripts.storageOp, ['set', params.key, params.value]);
        return { ok: true };
      }
      await ctx.callPageScript(tab.contextId, ctx.scripts.setStorageItem, [params.key, params.value]);
      return { ok: true };
    },

    async console_logs({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const count = Number(params.count) || 50;
      const logs = ctx.registry.getConsoleLogs ? ctx.registry.getConsoleLogs(tab.tabId, count) : [];
      return { logs };
    },

    async ask_user({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const url = tab.url || '';
      if (!/^(https?|file):/i.test(url)) {
        throw new Error(
          `browser_ask_user draws the question in the tab, and the tab shows ${url || 'about:blank'}. Navigate to a web page first.`,
        );
      }

      const fields = Array.isArray(params.fields) ? params.fields : [];
      const hasFields = fields.length > 0;
      const origin = hasFields ? getAskOrigin(url) : null;
      if (hasFields && !origin) {
        throw new Error('browser_ask_user with fields needs an http(s) or file origin.');
      }

      const timeout = Number(params.timeout) || 120_000;
      const deadline = Date.now() + timeout;
      const askId = `ask-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const chat = ctx.registry.getChat?.(chatId);

      // Do NOT hold withInputLock across ask_user polling so other chats and navigate stay unblocked.
      const spec = {
        askId,
        message: String(params.message ?? ''),
        title: String(params.title ?? 'Agent360 - Action Required'),
        fields: fields.map((f) => ({
          name: String(f?.name ?? ''),
          label: String(f?.label ?? f?.name ?? ''),
          type: String(f?.type ?? 'text'),
        })),
        hasFields,
        sessionLabel: String(chat?.label || chatId),
        deadline,
        origin,
      };

      await ctx.callPageScript(tab.contextId, ctx.scripts.mountAskUserOverlay, [spec], { sandbox: 'bmcp' });

      while (Date.now() < deadline) {
        const liveTab = ctx.registry.getByTabId?.(tab.tabId);
        if (!liveTab) {
          return { acknowledged: false, action: 'tab_closed', values: {} };
        }
        if (hasFields && getAskOrigin(liveTab.url) !== origin) {
          return { acknowledged: false, action: 'navigated', values: {} };
        }

        const polled = await ctx
          .callPageScript(tab.contextId, ctx.scripts.pollAskUserOverlay, [askId], { sandbox: 'bmcp' })
          .catch(() => null);

        const status = polled?.status ?? polled?.action;
        if (status === 'done') {
          return { acknowledged: true, action: 'done', values: polled.values || {} };
        }
        if (status === 'skip') {
          return { acknowledged: true, action: 'skip', values: {} };
        }
        if (status === 'removed') {
          return { acknowledged: false, action: 'removed_by_page', values: {} };
        }
        if (status === 'replaced') {
          return { acknowledged: false, action: 'replaced', values: {} };
        }

        await sleep(Math.min(250, Math.max(20, deadline - Date.now())));
      }

      if (ctx.scripts.unmountAskUserOverlay) {
        await ctx
          .callPageScript(tab.contextId, ctx.scripts.unmountAskUserOverlay, [askId], { sandbox: 'bmcp' })
          .catch(() => {});
      }
      return { acknowledged: false, action: 'timeout', values: {} };
    },

    async solve_captcha({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const action = params.action || 'detect';

      if (action === 'detect') {
        return ctx.callPageScript(tab.contextId, ctx.scripts.detectCaptcha, [], { sandbox: 'bmcp' });
      }

      if (action === 'click_checkbox') {
        const anchor = await ctx.callPageScript(
          tab.contextId,
          resolveTargetFn(),
          ['iframe[src*="recaptcha/api2/anchor"], iframe[src*="recaptcha/enterprise/anchor"]', {}],
          { sandbox: 'bmcp' },
        );
        if (!anchor?.found || !anchor.rect) {
          return { clicked: false, reason: 'reCAPTCHA checkbox iframe not found' };
        }
        const x = Math.round(anchor.rect.x + 27);
        const y = Math.round(anchor.rect.y + 30);
        await ctx.withInputLock(async () => {
          await transport.send('browsingContext.activate', { context: tab.contextId });
          await transport.send('input.performActions', {
            context: tab.contextId,
            actions: [
              {
                type: 'pointer',
                id: 'mouse',
                parameters: { pointerType: 'mouse' },
                actions: [
                  { type: 'pointerMove', duration: 0, x, y },
                  { type: 'pointerDown', button: 0 },
                  { type: 'pointerUp', button: 0 },
                ],
              },
            ],
          });
        });
        await sleep(2500);
        const after = await ctx.callPageScript(tab.contextId, ctx.scripts.detectCaptcha, [], { sandbox: 'bmcp' });
        return { clicked: true, position: { x, y }, after };
      }

      if (action === 'click_grid') {
        const cells = params.cells || [];
        const grid = params.grid === null ? undefined : params.grid;
        if (!Array.isArray(cells) || cells.some((c) => !Number.isInteger(c))) {
          return { clicked: false, error: 'cells must be whole numbers (0-indexed grid cells)' };
        }
        if (grid !== undefined && grid !== 3 && grid !== 4) {
          return { clicked: false, error: 'grid must be 3 or 4' };
        }
        const detected = await ctx.callPageScript(tab.contextId, ctx.scripts.detectCaptcha, [], { sandbox: 'bmcp' });
        const frame = detected?.gridInfo || detected?.challengeFrame;
        if (!frame) {
          return { clicked: false, reason: 'Challenge iframe not found. Take a screenshot to verify CAPTCHA state.' };
        }

        const cols = grid ?? (cells.some((c) => c >= 9) ? 4 : 3);
        const maxCell = cols * cols - 1;
        if (cells.some((c) => c < 0 || c > maxCell)) {
          return { clicked: false, error: `Cell indices out of range for ${cols}x${cols} grid (0-${maxCell})` };
        }

        const gridTop = frame.y + 100;
        const gridLeft = frame.x + 14;
        const cellSize = (frame.width - 28) / cols;

        await ctx.withInputLock(async () => {
          await transport.send('browsingContext.activate', { context: tab.contextId });
          for (const cell of cells) {
            const col = cell % cols;
            const row = Math.floor(cell / cols);
            const x = Math.round(gridLeft + (col + 0.5) * cellSize);
            const y = Math.round(gridTop + (row + 0.5) * cellSize);
            await transport.send('input.performActions', {
              context: tab.contextId,
              actions: [
                {
                  type: 'pointer',
                  id: 'mouse',
                  parameters: { pointerType: 'mouse' },
                  actions: [
                    { type: 'pointerMove', duration: 0, x, y },
                    { type: 'pointerDown', button: 0 },
                    { type: 'pointerUp', button: 0 },
                  ],
                },
              ],
            });
          }
        });
        return { clicked: true, cells, grid: cols };
      }

      if (action === 'ask_human') {
        return {
          method: 'human',
          instructions:
            'Call browser_ask_user with message: "A CAPTCHA needs to be solved. Please solve it in the browser and click Done when finished."',
        };
      }

      return { error: `Unknown action: ${action}` };
    },
  };
}
