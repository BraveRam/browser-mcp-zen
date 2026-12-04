const KEY_MAP = Object.freeze({
  Enter: '\uE007',
  Return: '\uE007',
  Tab: '\uE004',
  Escape: '\uE00C',
  Esc: '\uE00C',
  Backspace: '\uE003',
  Delete: '\uE017',
  Insert: '\uE016',
  Home: '\uE011',
  End: '\uE010',
  PageUp: '\uE00E',
  PageDown: '\uE00F',
  ArrowLeft: '\uE012',
  ArrowUp: '\uE013',
  ArrowRight: '\uE014',
  ArrowDown: '\uE015',
  Space: ' ',
  ' ': ' ',
  F1: '\uE031',
  F2: '\uE032',
  F3: '\uE033',
  F4: '\uE034',
  F5: '\uE035',
  F6: '\uE036',
  F7: '\uE037',
  F8: '\uE038',
  F9: '\uE039',
  F10: '\uE03A',
  F11: '\uE03B',
  F12: '\uE03C',
});

const MODIFIER_MAP = Object.freeze([
  ['ctrl', '\uE009'],
  ['shift', '\uE008'],
  ['alt', '\uE00A'],
  ['meta', '\uE03D'],
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeFilesParam(params) {
  if (Array.isArray(params.files)) return params.files.filter(Boolean);
  const single = params.files || params.file || params.file_path;
  return single ? [single] : [];
}

function parsePngDimensions(base64) {
  try {
    const buf = Buffer.from(base64, 'base64');
    if (buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
    return {
      image_width: buf.readUInt32BE(16),
      image_height: buf.readUInt32BE(20),
    };
  } catch {
    return null;
  }
}

function toBiDiKeyValue(rawKey) {
  if (Object.hasOwn(KEY_MAP, rawKey)) return KEY_MAP[rawKey];
  return String(rawKey);
}

function pointerActionSteps(mode, x, y, duration) {
  const rx = Math.round(x);
  const ry = Math.round(y);
  if (mode === 'hover') {
    return [
      { type: 'pointerMove', duration: 0, x: rx, y: ry },
      { type: 'pause', duration: Number(duration) || 500 },
    ];
  }
  if (mode === 'double_click') {
    return [
      { type: 'pointerMove', duration: 0, x: rx, y: ry },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
      { type: 'pause', duration: 40 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
    ];
  }
  const button = mode === 'right_click' ? 2 : 0;
  return [
    { type: 'pointerMove', duration: 0, x: rx, y: ry },
    { type: 'pointerDown', button },
    { type: 'pointerUp', button },
  ];
}

function interpretPointerGuard(guard, actionLabel) {
  if (!guard) {
    return { ok: true, method: 'bidi', landed: null, maybe_landed: true };
  }
  if (guard.covered || guard.blocked) {
    return {
      ok: false,
      method: 'bidi',
      error: 'covered',
      covered_by: guard.covered_by || guard.blocked,
      landed: false,
      ...(guard.pressed ? { maybe_landed: true } : {}),
    };
  }
  if (guard.landed === true || guard.detached === true) {
    return { ok: true, method: 'bidi', landed: true };
  }
  if (guard.landed === false) {
    return { ok: false, method: 'bidi', landed: false, error: `${actionLabel}-not-delivered` };
  }
  return { ok: true, method: 'bidi', landed: null, maybe_landed: true };
}

function formatFileUploadResult(guard, files, extra) {
  if (!guard) {
    return {
      ok: true,
      ...extra,
      unknown: true,
      note: 'Files were sent, but the input could not be read back.',
    };
  }
  const attached = guard.currentFiles ?? guard.attached ?? [];
  const seen = guard.seenInField ?? guard.seen_in_field ?? [];
  const cleared = Boolean(guard.cleared_by_page || (attached.length === 0 && seen.length > 0));
  if (attached.length === 0 && cleared) {
    return {
      ok: true,
      ...extra,
      seen_in_field: seen,
      cleared_by_page: true,
      ...(seen.length !== files.length ? { differs: true } : {}),
    };
  }
  if (attached.length === 0) {
    return { ok: false, ...extra, error: 'file-not-attached' };
  }
  return {
    ok: true,
    ...extra,
    attached,
    ...(attached.length !== files.length ? { differs: true } : {}),
  };
}

/**
 * Input, mouse/keyboard action, form fill, file upload/drop, and screenshot handlers.
 */
export function createInputHandlers(ctx) {
  const { transport } = ctx;

  function resolveTargetFn() {
    return ctx.scripts.resolveTargetAndRect || ctx.scripts.resolveAndCheckTarget;
  }

  async function resolveTarget(contextId, selector, opts = {}) {
    return ctx.callPageScript(contextId, resolveTargetFn(), [selector, opts], { sandbox: 'bmcp' });
  }

  async function dispatchPointer(contextId, x, y, mode, allowInner = false, duration = 500) {
    const guardTypes =
      mode === 'hover'
        ? ['mouseover', 'mousemove']
        : mode === 'double_click'
          ? ['dblclick', 'click']
          : mode === 'right_click'
            ? ['contextmenu']
            : ['click'];

    return ctx.withInputLock(async () => {
      await transport.send('browsingContext.activate', { context: contextId });
      if (ctx.scripts.armPointerGuard) {
        const armed = await ctx
          .callPageScript(contextId, ctx.scripts.armPointerGuard, [x, y, guardTypes, allowInner], { sandbox: 'bmcp' })
          .catch(() => null);
        if (armed?.covered || armed?.blocked) {
          return {
            ok: false,
            method: 'bidi',
            error: 'covered',
            covered_by: armed.covered_by || armed.blocked,
            landed: false,
          };
        }
      }

      await transport.send('input.performActions', {
        context: contextId,
        actions: [
          {
            type: 'pointer',
            id: 'mouse',
            parameters: { pointerType: 'mouse' },
            actions: pointerActionSteps(mode, x, y, duration),
          },
        ],
      });

      const guard = ctx.scripts.readPointerGuard
        ? await ctx.callPageScript(contextId, ctx.scripts.readPointerGuard, [x, y], { sandbox: 'bmcp' }).catch(() => null)
        : { landed: true };
      return interpretPointerGuard(guard, mode.replace('_', '-'));
    });
  }

  async function runPointerTool(chatId, params, mode) {
    const tab = await ctx.getActiveTab(chatId);
    const allowInner = mode === 'right_click' || mode === 'hover';
    const target = await resolveTarget(tab.contextId, params.selector, { allowInner });

    if (!target?.found) {
      if (target?.hidden) {
        return {
          ok: false,
          error: `Element found but not visible (0x0): ${params.selector}`,
          hidden: true,
          tag: target.tag,
        };
      }
      return { ok: false, error: `Element not found: ${params.selector}` };
    }
    if (target.hidden) {
      return {
        ok: false,
        error: `Element found but not visible (0x0): ${params.selector}`,
        hidden: true,
        tag: target.tag,
      };
    }
    if (target.covered && !(allowInner && target.covered?.inside)) {
      return {
        ok: false,
        error: 'covered',
        covered_by: target.covered_by || target.covered,
        tag: target.tag,
        text: target.text,
        landed: false,
      };
    }

    const pt = target.center || { x: target.x, y: target.y };
    const result = await dispatchPointer(tab.contextId, pt.x, pt.y, mode, allowInner, params.duration);
    const extra = {};
    if (mode === 'double_click') extra.double_clicked = result.landed === true;
    if (mode === 'right_click') extra.right_clicked = result.landed === true;
    return {
      ...result,
      ...extra,
      tag: target.tag,
      text: target.text,
    };
  }

  async function typeStringViaActions(contextId, text) {
    const actions = [];
    for (const ch of String(text)) {
      actions.push({ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch });
    }
    if (!actions.length) return;
    await transport.send('input.performActions', {
      context: contextId,
      actions: [{ type: 'key', id: 'kbd', actions }],
    });
    await transport.send('input.releaseActions', { context: contextId }).catch(() => {});
  }

  async function pressKeyImpl(contextId, params) {
    const mapped = toBiDiKeyValue(params.key);
    const activeMods = MODIFIER_MAP.filter(([flag]) => Boolean(params[flag])).map(([, code]) => code);
    const actions = [
      ...activeMods.map((value) => ({ type: 'keyDown', value })),
      { type: 'keyDown', value: mapped },
      { type: 'keyUp', value: mapped },
      ...[...activeMods].reverse().map((value) => ({ type: 'keyUp', value })),
    ];

    return ctx.withInputLock(async () => {
      await transport.send('browsingContext.activate', { context: contextId });
      if (ctx.scripts.armKeyGuard) {
        await ctx.callPageScript(contextId, ctx.scripts.armKeyGuard, [params.key], { sandbox: 'bmcp' }).catch(() => null);
      }

      try {
        await transport.send('input.performActions', {
          context: contextId,
          actions: [{ type: 'key', id: 'kbd', actions }],
        });
      } finally {
        await transport.send('input.releaseActions', { context: contextId }).catch(() => {});
      }

      const guard = ctx.scripts.readKeyGuard
        ? await ctx.callPageScript(contextId, ctx.scripts.readKeyGuard, [], { sandbox: 'bmcp' }).catch(() => null)
        : { seen: true };

      if (guard?.landed === true || guard?.seen === true || guard?.navigated) {
        return { ok: true, key: params.key, landed: true };
      }
      if (guard?.landed === false || guard?.seen === false) {
        return { ok: false, key: params.key, landed: false, error: 'key-not-delivered' };
      }
      return { ok: true, key: params.key, landed: null, maybe_landed: true };
    });
  }

  async function setFilesOnSharedId(contextId, selectorForGuard, sharedId, files, extra) {
    if (ctx.scripts.armFileChangeGuard) {
      await ctx
        .callPageScript(contextId, ctx.scripts.armFileChangeGuard, [selectorForGuard], { sandbox: 'bmcp' })
        .catch(() => null);
    }
    await transport.send('input.setFiles', {
      context: contextId,
      element: { sharedId },
      files,
    });
    const guard = ctx.scripts.readFileChangeGuard
      ? await ctx
          .callPageScript(contextId, ctx.scripts.readFileChangeGuard, [selectorForGuard], { sandbox: 'bmcp' })
          .catch(() => null)
      : { attached: files };
    return formatFileUploadResult(guard, files, extra);
  }

  return {
    click: ({ chatId, params }) => runPointerTool(chatId, params, 'click'),
    double_click: ({ chatId, params }) => runPointerTool(chatId, params, 'double_click'),
    right_click: ({ chatId, params }) => runPointerTool(chatId, params, 'right_click'),
    hover: ({ chatId, params }) => runPointerTool(chatId, params, 'hover'),

    async click_xy({ chatId, params }) {
      if (typeof params.x !== 'number' || typeof params.y !== 'number') {
        return { ok: false, error: 'x and y (numbers, CSS pixels in viewport) are required' };
      }
      const tab = await ctx.getActiveTab(chatId);
      await ctx.withInputLock(async () => {
        await transport.send('browsingContext.activate', { context: tab.contextId });
        await transport.send('input.performActions', {
          context: tab.contextId,
          actions: [
            {
              type: 'pointer',
              id: 'mouse',
              parameters: { pointerType: 'mouse' },
              actions: pointerActionSteps('click', params.x, params.y),
            },
          ],
        });
      });
      return { ok: true, clicked_at: { x: params.x, y: params.y }, landed: true };
    },

    async press_key({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      return pressKeyImpl(tab.contextId, params);
    },

    async fill({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const expected = String(params.value ?? '');
      const isTextSel =
        typeof params.selector === 'string' &&
        (params.selector.startsWith('text=') || /^\w+:text\(/.test(params.selector));

      if (isTextSel) {
        const target = await resolveTarget(tab.contextId, params.selector, {});
        if (!target?.found) return { ok: false, error: `Element not found: ${params.selector}` };
        if (target.covered) {
          return {
            ok: false,
            error: 'covered',
            covered_by: target.covered_by || target.covered,
            tag: target.tag,
            text: target.text,
            landed: false,
          };
        }
        const pt = target.center || { x: target.x, y: target.y };
        const clicked = await dispatchPointer(tab.contextId, pt.x, pt.y, 'click');
        if (!clicked.ok) return clicked;
        await ctx.withInputLock(async () => {
          await typeStringViaActions(tab.contextId, expected);
        });
        const actual = await ctx
          .evalScript(
            tab.contextId,
            '(() => { const a = document.activeElement; return a && "value" in a ? String(a.value) : null; })()',
          )
          .catch(() => null);
        if (actual == null) return { ok: true, method: 'bidi', unknown: true };
        if (actual === '' && expected !== '') {
          return { ok: false, method: 'bidi', error: 'field-is-empty', value: actual, actual };
        }
        if (actual === expected) return { ok: true, method: 'bidi', value: actual, actual };
        return { ok: true, method: 'bidi', differs: true, value: actual, actual };
      }

      const fillFn = ctx.scripts.fillElementValue || ctx.scripts.fillInputElement;
      const res = await ctx.callPageScript(tab.contextId, fillFn, [params.selector, expected], { sandbox: 'bmcp' });
      if (!res || res.ok === false || res.found === false) {
        return { ok: false, error: res?.error || `Element not found: ${params.selector}`, method: 'bidi' };
      }
      if (res.disabled) return { ok: false, error: 'field-disabled', method: 'bidi' };
      if (res.readonly) return { ok: false, error: 'field-readonly', method: 'bidi' };

      const actual = res.actual ?? res.value;
      if (actual === '' && expected !== '') {
        return { ok: false, error: 'field-is-empty', value: actual, actual, method: 'bidi' };
      }
      if (res.differs) {
        return {
          ok: true,
          value: actual,
          actual,
          differs: true,
          ...(res.unchanged ? { unchanged: true } : {}),
          method: 'bidi',
        };
      }
      if (res.framework_did_not_hear || res.frameworkHeard === false) {
        return { ok: true, value: actual, actual, framework_did_not_hear: true, method: 'bidi' };
      }
      return { ok: true, value: actual, actual, method: 'bidi' };
    },

    async scroll({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      if (params.selector) {
        const target = await resolveTarget(tab.contextId, params.selector, { scrollIntoView: true });
        if (!target?.found) return { ok: false, error: `Element not found: ${params.selector}` };
        return { ok: true, scrolled_to: params.selector };
      }

      const dx = Number(params.x) || 0;
      const dy = Number(params.y) || 0;
      const start = await ctx
        .evalScript(tab.contextId, '({ x: window.scrollX, y: window.scrollY })')
        .catch(() => null);

      let wheelErr = null;
      try {
        await ctx.withInputLock(async () => {
          await transport.send('browsingContext.activate', { context: tab.contextId });
          // Zen headless applies 2x wheel delta; halve requested delta and verify actual scrollY/scrollX.
          const deltaX = dx === 0 ? 0 : Math.trunc(dx / 2) || Math.sign(dx);
          const deltaY = dy === 0 ? 0 : Math.trunc(dy / 2) || Math.sign(dy);
          await transport.send('input.performActions', {
            context: tab.contextId,
            actions: [
              {
                type: 'wheel',
                id: 'wheel',
                actions: [{ type: 'scroll', x: 10, y: 10, deltaX, deltaY }],
              },
            ],
          });
        });
      } catch (err) {
        wheelErr = err;
      }

      let pos = await ctx
        .evalScript(tab.contextId, '({ x: window.scrollX, y: window.scrollY })')
        .catch(() => null);

      if (wheelErr && start) {
        pos = await ctx
          .evalScript(
            tab.contextId,
            `(() => { window.scrollTo(${start.x} + ${dx}, ${start.y} + ${dy}); return { x: window.scrollX, y: window.scrollY }; })()`,
          )
          .catch(() => null);
        return {
          ok: Boolean(pos),
          method: 'fallback',
          position: pos,
          foer: start,
          ...(pos ? {} : { error: 'scroll-failed', wheel_error: wheelErr.message }),
        };
      }

      return {
        ok: true,
        method: 'wheel',
        position: pos || { x: dx, y: dy },
        ...(start ? { foer: start } : {}),
      };
    },

    async select_option({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const wanted = params.option ?? params.value ?? params.label;
      if (typeof wanted !== 'string' || !wanted) {
        return { ok: false, error: 'Missing `option` (text or value of option to select).' };
      }

      const selectFn = ctx.scripts.selectOption || ctx.scripts.selectOptionElement;
      const check = await ctx.callPageScript(
        tab.contextId,
        selectFn,
        [params.selector, wanted, 'check'],
        { sandbox: 'bmcp' },
      );

      if (check?.isNative === false) {
        const trigger = await resolveTarget(tab.contextId, params.selector, {});
        if (!trigger?.found) return { ok: false, error: `Dropdown trigger not found: ${params.selector}` };
        if (trigger.covered) {
          return { ok: false, error: 'covered', covered_by: trigger.covered_by || trigger.covered, landed: false };
        }
        const pt = trigger.center || { x: trigger.x, y: trigger.y };
        const openClick = await dispatchPointer(tab.contextId, pt.x, pt.y, 'click');
        if (!openClick.ok && openClick.landed === false) return openClick;

        await sleep(Number(params.wait) || 300);
        const picked = await ctx.callPageScript(
          tab.contextId,
          selectFn,
          [params.selector, wanted, 'pick'],
          { sandbox: 'bmcp' },
        );
        if (picked?.ok) return picked;

        const opt = await resolveTarget(tab.contextId, `text=${wanted}`, {});
        if (!opt?.found) {
          return { ok: false, error: `Option not found: ${wanted}`, trigger_clicked: true };
        }
        if (opt.covered) {
          return {
            ok: false,
            error: 'covered',
            covered_by: opt.covered_by || opt.covered,
            trigger_clicked: true,
          };
        }
        const optPt = opt.center || { x: opt.x, y: opt.y };
        const optClick = await dispatchPointer(tab.contextId, optPt.x, optPt.y, 'click');
        return {
          ...optClick,
          type: 'custom_dropdown',
          selected: wanted,
        };
      }

      const res = await ctx.callPageScript(
        tab.contextId,
        selectFn,
        [params.selector, wanted],
        { sandbox: 'bmcp' },
      );
      return res;
    },

    async set_combobox({ chatId, params }) {
      if (!params.selector) return { ok: false, error: 'selector required' };
      const values = Array.isArray(params.values)
        ? params.values
        : params.value !== undefined && params.value !== null && params.value !== ''
          ? [params.value]
          : [];
      if (values.length === 0) {
        return { ok: false, error: 'value or values required' };
      }

      const tab = await ctx.getActiveTab(chatId);
      const queryChars = Number(params.query_chars) || 4;
      const waitMs = Number(params.wait_ms) || 3000;
      const results = [];

      const comboboxFn = ctx.scripts.setCombobox || ctx.scripts.setComboboxStep;
      for (const val of values) {
        const openStep = await ctx.callPageScript(
          tab.contextId,
          comboboxFn,
          [params.selector, 'check', val],
          { sandbox: 'bmcp' },
        );
        if (openStep?.error === 'native-select' || openStep?.isNativeSelect) {
          return { ok: false, error: 'native-select', selector: params.selector };
        }
        if (openStep?.ok === false) {
          results.push({ value: val, ok: false, error: openStep.error || 'input-not-found' });
          continue;
        }

        const target = await resolveTarget(tab.contextId, params.selector, {});
        if (target?.found && !target.covered) {
          const pt = target.center || { x: target.x, y: target.y };
          await dispatchPointer(tab.contextId, pt.x, pt.y, 'click');
        }

        const query = String(val).slice(0, Math.min(queryChars, String(val).length));
        await ctx.withInputLock(async () => {
          await typeStringViaActions(tab.contextId, query);
        });

        const deadline = Date.now() + waitMs;
        let selected = null;
        while (Date.now() < deadline) {
          const ready = await ctx.callPageScript(
            tab.contextId,
            comboboxFn,
            [params.selector, 'hasOptions', val],
            { sandbox: 'bmcp' },
          );
          if (ready?.ready) {
            selected = await ctx.callPageScript(
              tab.contextId,
              comboboxFn,
              [params.selector, 'pick', val],
              { sandbox: 'bmcp' },
            );
            if (selected?.ok) break;
          }
          await sleep(100);
        }

        if (selected?.ok) {
          results.push({ value: val, ok: true, method: selected.method, selected: selected.selected });
        } else {
          results.push({ value: val, ok: false, error: selected?.error || 'no-options-rendered' });
        }
      }

      return { ok: results.every((r) => r.ok), results };
    },

    async set_date({ chatId, params }) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(params.date || ''))) {
        return { ok: false, error: `date must be ISO format YYYY-MM-DD, got: ${params.date}` };
      }
      const tab = await ctx.getActiveTab(chatId);
      const dateFn = ctx.scripts.setDate || ctx.scripts.setDateElement;
      const res = await ctx.callPageScript(
        tab.contextId,
        dateFn,
        [params.selector, params.date, Boolean(params.skip_picker)],
        { sandbox: 'bmcp' },
      );

      if ((res?.method === 'needs-masked-or-picker' || res?.method === 'masked-info') && res.formattedDate) {
        const target = await resolveTarget(tab.contextId, params.selector, {});
        if (target?.found) {
          const pt = target.center || { x: target.x, y: target.y };
          await dispatchPointer(tab.contextId, pt.x, pt.y, 'click');
          await ctx.withInputLock(async () => {
            await typeStringViaActions(tab.contextId, res.formattedDate);
          });
        }
        const readBack = await ctx
          .callPageScript(
            tab.contextId,
            dateFn,
            [params.selector, params.date, true],
            { sandbox: 'bmcp' },
          )
          .catch(() => null);
        if (readBack?.inputInfo?.value) {
          return { ok: true, method: 'masked-typed', value: readBack.inputInfo.value, inputInfo: readBack.inputInfo };
        }
      }

      return res;
    },

    async upload_file({ chatId, params }) {
      const files = normalizeFilesParam(params);
      if (!files.length) {
        return { ok: false, error: 'No file given. Use `files` (array) or `file` (a single path).' };
      }
      const tab = await ctx.getActiveTab(chatId);
      const selector = params.selector || 'input[type="file"]';

      const findFn = ctx.scripts.findElementForInput || ctx.scripts.resolveElementRef;
      const nodeRef = await ctx.callPageScript(
        tab.contextId,
        findFn,
        [selector],
        { resultOwnership: 'root' },
      );
      const sharedId = nodeRef?.sharedId;
      if (!sharedId) {
        return { ok: false, found: false, error: `File input not found: ${selector}` };
      }

      return setFilesOnSharedId(tab.contextId, selector, sharedId, files, { files });
    },

    async drop_file({ chatId, params }) {
      const files = normalizeFilesParam(params);
      if (!files.length) return { ok: false, error: 'files or file required' };

      const tab = await ctx.getActiveTab(chatId);
      const selector = params.selector || 'body';

      const inspected = await ctx
        .callPageScript(tab.contextId, ctx.scripts.inspectFileInputs, [selector], { sandbox: 'bmcp' })
        .catch(() => null);

      const inspectedSel = inspected?.found ? inspected.input?.selector : inspected?.selector;
      if (inspectedSel) {
        const findFn = ctx.scripts.findElementForInput || ctx.scripts.resolveElementRef;
        const nodeRef = await ctx
          .callPageScript(tab.contextId, findFn, [inspectedSel], { resultOwnership: 'root' })
          .catch(() => null);
        if (nodeRef?.sharedId) {
          return setFilesOnSharedId(tab.contextId, inspectedSel, nodeRef.sharedId, files, {
            method: 'hidden-input',
            files,
          });
        }
      }

      const timeout = Number(params.timeout) || 10_000;
      const target = await resolveTarget(tab.contextId, selector, {});
      if (!target?.found) {
        return { ok: false, error: 'no-file-input-found', reason: 'target-not-found' };
      }

      let offFileDialog = () => {};
      const dialogPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          offFileDialog();
          resolve(null);
        }, timeout);
        ctx.registry.armFileDialog?.(tab.contextId, timeout);
        offFileDialog = ctx.waitFileDialog(tab.contextId, (ev) => {
          clearTimeout(timer);
          offFileDialog();
          resolve(ev);
        });
      });

      const pt = target.center || { x: target.x, y: target.y };
      await dispatchPointer(tab.contextId, pt.x, pt.y, 'click');
      const opened = await dialogPromise;

      if (opened?.element?.sharedId) {
        return setFilesOnSharedId(tab.contextId, selector, opened.element.sharedId, files, {
          method: 'file-chooser',
          files,
        });
      }

      return {
        ok: false,
        error: 'no-file-input-found',
        hint: 'No <input type="file"> inside target, and clicking it opened no file dialog.',
      };
    },

    async screenshot({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      if (params?.bring_to_front) {
        await transport.send('browsingContext.activate', { context: tab.contextId }).catch(() => {});
      }
      const shot = await transport.send('browsingContext.captureScreenshot', { context: tab.contextId });
      const metrics = await ctx
        .callPageScript(tab.contextId, ctx.scripts.getViewportMetrics, [], { sandbox: 'bmcp' })
        .catch(() => null);
      const dims = parsePngDimensions(shot.data || '');

      return {
        image: `data:image/png;base64,${shot.data}`,
        viewport: {
          css_width: metrics?.css_width ?? null,
          css_height: metrics?.css_height ?? null,
          device_pixel_ratio: metrics?.device_pixel_ratio ?? 1,
          ...(dims || {}),
        },
      };
    },
  };
}
