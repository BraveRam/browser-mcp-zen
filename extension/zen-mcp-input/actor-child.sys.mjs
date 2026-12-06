const KEY_ALIASES = Object.freeze({
  Return: 'Enter',
  Esc: 'Escape',
  Space: ' ',
});

const MODIFIER_KEYS = Object.freeze([
  ['ctrl', 'Control'],
  ['shift', 'Shift'],
  ['alt', 'Alt'],
  ['meta', 'Meta'],
]);

const NON_PRINTABLE_VK_MAP = Object.freeze({
  Enter: 'DOM_VK_RETURN',
  Tab: 'DOM_VK_TAB',
  Escape: 'DOM_VK_ESCAPE',
  Backspace: 'DOM_VK_BACK_SPACE',
  Delete: 'DOM_VK_DELETE',
  Insert: 'DOM_VK_INSERT',
  Home: 'DOM_VK_HOME',
  End: 'DOM_VK_END',
  PageUp: 'DOM_VK_PAGE_UP',
  PageDown: 'DOM_VK_PAGE_DOWN',
  ArrowLeft: 'DOM_VK_LEFT',
  ArrowUp: 'DOM_VK_UP',
  ArrowRight: 'DOM_VK_RIGHT',
  ArrowDown: 'DOM_VK_DOWN',
  Pause: 'DOM_VK_PAUSE',
  Help: 'DOM_VK_HELP',
  Clear: 'DOM_VK_CLEAR',
  F1: 'DOM_VK_F1',
  F2: 'DOM_VK_F2',
  F3: 'DOM_VK_F3',
  F4: 'DOM_VK_F4',
  F5: 'DOM_VK_F5',
  F6: 'DOM_VK_F6',
  F7: 'DOM_VK_F7',
  F8: 'DOM_VK_F8',
  F9: 'DOM_VK_F9',
  F10: 'DOM_VK_F10',
  F11: 'DOM_VK_F11',
  F12: 'DOM_VK_F12',
});

let consoleApiStorage = null;
function getConsoleAPIStorage() {
  if (!consoleApiStorage) {
    consoleApiStorage = Cc['@mozilla.org/consoleAPI-storage;1'].getService(
      Ci.nsIConsoleAPIStorage,
    );
  }
  return consoleApiStorage;
}

function formatError(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  try {
    const waived = Cu.waiveXrays(err);
    if (waived?.message) {
      return waived.name ? `${waived.name}: ${waived.message}` : String(waived.message);
    }
  } catch {}
  return String(err);
}

function toCloneSafe(value, depth = 0, seen = new WeakSet()) {
  if (value === undefined || value === null) return value;
  const t = typeof value;
  if (t === 'boolean' || t === 'number' || t === 'string') return value;
  if (t === 'bigint') return value.toString();
  if (t === 'function' || t === 'symbol') return undefined;
  if (depth > 32) return null;

  let v = value;
  try {
    v = Cu.waiveXrays(value);
  } catch {}

  if (v instanceof Date || Object.prototype.toString.call(v) === '[object Date]') {
    return new Date(v.getTime());
  }
  if (v instanceof RegExp || Object.prototype.toString.call(v) === '[object RegExp]') {
    return String(v);
  }
  if (seen.has(v)) return '[Circular]';
  seen.add(v);

  if (Array.isArray(v)) {
    return v.map((item) => toCloneSafe(item, depth + 1, seen));
  }

  try {
    if (v.nodeType && typeof v.nodeName === 'string') {
      return { nodeName: v.nodeName, id: v.id || null };
    }
  } catch {}

  const out = {};
  try {
    for (const key of Object.keys(v)) {
      const safe = toCloneSafe(v[key], depth + 1, seen);
      if (safe !== undefined) out[key] = safe;
    }
  } catch {
    return String(v);
  }
  return out;
}

function formatConsoleArg(arg) {
  if (arg === null) return 'null';
  if (arg === undefined) return 'undefined';
  if (typeof arg === 'string') return arg;
  if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') {
    return String(arg);
  }
  try {
    return JSON.stringify(toCloneSafe(arg));
  } catch {
    return String(arg);
  }
}

function queryDeep(root, selector) {
  try {
    const direct = root.querySelector(selector);
    if (direct) return direct;
  } catch {
    return null;
  }
  for (const node of root.querySelectorAll('*')) {
    if (node.shadowRoot) {
      const nested = queryDeep(node.shadowRoot, selector);
      if (nested) return nested;
    }
  }
  return null;
}

function queryAllDeep(root, selector, out = []) {
  try {
    for (const el of root.querySelectorAll(selector)) out.push(el);
  } catch {
    return out;
  }
  for (const node of root.querySelectorAll('*')) {
    if (node.shadowRoot) queryAllDeep(node.shadowRoot, selector, out);
  }
  return out;
}

function findTextDeep(root, text, wantTag) {
  const tag = wantTag ? String(wantTag).toUpperCase() : null;
  const all = queryAllDeep(root, '*');
  const matches = all.filter((el) => {
    if (tag && el.tagName !== tag) return false;
    return (el.textContent || '').trim().includes(text);
  });
  if (!matches.length) return null;
  const inner = matches.filter((el) => !matches.some((o) => o !== el && el.contains?.(o)));
  return inner[0] || matches[0];
}

function resolveElement(doc, selector, containerSelector) {
  const root = containerSelector ? queryDeep(doc, containerSelector) : doc;
  if (!root) return null;
  if (!selector) {
    return root.matches?.('input[type="file"]') ? root : queryDeep(root, 'input[type="file"]');
  }
  const tagTextMatch = String(selector).match(/^(\w+):text\((.+)\)$/);
  if (tagTextMatch) {
    return findTextDeep(root, tagTextMatch[2], tagTextMatch[1]);
  }
  if (String(selector).startsWith('text=')) {
    return findTextDeep(root, String(selector).slice(5), null);
  }
  return queryDeep(root, selector);
}

export class ZenMcpInputChild extends JSWindowActorChild {
  #sandboxes = new Map();
  #capturedFileInputs = new Map();
  #nextFileToken = 1;
  #seenConsoleEvents = new WeakSet();
  #listening = false;
  #tip = null;
  #consoleListener = null;
  #filePickerObserver = null;

  actorCreated() {
    this.#startObservers();
  }

  handleEvent(event) {
    if (event.type === 'DOMWindowCreated') {
      this.#startObservers();
    }
  }

  didDestroy() {
    this.#stopObservers();
    this.#sandboxes.clear();
    this.#capturedFileInputs.clear();
    this.#tip = null;
  }

  #startObservers() {
    if (this.#listening) return;
    this.#listening = true;

    try {
      const storage = getConsoleAPIStorage();
      storage.addLogEventListener(
        this.#onConsoleAPIMessage,
        Cc['@mozilla.org/systemprincipal;1'].createInstance(Ci.nsIPrincipal),
      );
      const innerId = this.manager?.innerWindowId;
      if (innerId) {
        for (const cached of storage.getEvents(innerId) || []) {
          this.#onConsoleAPIMessage(cached);
        }
      }
    } catch {}

    this.#consoleListener = {
      observe: (message) => {
        if (!(message instanceof Ci.nsIScriptError)) return;
        const innerId = this.manager?.innerWindowId;
        if (!innerId || message.innerWindowID !== innerId) return;
        const { warningFlag, infoFlag } = Ci.nsIScriptError;
        let level = 'error';
        if ((message.flags & warningFlag) === warningFlag) level = 'warn';
        else if ((message.flags & infoFlag) === infoFlag) level = 'info';
        this.sendAsyncMessage('ZenMcpInput:ConsoleEntry', {
          level,
          text: String(message.errorMessage || ''),
          timestamp: message.timeStamp || Date.now(),
        });
      },
      QueryInterface: ChromeUtils.generateQI(['nsIConsoleListener']),
    };
    try {
      Services.console.registerListener(this.#consoleListener);
    } catch {}

    this.#filePickerObserver = {
      observe: (subject) => {
        const win = this.contentWindow;
        if (!win || !subject) return;
        const bc = subject.documentGlobal?.browsingContext;
        if (subject.ownerGlobal !== win && bc !== this.browsingContext) return;
        const token = `fp-${this.#nextFileToken++}`;
        this.#capturedFileInputs.set(token, new WeakRef(subject));
        this.sendAsyncMessage('ZenMcpInput:FilePickerOpening', {
          token,
          multiple: Boolean(subject.multiple),
          accept: String(subject.accept || ''),
        });
      },
      QueryInterface: ChromeUtils.generateQI(['nsIObserver']),
    };
    try {
      Services.obs.addObserver(this.#filePickerObserver, 'file-input-picker-opening');
    } catch {}
  }

  #stopObservers() {
    if (!this.#listening) return;
    this.#listening = false;

    try {
      getConsoleAPIStorage().removeLogEventListener(this.#onConsoleAPIMessage);
    } catch {}
    if (this.#consoleListener) {
      try {
        Services.console.unregisterListener(this.#consoleListener);
      } catch {}
      this.#consoleListener = null;
    }
    if (this.#filePickerObserver) {
      try {
        Services.obs.removeObserver(this.#filePickerObserver, 'file-input-picker-opening');
      } catch {}
      this.#filePickerObserver = null;
    }
  }

  #onConsoleAPIMessage = (message) => {
    const obj = message?.wrappedJSObject;
    if (!obj || this.#seenConsoleEvents.has(obj)) return;
    const innerId = this.manager?.innerWindowId;
    if (!innerId || obj.innerID !== innerId) return;
    this.#seenConsoleEvents.add(obj);

    const args = Array.isArray(obj.arguments) ? obj.arguments : [];
    const text = args.map(formatConsoleArg).join(' ');
    this.sendAsyncMessage('ZenMcpInput:ConsoleEntry', {
      level: String(obj.level || 'log'),
      text,
      timestamp: obj.timeStamp || Date.now(),
    });
  };

  #getOrCreateSandbox(name) {
    const existing = this.#sandboxes.get(name);
    if (existing) return existing;

    const win = this.contentWindow;
    const contentPrincipal = win.document.nodePrincipal;
    const ssm = Services.scriptSecurityManager;
    const principal = contentPrincipal.isSystemPrincipal
      ? ssm.createNullPrincipal(contentPrincipal.originAttributes)
      : [contentPrincipal];

    const sb = Cu.Sandbox(principal, {
      sandboxName: `bmcp:${name}`,
      sandboxPrototype: win,
      sameZoneAs: win,
      wantXrays: true,
      wantExportHelpers: true,
      wantGlobalProperties: ['structuredClone'],
      originAttributes: contentPrincipal.originAttributes,
    });
    this.#sandboxes.set(name, sb);
    return sb;
  }

  async #evalExpression({ code, world = 'MAIN', sandbox, awaitPromise = true }) {
    try {
      let raw;
      if (sandbox) {
        const sb = this.#getOrCreateSandbox(String(sandbox));
        raw = Cu.evalInSandbox(String(code), sb, 'latest', `bmcp:${sandbox}`, 1);
      } else if (world === 'ISOLATED') {
        const sb = this.#getOrCreateSandbox('__isolated__');
        raw = Cu.evalInSandbox(String(code), sb, 'latest', 'bmcp:isolated', 1);
      } else {
        const dataUrl = `data:text/javascript,${encodeURIComponent(String(code))}`;
        const compiled = await ChromeUtils.compileScript(dataUrl, {
          hasReturnValue: true,
          filename: '<bmcp-eval>',
        });
        raw = compiled.executeInGlobal(this.contentWindow);
      }

      if (awaitPromise && raw !== null && (typeof raw === 'object' || typeof raw === 'function')) {
        const waived = Cu.waiveXrays(raw);
        if (waived && typeof waived.then === 'function') {
          raw = await waived;
        }
      }
      return { ok: true, result: toCloneSafe(raw) };
    } catch (err) {
      return { ok: false, error: formatError(err) };
    }
  }

  async #callFunction({ fnSource, args = [], world = 'MAIN', sandbox, awaitPromise = true }) {
    const cleaned = String(fnSource || '').trim().replace(/;+\s*$/, '');
    const argsJson = JSON.stringify(Array.isArray(args) ? args : []);
    const code = `(${cleaned}).apply(null, JSON.parse(${JSON.stringify(argsJson)}))`;
    return this.#evalExpression({ code, world, sandbox, awaitPromise });
  }

  async #dispatchMouse({ mode = 'click', x, y, button, duration = 0 }) {
    const win = this.contentWindow;
    win.document.documentElement?.getBoundingClientRect();
    const wu = win.windowUtils;
    const px = Number(x);
    const py = Number(y);
    const btn = Number.isInteger(button) ? button : mode === 'right_click' ? 2 : 0;
    const pressedButtons = btn === 2 ? 2 : btn === 1 ? 4 : 1;

    const send = (type, b, clicks, buttonsMask) => {
      if (typeof wu.sendMouseEvent === 'function') {
        wu.sendMouseEvent(
          type,
          px,
          py,
          b,
          clicks,
          0,
          false,
          0,
          win.MouseEvent.MOZ_SOURCE_MOUSE,
          true,
          false,
          buttonsMask,
        );
        return;
      }
      win.synthesizeMouseEvent(
        type,
        px,
        py,
        {
          identifier: wu.DEFAULT_MOUSE_POINTER_ID,
          button: b,
          buttons: buttonsMask,
          clickCount: clicks,
          modifiers: 0,
          pressure: 0,
          inputSource: win.MouseEvent.MOZ_SOURCE_MOUSE,
        },
        {
          isDOMEventSynthesized: true,
          isWidgetEventSynthesized: false,
          isAsyncEnabled: false,
        },
      );
    };

    const microTaskLevel = wu.microTaskLevel;
    wu.microTaskLevel = 0;
    try {
      send('mousemove', 0, 0, 0);
      if (mode === 'hover') {
        if (duration > 0) {
          await new Promise((r) => win.setTimeout(r, Math.min(Number(duration), 30_000)));
        }
        return { ok: true };
      }

      try {
        win.document.notifyUserGestureActivation?.();
      } catch {}

      if (mode === 'double_click') {
        send('mousedown', 0, 1, 1);
        send('mouseup', 0, 1, 0);
        send('mousedown', 0, 2, 1);
        send('mouseup', 0, 2, 0);
        return { ok: true };
      }

      send('mousedown', btn, 1, pressedButtons);
      if (btn === 2) {
        send('contextmenu', btn, 1, pressedButtons);
      }
      send('mouseup', btn, 1, 0);
      return { ok: true };
    } finally {
      wu.microTaskLevel = microTaskLevel;
    }
  }

  async #dispatchWheel({ x = 10, y = 10, deltaX = 0, deltaY = 0 }) {
    const win = this.contentWindow;
    win.document.documentElement?.getBoundingClientRect();
    const wu = win.windowUtils;
    const dpr = win.devicePixelRatio || 1;
    const dx = (Number(deltaX) || 0) * dpr;
    const dy = (Number(deltaY) || 0) * dpr;
    const lineX = dx > 0 ? Math.floor(dx) : Math.ceil(dx);
    const lineY = dy > 0 ? Math.floor(dy) : Math.ceil(dy);

    const microTaskLevel = wu.microTaskLevel;
    wu.microTaskLevel = 0;
    try {
      await new Promise((resolve) => {
        wu.sendWheelEvent(
          Number(x) || 10,
          Number(y) || 10,
          dx,
          dy,
          0,
          win.WheelEvent.DOM_DELTA_PIXEL,
          0,
          lineX,
          lineY,
          wu.WHEEL_EVENT_CAUSED_BY_NO_LINE_OR_PAGE_DELTA_DEVICE,
          resolve,
        );
      });
      await ChromeUtils.endWheelTransaction(win);
      await new Promise((r) => win.setTimeout(r, 80));
    } finally {
      wu.microTaskLevel = microTaskLevel;
    }
    await new Promise((r) => Services.tm.dispatchToMainThread(r));
    return { ok: true };
  }

  #getTip() {
    const win = this.contentWindow;
    if (!this.#tip) {
      this.#tip = Cc['@mozilla.org/text-input-processor;1'].createInstance(
        Ci.nsITextInputProcessor,
      );
    }
    if (!this.#tip.beginInputTransactionForTests(win)) {
      this.#tip = Cc['@mozilla.org/text-input-processor;1'].createInstance(
        Ci.nsITextInputProcessor,
      );
      if (!this.#tip.beginInputTransactionForTests(win)) {
        throw new Error('Failed to begin nsITextInputProcessor transaction');
      }
    }
    return this.#tip;
  }

  async #dispatchKey({ key, text, modifiers = {} }) {
    const win = this.contentWindow;
    const tip = this.#getTip();
    const mods = modifiers && typeof modifiers === 'object' ? modifiers : {};
    const hasNonShiftMods = Boolean(mods.ctrl || mods.alt || mods.meta);

    if (typeof text === 'string' && text.length > 0 && !key && !hasNonShiftMods) {
      tip.commitCompositionWith(text);
      return { ok: true };
    }

    const rawKey = key ?? (typeof text === 'string' && text.length === 1 ? text : '');
    if (!rawKey) {
      throw new Error('dispatchKey requires key or text');
    }

    const normalized = KEY_ALIASES[rawKey] ?? String(rawKey);
    const activated = [];

    try {
      for (const [flag, modName] of MODIFIER_KEYS) {
        if (!mods[flag] || tip.getModifierState(modName)) continue;
        const modEv = new win.KeyboardEvent('', { key: modName });
        tip.keydown(
          modEv,
          Ci.nsITextInputProcessor.KEY_NON_PRINTABLE_KEY |
            Ci.nsITextInputProcessor.KEY_DONT_DISPATCH_MODIFIER_KEY_EVENT,
        );
        activated.push(modName);
      }

      let code = '';
      let keyCode = 0;
      let flags = 0;

      if (normalized.length === 1) {
        keyCode = tip.guessKeyCodeValueOfPrintableKeyInUSEnglishKeyboardLayout(normalized, 0);
        code = tip.guessCodeValueOfPrintableKeyInUSEnglishKeyboardLayout(normalized, 0);
        flags = Ci.nsITextInputProcessor.KEY_FORCE_PRINTABLE_KEY;
        if (!keyCode) flags |= Ci.nsITextInputProcessor.KEY_KEEP_KEYCODE_ZERO;
      } else {
        code = tip.computeCodeValueOfNonPrintableKey(normalized, 0);
        const vkName = NON_PRINTABLE_VK_MAP[normalized];
        keyCode = vkName ? win.KeyboardEvent[vkName] || 0 : 0;
        flags = Ci.nsITextInputProcessor.KEY_NON_PRINTABLE_KEY;
      }

      const keyEv = new win.KeyboardEvent('', {
        key: normalized,
        code,
        location: 0,
        keyCode,
      });
      tip.keydown(keyEv, flags);
      tip.keyup(keyEv, flags);
      return { ok: true };
    } finally {
      for (const modName of activated.reverse()) {
        try {
          const modEv = new win.KeyboardEvent('', { key: modName });
          tip.keyup(
            modEv,
            Ci.nsITextInputProcessor.KEY_NON_PRINTABLE_KEY |
              Ci.nsITextInputProcessor.KEY_DONT_DISPATCH_MODIFIER_KEY_EVENT,
          );
        } catch {}
      }
    }
  }

  async #releaseModifiers() {
    const win = this.contentWindow;
    const tip = this.#getTip();
    for (const [, modName] of MODIFIER_KEYS) {
      if (tip.getModifierState(modName)) {
        const modEv = new win.KeyboardEvent('', { key: modName });
        tip.keyup(
          modEv,
          Ci.nsITextInputProcessor.KEY_NON_PRINTABLE_KEY |
            Ci.nsITextInputProcessor.KEY_DONT_DISPATCH_MODIFIER_KEY_EVENT,
        );
      }
    }
    return { ok: true };
  }

  async #setInputFiles({ selector, containerSelector, token, files = [], fileObjs: prebuiltFiles }) {
    const win = this.contentWindow;
    const doc = win.document;

    let el = null;
    if (token) {
      el = this.#capturedFileInputs.get(token)?.deref() || null;
      this.#capturedFileInputs.delete(token);
    } else {
      el = resolveElement(doc, selector, containerSelector);
    }

    if (!el || !win.HTMLInputElement.isInstance(el) || el.type !== 'file' || el.disabled) {
      return { ok: false, error: `File input not found or disabled (${token || selector || 'file'})` };
    }
    const count = Array.isArray(prebuiltFiles) && prebuiltFiles.length ? prebuiltFiles.length : files.length;
    if (count > 1 && !el.multiple) {
      return { ok: false, error: 'Multiple files provided for single-file input' };
    }

    let fileObjs = prebuiltFiles;
    if (!Array.isArray(fileObjs) || fileObjs.length === 0) {
      fileObjs = [];
      for (const filePath of files) {
        fileObjs.push(await File.createFromFileName(String(filePath)));
      }
    }
    el.mozSetFileArray(fileObjs);
    el.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new win.Event('change', { bubbles: true }));

    return {
      ok: true,
      count: fileObjs.length,
      names: Array.from(el.files || []).map((f) => f.name),
    };
  }

  async receiveMessage(message) {
    const { name, data } = message;
    switch (name) {
      case 'ZenMcpInput:Eval':
        return this.#evalExpression(data);
      case 'ZenMcpInput:Call':
        return this.#callFunction(data);
      case 'ZenMcpInput:Mouse':
        return this.#dispatchMouse(data);
      case 'ZenMcpInput:Wheel':
        return this.#dispatchWheel(data);
      case 'ZenMcpInput:Key':
        return this.#dispatchKey(data);
      case 'ZenMcpInput:ReleaseModifiers':
        return this.#releaseModifiers();
      case 'ZenMcpInput:SetFiles':
        return this.#setInputFiles(data);
      default:
        throw new Error(`Unknown ZenMcpInput message: ${name}`);
    }
  }
}
