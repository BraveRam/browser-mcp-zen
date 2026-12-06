function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeFilesParam(params) {
  if (Array.isArray(params.files)) return params.files.filter(Boolean);
  const single = params.files || params.file || params.file_path;
  return single ? [single] : [];
}

function parsePngDimensions(dataUrl) {
  try {
    const base64 = String(dataUrl || '').replace(/^data:image\/\w+;base64,/, '');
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

function interpretPointerGuard(guard, actionLabel) {
  if (!guard) {
    return { ok: true, method: 'extension', landed: null, maybe_landed: true };
  }
  if (guard.covered || guard.blocked) {
    return {
      ok: false,
      method: 'extension',
      error: 'covered',
      covered_by: guard.covered_by || guard.blocked,
      landed: false,
      ...(guard.pressed ? { maybe_landed: true } : {}),
    };
  }
  if (guard.landed === true || guard.detached === true) {
    return { ok: true, method: 'extension', landed: true };
  }
  if (guard.landed === false) {
    return { ok: false, method: 'extension', landed: false, error: `${actionLabel}-not-delivered` };
  }
  return { ok: true, method: 'extension', landed: null, maybe_landed: true };
}

function formatFileUploadResult(guard, setRes, files, extra) {
  if (!guard) {
    const attached = Array.isArray(setRes?.names) ? setRes.names : [];
    if (attached.length > 0) {
      return {
        ok: true,
        ...extra,
        attached,
        ...(attached.length !== files.length ? { differs: true } : {}),
      };
    }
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
    const fallbackNames = Array.isArray(setRes?.names) ? setRes.names : [];
    if (fallbackNames.length > 0 && seen.length === 0) {
      return {
        ok: true,
        ...extra,
        attached: fallbackNames,
        ...(fallbackNames.length !== files.length ? { differs: true } : {}),
      };
    }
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
    const { tabId, frameId } = ctx.parseContextId(contextId);
    const guardTypes =
      mode === 'hover'
        ? ['mouseover', 'mousemove']
        : mode === 'double_click'
          ? ['dblclick', 'click']
          : mode === 'right_click'
            ? ['contextmenu']
            : ['click'];

    return ctx.withInputLock(async () => {
      await transport.send('tabs.activate', { tabId });
      if (ctx.scripts.armPointerGuard) {
        const armed = await ctx
          .callPageScript(contextId, ctx.scripts.armPointerGuard, [x, y, guardTypes, allowInner], {
            sandbox: 'bmcp',
          })
          .catch(() => null);
        if (armed?.covered || armed?.blocked) {
          return {
            ok: false,
            method: 'extension',
            error: 'covered',
            covered_by: armed.covered_by || armed.blocked,
            landed: false,
          };
        }
      }

      await transport.send('input.mouse', {
        tabId,
        ...(frameId ? { frameId } : {}),
        mode,
        x,
        y,
        button: mode === 'right_click' ? 2 : 0,
        ...(mode === 'hover' ? { duration: Number(duration) || 500 } : {}),
      });

      const guard = ctx.scripts.readPointerGuard
        ? await ctx
            .callPageScript(contextId, ctx.scripts.readPointerGuard, [x, y], { sandbox: 'bmcp' })
            .catch(() => null)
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

  async function typeText(contextId, text) {
    const value = String(text ?? '');
    if (!value) return;
    const { tabId, frameId } = ctx.parseContextId(contextId);
    await transport.send('input.key', {
      tabId,
      ...(frameId ? { frameId } : {}),
      text: value,
    });
    await transport.send('input.releaseModifiers', { tabId }).catch(() => {});
  }

  async function pressKeyImpl(contextId, params) {
    const { tabId, frameId } = ctx.parseContextId(contextId);
    const modifiers = {};
    for (const flag of ['ctrl', 'shift', 'alt', 'meta']) {
      if (params[flag]) modifiers[flag] = true;
    }
    const hasMods = Object.keys(modifiers).length > 0;

    return ctx.withInputLock(async () => {
      await transport.send('tabs.activate', { tabId });
      if (ctx.scripts.armKeyGuard) {
        await ctx
          .callPageScript(contextId, ctx.scripts.armKeyGuard, [params.key], { sandbox: 'bmcp' })
          .catch(() => null);
      }

      try {
        await transport.send('input.key', {
          tabId,
          ...(frameId ? { frameId } : {}),
          key: String(params.key),
          ...(hasMods ? { modifiers } : {}),
        });
      } finally {
        await transport.send('input.releaseModifiers', { tabId }).catch(() => {});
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

  async function setFilesViaExtension(contextId, selectorForGuard, targetSpec, files, extra) {
    const { tabId, frameId } = ctx.parseContextId(contextId);
    let armed = null;
    if (selectorForGuard && ctx.scripts.armFileChangeGuard) {
      armed = await ctx
        .callPageScript(contextId, ctx.scripts.armFileChangeGuard, [selectorForGuard], { sandbox: 'bmcp' })
        .catch(() => null);
    }

    const setRes = await transport.send('input.setFiles', {
      tabId,
      ...(targetSpec.frameId ? { frameId: targetSpec.frameId } : frameId ? { frameId } : {}),
      ...(targetSpec.token ? { token: targetSpec.token } : {}),
      ...(targetSpec.selector ? { selector: targetSpec.selector } : {}),
      ...(targetSpec.containerSelector ? { containerSelector: targetSpec.containerSelector } : {}),
      files,
    });

    const guard =
      armed?.armed && ctx.scripts.readFileChangeGuard
        ? await ctx
            .callPageScript(contextId, ctx.scripts.readFileChangeGuard, [selectorForGuard], { sandbox: 'bmcp' })
            .catch(() => null)
        : null;
    return formatFileUploadResult(guard, setRes, files, extra);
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
      const { tabId, frameId } = ctx.parseContextId(tab.contextId);
      await ctx.withInputLock(async () => {
        await transport.send('tabs.activate', { tabId });
        await transport.send('input.mouse', {
          tabId,
          ...(frameId ? { frameId } : {}),
          mode: 'click',
          x: params.x,
          y: params.y,
          button: 0,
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
          await typeText(tab.contextId, expected);
        });
        const actual = await ctx
          .evalScript(
            tab.contextId,
            '(() => { const a = document.activeElement; return a && "value" in a ? String(a.value) : null; })()',
          )
          .catch(() => null);
        if (actual == null) return { ok: true, method: 'extension', unknown: true };
        if (actual === '' && expected !== '') {
          return { ok: false, method: 'extension', error: 'field-is-empty', value: actual, actual };
        }
        if (actual === expected) return { ok: true, method: 'extension', value: actual, actual };
        return { ok: true, method: 'extension', differs: true, value: actual, actual };
      }

      const fillFn = ctx.scripts.fillElementValue || ctx.scripts.fillInputElement;
      const res = await ctx.callPageScript(tab.contextId, fillFn, [params.selector, expected], { sandbox: 'bmcp' });
      if (!res || res.ok === false || res.found === false) {
        return { ok: false, error: res?.error || `Element not found: ${params.selector}`, method: 'extension' };
      }
      if (res.disabled) return { ok: false, error: 'field-disabled', method: 'extension' };
      if (res.readonly) return { ok: false, error: 'field-readonly', method: 'extension' };

      const actual = res.actual ?? res.value;
      if (actual === '' && expected !== '') {
        return { ok: false, error: 'field-is-empty', value: actual, actual, method: 'extension' };
      }
      if (res.differs) {
        return {
          ok: true,
          value: actual,
          actual,
          differs: true,
          ...(res.unchanged ? { unchanged: true } : {}),
          method: 'extension',
        };
      }
      if (res.framework_did_not_hear || res.frameworkHeard === false) {
        return { ok: true, value: actual, actual, framework_did_not_hear: true, method: 'extension' };
      }
      return { ok: true, value: actual, actual, method: 'extension' };
    },

    async scroll({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const { tabId, frameId } = ctx.parseContextId(tab.contextId);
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
          await transport.send('tabs.activate', { tabId });
          await transport.send('input.wheel', {
            tabId,
            ...(frameId ? { frameId } : {}),
            x: 10,
            y: 10,
            deltaX: dx,
            deltaY: dy,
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
          await typeText(tab.contextId, query);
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
            await typeText(tab.contextId, res.formattedDate);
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

      try {
        return await setFilesViaExtension(tab.contextId, selector, { selector }, files, { files });
      } catch (err) {
        const msg = err?.message || String(err);
        if (/not found/i.test(msg)) {
          return { ok: false, found: false, error: `File input not found: ${selector}` };
        }
        throw err;
      }
    },

    async drop_file({ chatId, params }) {
      const files = normalizeFilesParam(params);
      if (!files.length) return { ok: false, error: 'files or file required' };

      const tab = await ctx.getActiveTab(chatId);
      const { tabId } = ctx.parseContextId(tab.contextId);
      const selector = params.selector || 'body';

      const inspected = await ctx
        .callPageScript(tab.contextId, ctx.scripts.inspectFileInputs, [selector], { sandbox: 'bmcp' })
        .catch(() => null);

      const inspectedSel = inspected?.found ? inspected.input?.selector : inspected?.selector;
      if (inspectedSel) {
        return setFilesViaExtension(tab.contextId, inspectedSel, { selector: inspectedSel }, files, {
          method: 'hidden-input',
          files,
        });
      }
      if (inspected?.found) {
        return setFilesViaExtension(
          tab.contextId,
          null,
          { containerSelector: selector === 'body' ? undefined : selector },
          files,
          { method: 'hidden-input', files },
        );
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

      await transport.send('input.armFilePicker', { tabId, timeoutMs: timeout });
      const pt = target.center || { x: target.x, y: target.y };
      await dispatchPointer(tab.contextId, pt.x, pt.y, 'click');
      const opened = await dialogPromise;

      if (opened?.token) {
        return setFilesViaExtension(
          tab.contextId,
          null,
          { token: opened.token, frameId: opened.frameId },
          files,
          { method: 'file-chooser', files },
        );
      }

      return {
        ok: false,
        error: 'no-file-input-found',
        hint: 'No <input type="file"> inside target, and clicking it opened no file dialog.',
      };
    },

    async screenshot({ chatId, params }) {
      const tab = await ctx.getActiveTab(chatId);
      const { tabId } = ctx.parseContextId(tab.contextId);
      if (params?.bring_to_front) {
        await transport.send('tabs.activate', { tabId, bringToFront: true }).catch(() => {});
      }
      const shot = await transport.send('tabs.capture', { tabId });
      const dataUrl =
        shot?.dataUrl ||
        shot?.image ||
        (shot?.data ? `data:image/png;base64,${shot.data}` : '');
      const metrics = await ctx
        .callPageScript(tab.contextId, ctx.scripts.getViewportMetrics, [], { sandbox: 'bmcp' })
        .catch(() => null);
      const dims = parsePngDimensions(dataUrl);

      return {
        image: dataUrl,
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
