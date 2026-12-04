import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createTabRegistry } from '../src/zen/tab-registry.mjs';
import { PAGE_SCRIPTS } from '../src/zen/page-scripts.mjs';
import { BiDiSessionError } from '../src/domain/types.mjs';

function createMiniDom({
  url = 'https://example.com/app',
  title = 'Example App',
  innerWidth = 1280,
  innerHeight = 720,
  visibilityState = 'visible',
} = {}) {
  class MiniEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = init.cancelable !== false;
      this.defaultPrevented = false;
      this.propagationStopped = false;
      this.immediateStopped = false;
      this.isTrusted = Boolean(init.isTrusted);
      this.clientX = init.clientX ?? 0;
      this.clientY = init.clientY ?? 0;
      this.key = init.key ?? '';
      this.button = init.button ?? 0;
      this.target = null;
      this.currentTarget = null;
      this._path = init.path || null;
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
    stopPropagation() {
      this.propagationStopped = true;
    }
    stopImmediatePropagation() {
      this.immediateStopped = true;
      this.propagationStopped = true;
    }
    composedPath() {
      if (this._path) return this._path;
      const path = [];
      for (let n = this.target; n; n = n.assignedSlot || n.parentNode || n.host) {
        path.push(n);
      }
      path.push(win);
      return path;
    }
  }

  class MiniClassList {
    constructor(el) {
      this.el = el;
    }
    _tokens() {
      return String(this.el.className || '').trim().split(/\s+/).filter(Boolean);
    }
    contains(cls) {
      return this._tokens().includes(cls);
    }
    add(...items) {
      const set = new Set(this._tokens());
      for (const c of items) set.add(c);
      this.el.className = [...set].join(' ');
    }
  }

  function matchSingleSelector(el, sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s === '*') return true;

    if (s.includes(':not(')) {
      const idx = s.indexOf(':not(');
      const base = s.slice(0, idx);
      let restNot = s.slice(idx);
      if (base && !matchSingleSelector(el, base)) return false;
      while (restNot.startsWith(':not(')) {
        const end = restNot.indexOf(')');
        if (end < 0) return false;
        const inner = restNot.slice(5, end);
        if (matchSingleSelector(el, inner)) return false;
        restNot = restNot.slice(end + 1);
      }
      return restNot.length === 0;
    }
    if (s.endsWith(':modal')) {
      const base = s.slice(0, -6);
      return matchSingleSelector(el, base) && Boolean(el._isModal);
    }
    if (s.endsWith(':disabled')) {
      const base = s.slice(0, -9);
      return (!base || matchSingleSelector(el, base)) && Boolean(el.disabled);
    }

    let rest = s;
    const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rest);
    if (tagMatch && !rest.startsWith('.') && !rest.startsWith('#') && !rest.startsWith('[')) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }

    while (rest.length > 0) {
      if (rest.startsWith('#')) {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith('.')) {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || !el.classList.contains(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith('[')) {
        const m = /^\[([a-zA-Z0-9_-]+)(?:([*^$]?=)"([^"]*)"(\s+i)?)?\]/.exec(rest);
        if (!m) return false;
        const [, attr, op, expected, caseFlag] = m;
        const raw = el.getAttribute(attr);
        if (raw === null) return false;
        if (op) {
          const lhs = caseFlag ? raw.toLowerCase() : raw;
          const rhs = caseFlag ? expected.toLowerCase() : expected;
          if (op === '=' && lhs !== rhs) return false;
          if (op === '*=' && !lhs.includes(rhs)) return false;
          if (op === '^=' && !lhs.startsWith(rhs)) return false;
          if (op === '$=' && !lhs.endsWith(rhs)) return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelectorList(el, selectorList) {
    if (!el || el.nodeType !== 1) return false;
    return String(selectorList)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => {
        const outsideBrackets = part.replace(/\[[^\]]*\]/g, '');
        if (outsideBrackets.includes(' ')) {
          const tokens = part.split(/\s+(?![^\[]*\])/);
          if (!matchSingleSelector(el, tokens[tokens.length - 1])) return false;
          let cur = el.parentElement;
          for (let i = tokens.length - 2; i >= 0; i--) {
            while (cur && !matchSingleSelector(cur, tokens[i])) cur = cur.parentElement;
            if (!cur) return false;
            cur = cur.parentElement;
          }
          return true;
        }
        return matchSingleSelector(el, part);
      });
  }

  function queryAllInRoot(root, selectorList) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children || []) {
        if (matchesSelectorList(child, selectorList)) out.push(child);
        visit(child);
      }
    };
    visit(root);
    return out;
  }

  class MiniElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.childNodes = [];
      this.parentNode = null;
      this.parentElement = null;
      this.attributes = new Map();
      this.style = {};
      this.className = '';
      this.classList = new MiniClassList(this);
      this.listeners = new Map();
      this.shadowRoot = null;
      this._closedShadow = null;
      this.assignedSlot = null;
      this._rect = { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, x: 0, y: 0 };
      this._clientRects = null;
      this._computedStyle = { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'visible', whiteSpace: 'normal' };
      this._text = '';
      this._value = '';
      this.disabled = false;
      this.readOnly = false;
      this.isConnected = false;
      this.scrollTop = 0;
      this.scrollHeight = 40;
      this.clientHeight = 40;
      this.clickedCount = 0;
      this.focused = false;
      this.blurred = false;
    }
    get id() { return this.attributes.get('id') || ''; }
    set id(v) { this.attributes.set('id', String(v)); }
    get type() { return this.attributes.get('type') || ''; }
    set type(v) { this.attributes.set('type', String(v)); }
    get name() { return this.attributes.get('name') || ''; }
    set name(v) { this.attributes.set('name', String(v)); }
    get placeholder() { return this.attributes.get('placeholder') || ''; }
    set placeholder(v) { this.attributes.set('placeholder', String(v)); }
    get accept() { return this.attributes.get('accept') || ''; }
    set accept(v) { this.attributes.set('accept', String(v)); }
    get title() { return this.attributes.get('title') || ''; }
    set title(v) { this.attributes.set('title', String(v)); }
    get value() { return this._value; }
    set value(v) { this._value = String(v); }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v);
      this.children = [];
      this.childNodes = [];
    }
    get innerText() { return this.textContent; }
    get outerHTML() { return `<${this.tagName.toLowerCase()}>${this.textContent}</${this.tagName.toLowerCase()}>`; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }
    get control() {
      if (this.tagName !== 'LABEL') return null;
      const forId = this.getAttribute('for');
      if (forId) return doc.getElementById(forId);
      return this.querySelector('input,select,textarea');
    }
    get labels() {
      if (!this.id) return [];
      return doc.querySelectorAll(`label[for="${this.id}"]`);
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) {
      if (k === 'class') return this.className || this.attributes.get('class') || null;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(k) { this.attributes.delete(k); }
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this;
      child.isConnected = this.isConnected;
      const mark = (n, conn) => {
        n.isConnected = conn;
        for (const c of n.children || []) mark(c, conn);
        if (n.shadowRoot) mark(n.shadowRoot, conn);
        if (n._closedShadow) mark(n._closedShadow, conn);
      };
      mark(child, this.isConnected);
      this.children.push(child);
      this.childNodes.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
      this.parentNode = null;
      this.parentElement = null;
      this.isConnected = false;
    }
    attachShadow({ mode }) {
      const root = new MiniElement('#shadow-root');
      root.host = this;
      root.isConnected = this.isConnected;
      root.elementFromPoint = (x, y) => doc._shadowHitMap?.get(root)?.(x, y) ?? null;
      if (mode === 'open') this.shadowRoot = root;
      else this._closedShadow = root;
      return root;
    }
    getRootNode() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur.tagName === '#SHADOW-ROOT' ? cur : doc;
    }
    matches(sel) { return matchesSelectorList(this, sel); }
    closest(sel) {
      for (let n = this; n; n = n.parentElement) {
        if (matchesSelectorList(n, sel)) return n;
      }
      return null;
    }
    contains(other) {
      for (let n = other; n; n = n.parentNode) {
        if (n === this) return true;
      }
      return false;
    }
    querySelector(sel) { return queryAllInRoot(this, sel)[0] || null; }
    querySelectorAll(sel) { return queryAllInRoot(this, sel); }
    getBoundingClientRect() { return { ...this._rect }; }
    getClientRects() { return this._clientRects || [this.getBoundingClientRect()]; }
    scrollIntoView() {}
    focus() { this.focused = true; doc.activeElement = this; }
    blur() { this.blurred = true; }
    click() {
      this.clickedCount++;
      this.dispatchEvent(new MiniEvent('click', { bubbles: true, isTrusted: false }));
    }
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const once = typeof opts === 'object' && Boolean(opts?.once);
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push({ fn, capture, once });
    }
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = this.listeners.get(type);
      if (!list) return;
      this.listeners.set(type, list.filter((l) => !(l.fn === fn && l.capture === capture)));
    }
    dispatchEvent(ev) {
      ev.target = this;
      const chain = [];
      for (let n = this; n; n = n.assignedSlot || n.parentNode || n.host) chain.unshift(n);
      const runListeners = (targetObj, phaseCapture) => {
        const list = [...(targetObj.listeners.get(ev.type) || [])];
        for (const item of list) {
          if (item.capture !== phaseCapture) continue;
          if (item.once) targetObj.removeEventListener(ev.type, item.fn, { capture: item.capture });
          ev.currentTarget = targetObj;
          item.fn(ev);
          if (ev.immediateStopped) return false;
        }
        return !ev.propagationStopped;
      };
      if (!runListeners(win, true)) return !ev.defaultPrevented;
      for (const node of chain) {
        if (!runListeners(node, true)) return !ev.defaultPrevented;
      }
      for (let i = chain.length - 1; i >= 0; i--) {
        if (!ev.bubbles && chain[i] !== this) continue;
        if (!runListeners(chain[i], false)) return !ev.defaultPrevented;
      }
      if (ev.bubbles) runListeners(win, false);
      return !ev.defaultPrevented;
    }
  }

  class MiniSelectElement extends MiniElement {
    constructor() {
      super('SELECT');
      this.options = [];
      this._nativeValue = '';
    }
    get value() { return this._nativeValue; }
    set value(v) { this._nativeValue = String(v); }
  }

  class MiniInputElement extends MiniElement {
    constructor() {
      super('INPUT');
      this._nativeValue = '';
    }
    get value() { return this._nativeValue; }
    set value(v) { this._nativeValue = String(v); }
  }

  class MiniTextAreaElement extends MiniElement {
    constructor() {
      super('TEXTAREA');
      this._nativeValue = '';
    }
    get value() { return this._nativeValue; }
    set value(v) { this._nativeValue = String(v); }
  }

  const storageMap = new Map();
  const winListeners = new Map();
  const doc = new MiniElement('#document');
  doc.isConnected = true;
  doc.URL = url;
  doc.baseURI = url;
  doc.title = title;
  doc.visibilityState = visibilityState;
  doc.activeElement = null;
  doc._hitFn = null;
  doc._shadowHitMap = new WeakMap();
  doc.documentElement = new MiniElement('HTML');
  doc.documentElement.isConnected = true;
  doc.body = new MiniElement('BODY');
  doc.documentElement.appendChild(doc.body);
  doc.createElement = (tag) => {
    const t = tag.toUpperCase();
    if (t === 'SELECT') return new MiniSelectElement();
    if (t === 'INPUT') return new MiniInputElement();
    if (t === 'TEXTAREA') return new MiniTextAreaElement();
    return new MiniElement(t);
  };
  doc.getElementById = (id) => doc.querySelector(`#${id}`);
  doc.querySelector = (sel) => queryAllInRoot(doc.documentElement, sel)[0] || null;
  doc.querySelectorAll = (sel) => queryAllInRoot(doc.documentElement, sel);
  doc.elementFromPoint = (x, y) => (doc._hitFn ? doc._hitFn(x, y) : null);

  const win = {
    innerWidth,
    innerHeight,
    devicePixelRatio: 2,
    scrollX: 0,
    scrollY: 15,
    scrollBy(dx, dy) { win.scrollX += dx; win.scrollY += dy; },
    location: { href: url },
    document: doc,
    listeners: winListeners,
    HTMLInputElement: MiniInputElement,
    HTMLTextAreaElement: MiniTextAreaElement,
    HTMLSelectElement: MiniSelectElement,
    CSS: { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') },
    getComputedStyle(el) { return el?._computedStyle || { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'visible', whiteSpace: 'normal' }; },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push({ fn, capture });
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = winListeners.get(type);
      if (!list) return;
      winListeners.set(type, list.filter((l) => !(l.fn === fn && l.capture === capture)));
    },
    localStorage: {
      get length() { return storageMap.size; },
      key(i) { return [...storageMap.keys()][i] ?? null; },
      getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
      setItem(k, v) { storageMap.set(String(k), String(v)); },
      removeItem(k) { storageMap.delete(String(k)); },
      clear() { storageMap.clear(); },
    },
    Event: MiniEvent,
    URL,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
  };
  win.window = win;

  const context = vm.createContext(win);
  function runScriptRaw(fnStr, ...args) {
    const fn = vm.runInContext(`(${fnStr})`, context);
    return fn(...args);
  }
  function runScript(fnStr, ...args) {
    const res = runScriptRaw(fnStr, ...args);
    return res && typeof res === 'object' ? JSON.parse(JSON.stringify(res)) : res;
  }

  return { win, doc, MiniEvent, context, runScript, runScriptRaw, storageMap };
}

test('TabRegistry chat lifecycle, PID adoption, tab eviction, and isolation', () => {
  const reg = createTabRegistry({ maxTabsPerSession: 3 });

  const chat1 = reg.ensureChat('chat-1', { ownerPid: 1001, label: 'Alpha' });
  assert.equal(chat1.chatId, 'chat-1');
  assert.equal(chat1.ownerPid, 1001);

  const r1 = reg.registerTab({ contextId: 'ctx-1', ownerChatId: 'chat-1', url: 'https://a.com', active: true });
  const r2 = reg.registerTab({ contextId: 'ctx-2', ownerChatId: 'chat-1', url: 'https://b.com' });
  const r3 = reg.registerTab({ contextId: 'ctx-3', ownerChatId: 'chat-1', url: 'https://c.com' });
  assert.deepEqual([r1.tab.tabId, r2.tab.tabId, r3.tab.tabId], [1, 2, 3]);
  assert.equal(r3.evicted.length, 0);

  // Adding a 4th tab must evict oldest NON-active tab (ctx-2, since ctx-1 is activeTabId).
  const r4 = reg.registerTab({ contextId: 'ctx-4', ownerChatId: 'chat-1', url: 'https://d.com' });
  assert.equal(r4.evicted.length, 1);
  assert.equal(r4.evicted[0].contextId, 'ctx-2');
  assert.equal(reg.getByContextId('ctx-2'), null);
  assert.equal(reg.getActiveTabForChat('chat-1').contextId, 'ctx-1');

  // Strict chat isolation for explicit tabId.
  reg.ensureChat('chat-2', { ownerPid: 2002 });
  reg.registerTab({ contextId: 'ctx-other', ownerChatId: 'chat-2', url: 'https://other.com' });
  assert.equal(reg.getActiveTabForChat('chat-1', reg.getByContextId('ctx-other').tabId), null);

  // PID adoption migrates tabs and activeTabId when MCP client reconnects.
  const adopted = reg.adoptChatByPid(1001, 'chat-1-reconnected');
  assert.equal(adopted.adopted, true);
  assert.equal(reg.getChat('chat-1'), null);
  assert.equal(adopted.chat.tabIds.size, 3);
  assert.equal(reg.getActiveTabForChat('chat-1-reconnected').contextId, 'ctx-1');

  // releaseChat returns owned tabs and deletes chat.
  const released = reg.releaseChat('chat-1-reconnected');
  assert.equal(released.length, 3);
  assert.equal(reg.getChat('chat-1-reconnected'), null);
  assert.equal(reg.getByContextId('ctx-1'), null);
});

test('TabRegistry OAuth popup adoption, getNewTabForChat, and about:blank fallback', () => {
  const reg = createTabRegistry();
  reg.ensureChat('c1');
  const { tab: blank } = reg.registerTab({ contextId: 'ctx-blank', ownerChatId: 'c1', url: 'about:blank' });
  assert.equal(reg.getActiveTabForChat('c1').tabId, blank.tabId);

  const { tab: app } = reg.registerTab({ contextId: 'ctx-app', ownerChatId: 'c1', url: 'https://app.example.com' });
  // activeTabId was blank, so getActiveTabForChat prefers non-about: owned tab.
  assert.equal(reg.getActiveTabForChat('c1').tabId, app.tabId);

  // Subframe contextCreated (parent set) is ignored.
  const sub = reg.onContextCreated({ context: 'sub-1', parent: 'ctx-app', url: 'https://accounts.google.com/o' });
  assert.equal(sub.adopted, false);
  assert.equal(reg.getByContextId('sub-1'), null);

  // User-opened tab (no originalOpener) is never stolen.
  const userCreated = reg.onContextCreated({ context: 'ctx-user', url: 'https://accounts.google.com/signin' });
  assert.equal(userCreated.adopted, false);
  assert.equal(reg.getNewTabForChat('c1').error, 'not-ours');

  // Popup opened from ctx-app starting as about:blank, then navigating to OAuth.
  const popupCreated = reg.onContextCreated({ context: 'ctx-oauth', originalOpener: 'ctx-app', url: 'about:blank' });
  assert.equal(popupCreated.adopted, false);
  const nav = reg.onContextNavigated('ctx-oauth', 'https://accounts.google.com/o/oauth2/v2/auth', 'Sign in');
  assert.equal(nav.adopted, true);
  assert.equal(nav.tab.ownerChatId, 'c1');
  assert.equal(reg.getActiveTabForChat('c1').contextId, 'ctx-oauth');

  // Non-OAuth popup opened from ctx-app is claimed via getNewTabForChat.
  reg.onContextCreated({ context: 'ctx-popup', originalOpener: 'ctx-app', url: 'https://app.example.com/report' });
  const claimed = reg.getNewTabForChat('c1');
  assert.equal(claimed.tab.contextId, 'ctx-popup');
  assert.equal(claimed.tab.ownerChatId, 'c1');
});

test('TabRegistry reconcileTree, dialogs, buffers, and file dialog waiters', async () => {
  const reg = createTabRegistry({ maxConsoleLogs: 3, maxNetworkEntries: 2 });
  reg.ensureChat('c1');
  const { tab: t1 } = reg.registerTab({ contextId: 'old-1', ownerChatId: 'c1', url: 'https://a.test', clientWindow: 'win-1' });
  reg.registerTab({ contextId: 'old-dead', ownerChatId: 'c1', url: 'https://gone.test', clientWindow: 'win-1' });

  reg.setOpenPrompt('old-1', { type: 'confirm', message: 'Proceed?' });
  reg.pushConsoleLog('old-1', { text: 'l1' });
  reg.pushConsoleLog('old-1', { text: 'l2' });
  reg.pushConsoleLog('old-1', { text: 'l3' });
  reg.pushConsoleLog('old-1', { text: 'l4' });
  assert.deepEqual(reg.getConsoleLogs('old-1').map((e) => e.text), ['l2', 'l3', 'l4']);
  assert.deepEqual(reg.getConsoleLogs(t1.tabId, 2).map((e) => e.text), ['l3', 'l4']);

  reg.pushNetworkEntry('old-1', { id: 1 });
  reg.pushNetworkEntry('old-1', { id: 2 });
  reg.pushNetworkEntry('old-1', { id: 3 });
  assert.deepEqual(reg.getNetworkEntries('old-1').map((e) => e.id), [2, 3]);

  // Reconcile after Zen regenerated context UUIDs.
  const summary = reg.reconcileTree([
    { context: 'new-1', url: 'https://a.test', userContext: 'default', clientWindow: 'win-1', parent: null },
  ]);
  assert.deepEqual(summary, { matched: 0, rebound: 1, removed: 1 });
  assert.equal(reg.getByTabId(t1.tabId).contextId, 'new-1');
  assert.equal(reg.getByContextId('old-1'), null);
  assert.equal(reg.getOpenPrompt('new-1').message, 'Proceed?');
  assert.equal(reg.getConsoleLogs('new-1').length, 3);

  // Armed dialog consumption & expiry.
  reg.armDialog('new-1', { action: 'accept', text: 'ok', timeoutMs: 5000 });
  assert.deepEqual(reg.consumeArmedDialog('new-1').action, 'accept');
  assert.equal(reg.consumeArmedDialog('new-1'), null);

  // File dialog waiter resolved by onFileDialogOpened.
  const fdPromise = reg.armFileDialog('new-1', 1000);
  const handled = reg.onFileDialogOpened({ context: 'new-1', element: { sharedId: 's-9' }, multiple: true });
  assert.equal(handled, true);
  assert.deepEqual(await fdPromise, { element: { sharedId: 's-9' }, multiple: true });

  // File dialog waiter resolved as closed when context is destroyed.
  const closedPromise = reg.armFileDialog('new-1', 1000);
  reg.onContextDestroyed('new-1');
  assert.deepEqual(await closedPromise, { closed: true, element: null, multiple: false });

  // Timeout rejection.
  reg.registerTab({ contextId: 'ctx-timeout', ownerChatId: 'c1', url: 'https://t.test' });
  await assert.rejects(
    () => reg.armFileDialog('ctx-timeout', 15),
    (err) => err instanceof BiDiSessionError && err.code === 'timeout',
  );
});

test('PAGE_SCRIPTS contains all required self-contained parseable functions', () => {
  const expectedKeys = [
    'resolveTargetAndRect',
    'findElementForInput',
    'armPointerGuard',
    'readPointerGuard',
    'armKeyGuard',
    'readKeyGuard',
    'armFileChangeGuard',
    'readFileChangeGuard',
    'readPageContent',
    'extractListStep',
    'fillElementValue',
    'selectOption',
    'setDate',
    'setCombobox',
    'dismissOverlays',
    'detectCaptcha',
    'mountAskUserOverlay',
    'pollAskUserOverlay',
    'unmountAskUserOverlay',
    'inspectFileInputs',
    'getViewportMetrics',
    'storageOp',
  ];
  assert.deepEqual(Object.keys(PAGE_SCRIPTS).sort(), [...expectedKeys].sort());

  for (const key of expectedKeys) {
    const src = PAGE_SCRIPTS[key];
    assert.equal(typeof src, 'string', `${key} must be string`);
    const fn1 = new Function(src);
    assert.equal(typeof fn1, 'function', `${key} must parse with new Function(src)`);
    const fn2 = new Function(`return (${src});`)();
    assert.equal(typeof fn2, 'function', `${key} must parse as BiDi functionDeclaration`);
  }
});

test('PAGE_SCRIPTS resolveTargetAndRect handles shadow DOM, modal-first, occlusion, and pointer guard', () => {
  const { doc, MiniEvent, runScript, runScriptRaw } = createMiniDom();

  const bgBtn = doc.createElement('button');
  bgBtn.id = 'bg-save';
  bgBtn.textContent = 'Save';
  bgBtn._rect = { left: 10, top: 10, right: 110, bottom: 50, width: 100, height: 40, x: 10, y: 10 };
  doc.body.appendChild(bgBtn);

  // Shadow DOM host inside a modal dialog.
  const modal = doc.createElement('dialog');
  modal._isModal = true;
  modal._rect = { left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300, x: 100, y: 100 };
  const shadowHost = doc.createElement('x-panel');
  const shadow = shadowHost.attachShadow({ mode: 'open' });
  const modalBtn = doc.createElement('button');
  modalBtn.id = 'modal-save';
  modalBtn.textContent = 'Save';
  modalBtn._rect = { left: 200, top: 200, right: 300, bottom: 240, width: 100, height: 40, x: 200, y: 200 };
  shadow.appendChild(modalBtn);
  modal.appendChild(shadowHost);
  doc.body.appendChild(modal);

  doc._hitFn = (x, y) => {
    if (x >= 200 && x <= 300 && y >= 200 && y <= 240) return shadowHost;
    if (x >= 10 && x <= 110 && y >= 10 && y <= 50) return bgBtn;
    return doc.body;
  };
  doc._shadowHitMap.set(shadow, (x, y) => (x >= 200 && x <= 300 && y >= 200 && y <= 240 ? modalBtn : null));

  const resolved = runScript(PAGE_SCRIPTS.resolveTargetAndRect, 'text=Save');
  assert.equal(resolved.found, true);
  assert.equal(resolved.id, 'modal-save');
  assert.equal(resolved.covered, false);
  assert.deepEqual(resolved.center, { x: 250, y: 220 });

  // tag:text() matching inside shadow root.
  const byTagText = runScript(PAGE_SCRIPTS.resolveTargetAndRect, 'button:text(Save)');
  assert.equal(byTagText.found, true);
  assert.equal(byTagText.id, 'modal-save');

  // Element lookup returns the shadow DOM element itself.
  assert.equal(runScriptRaw(PAGE_SCRIPTS.findElementForInput, '#modal-save'), modalBtn);

  // Pointer guard verifies trusted click delivery.
  const armed = runScript(PAGE_SCRIPTS.armPointerGuard, 250, 220, ['pointerdown', 'click']);
  assert.equal(armed.armed, true);
  modalBtn.dispatchEvent(new MiniEvent('pointerdown', { bubbles: true, isTrusted: true, clientX: 250, clientY: 220 }));
  modalBtn.dispatchEvent(new MiniEvent('click', { bubbles: true, isTrusted: true, clientX: 250, clientY: 220 }));
  const proof = runScript(PAGE_SCRIPTS.readPointerGuard);
  assert.equal(proof.landed, true);
  assert.equal(proof.sendt, 2);

  // Covered target detection when an overlay blocks the point.
  const overlay = doc.createElement('div');
  overlay.id = 'blocker';
  overlay.textContent = 'Cookie Wall';
  doc.body.appendChild(overlay);
  doc._hitFn = () => overlay;
  const blockedRes = runScript(PAGE_SCRIPTS.resolveTargetAndRect, '#bg-save');
  assert.equal(blockedRes.found, true);
  assert.equal(blockedRes.covered, true);
  assert.equal(blockedRes.covered_by.id, 'blocker');

  // Hidden 0x0 element.
  bgBtn._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
  const hiddenRes = runScript(PAGE_SCRIPTS.resolveTargetAndRect, '#bg-save');
  assert.equal(hiddenRes.found, false);
  assert.equal(hiddenRes.hidden, true);
});

test('PAGE_SCRIPTS forms, guards, overlays, captcha, ask-user, and storage', () => {
  const { win, doc, MiniEvent, runScript } = createMiniDom();

  // Key guard.
  runScript(PAGE_SCRIPTS.armKeyGuard, 'Enter');
  doc.body.dispatchEvent(new MiniEvent('keydown', { bubbles: true, isTrusted: true, key: 'Enter' }));
  assert.deepEqual(runScript(PAGE_SCRIPTS.readKeyGuard), { seen: true, key: 'Enter', count: 1 });

  // Fill element + React _valueTracker check.
  const input = doc.createElement('input');
  input.id = 'email';
  input._valueTracker = {
    val: 'old',
    getValue() { return this.val; },
  };
  doc.body.appendChild(input);
  const fillRes = runScript(PAGE_SCRIPTS.fillElementValue, '#email', 'alice@example.com');
  assert.equal(fillRes.ok, true);
  assert.equal(fillRes.actual, 'alice@example.com');
  assert.equal(fillRes.framework_did_not_hear, true);

  // Native selectOption.
  const sel = doc.createElement('select');
  sel.id = 'country';
  const o1 = doc.createElement('option');
  o1.value = 'dk';
  o1.text = 'Denmark';
  const o2 = doc.createElement('option');
  o2.value = 'us';
  o2.text = 'United States';
  sel.options.push(o1, o2);
  sel.value = 'dk';
  doc.body.appendChild(sel);
  const selRes = runScript(PAGE_SCRIPTS.selectOption, '#country', 'United States');
  assert.equal(selRes.ok, true);
  assert.equal(selRes.wanted, 'us');
  assert.equal(selRes.actual, 'us');

  // Native setDate & masked info.
  const dateInput = doc.createElement('input');
  dateInput.id = 'dob';
  dateInput.type = 'date';
  doc.body.appendChild(dateInput);
  const dateRes = runScript(PAGE_SCRIPTS.setDate, '#dob', '2026-05-15', true);
  assert.equal(dateRes.ok, true);
  assert.equal(dateRes.value, '2026-05-15');

  const maskedDate = doc.createElement('input');
  maskedDate.id = 'masked';
  maskedDate.type = 'text';
  maskedDate.placeholder = 'DD/MM/YYYY';
  doc.body.appendChild(maskedDate);
  const maskedRes = runScript(PAGE_SCRIPTS.setDate, '#masked', '2026-05-15', true);
  assert.equal(maskedRes.formattedDate, '15/05/2026');

  // File change guard captures file names even if page listener clears files.
  const fileEl = doc.createElement('input');
  fileEl.id = 'upload';
  fileEl.type = 'file';
  doc.body.appendChild(fileEl);
  runScript(PAGE_SCRIPTS.armFileChangeGuard, '#upload');
  fileEl.files = [{ name: 'invoice.pdf' }];
  fileEl.addEventListener('change', () => { fileEl.files = []; });
  fileEl.dispatchEvent(new MiniEvent('change', { bubbles: true }));
  const fileGuardRes = runScript(PAGE_SCRIPTS.readFileChangeGuard);
  assert.deepEqual(fileGuardRes.seenInField, ['invoice.pdf']);
  assert.deepEqual(fileGuardRes.currentFiles, []);
  assert.equal(runScript(PAGE_SCRIPTS.inspectFileInputs, '#upload').found, true);

  // dismissOverlays respects VETO even for "Close account".
  const dangerModal = doc.createElement('div');
  dangerModal.setAttribute('role', 'dialog');
  const closeAcct = doc.createElement('button');
  closeAcct.textContent = 'Close account';
  dangerModal.appendChild(closeAcct);
  doc.body.appendChild(dangerModal);

  const safeBanner = doc.createElement('div');
  safeBanner.id = 'cookie-banner';
  const dismissBtn = doc.createElement('button');
  dismissBtn.textContent = 'Got it';
  safeBanner.appendChild(dismissBtn);
  doc.body.appendChild(safeBanner);

  const dismissRes = runScript(PAGE_SCRIPTS.dismissOverlays, 'non_critical');
  assert.equal(dismissRes.dismissed.length, 1);
  assert.equal(closeAcct.clickedCount, 0);
  assert.equal(dismissBtn.clickedCount, 1);

  // detectCaptcha.
  const turnstile = doc.createElement('iframe');
  turnstile.setAttribute('src', 'https://challenges.cloudflare.com/turnstile/v0');
  doc.body.appendChild(turnstile);
  const captchaRes = runScript(PAGE_SCRIPTS.detectCaptcha);
  assert.equal(captchaRes.detected, true);
  assert.ok(captchaRes.types.includes('cloudflare_turnstile'));

  // Ask-user overlay closed shadow DOM + sandbox state.
  const mounted = runScript(PAGE_SCRIPTS.mountAskUserOverlay, {
    askId: 'a-1',
    title: 'Confirm',
    message: 'Enter OTP',
    fields: [{ name: 'otp', label: 'OTP Code', type: 'text' }],
  });
  assert.equal(mounted.mounted, true);
  assert.equal(runScript(PAGE_SCRIPTS.pollAskUserOverlay).status, 'pending');
  const hostEl = win.__bmcpAskState.host;
  assert.equal(hostEl.shadowRoot, null);
  const otpInput = hostEl._closedShadow.querySelector('input');
  otpInput.value = '123456';
  const submitBtn = hostEl._closedShadow.querySelector('button');
  // Untrusted click must be ignored.
  submitBtn.dispatchEvent(new MiniEvent('click', { bubbles: true, isTrusted: false }));
  assert.equal(runScript(PAGE_SCRIPTS.pollAskUserOverlay).status, 'pending');
  // Trusted click submits.
  submitBtn.dispatchEvent(new MiniEvent('click', { bubbles: true, isTrusted: true }));
  assert.deepEqual(runScript(PAGE_SCRIPTS.pollAskUserOverlay), {
    status: 'done',
    values: { otp: '123456' },
    position: null,
  });
  runScript(PAGE_SCRIPTS.unmountAskUserOverlay);

  // Viewport + storageOp + readPageContent.
  assert.equal(runScript(PAGE_SCRIPTS.getViewportMetrics).device_pixel_ratio, 2);
  assert.equal(runScript(PAGE_SCRIPTS.storageOp, 'set', 'k', 'v').ok, true);
  assert.equal(runScript(PAGE_SCRIPTS.storageOp, 'get', 'k').value, 'v');
  assert.equal(runScript(PAGE_SCRIPTS.readPageContent, 'text', null, 100).ok, true);
});

test('PAGE_SCRIPTS extractListStep, setCombobox, and calendar picker navigation', () => {
  const { doc, runScript } = createMiniDom();

  // extractListStep finds nearest scrollable ancestor and deduplicates rows.
  const listBox = doc.createElement('div');
  listBox.id = 'feed';
  listBox._computedStyle = { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto', whiteSpace: 'normal' };
  listBox.clientHeight = 200;
  listBox.scrollHeight = 600;
  listBox.scrollTop = 0;
  for (const label of ['Row A', 'Row B', 'Row A']) {
    const row = doc.createElement('div');
    row.className = 'feed-row';
    row.textContent = label;
    listBox.appendChild(row);
  }
  doc.body.appendChild(listBox);

  const step1 = runScript(PAGE_SCRIPTS.extractListStep, '.feed-row', null, [], 150);
  assert.deepEqual(step1.newRows, ['Row A', 'Row B']);
  assert.equal(step1.totalSeen, 2);
  assert.equal(step1.atBottom, false);
  assert.equal(listBox.scrollTop, 150);

  // setCombobox opens, queries, detects options, and picks matching option.
  const combo = doc.createElement('input');
  combo.id = 'city';
  doc.body.appendChild(combo);
  const lb = doc.createElement('div');
  lb.setAttribute('role', 'listbox');
  const opt1 = doc.createElement('div');
  opt1.setAttribute('role', 'option');
  opt1.textContent = 'Copenhagen';
  const opt2 = doc.createElement('div');
  opt2.setAttribute('role', 'option');
  opt2.textContent = 'Aarhus';
  lb.appendChild(opt1);
  lb.appendChild(opt2);
  doc.body.appendChild(lb);

  assert.equal(runScript(PAGE_SCRIPTS.setCombobox, '#city', 'open').ok, true);
  assert.equal(runScript(PAGE_SCRIPTS.setCombobox, '#city', 'query', 'Cope').value, 'Cope');
  assert.deepEqual(runScript(PAGE_SCRIPTS.setCombobox, '#city', 'hasOptions'), { ready: true, count: 2 });
  const picked = runScript(PAGE_SCRIPTS.setCombobox, '#city', 'pick', 'Copenhagen');
  assert.equal(picked.ok, true);
  assert.equal(picked.selected, 'Copenhagen');
  assert.equal(opt1.clickedCount, 1);

  // setDate calendar picker navigation and day click.
  const pickerInput = doc.createElement('input');
  pickerInput.id = 'cal-input';
  pickerInput.type = 'text';
  doc.body.appendChild(pickerInput);

  const calDialog = doc.createElement('div');
  calDialog.setAttribute('role', 'dialog');
  const heading = doc.createElement('div');
  heading.setAttribute('role', 'heading');
  heading.textContent = 'April 2026';
  const nextBtn = doc.createElement('button');
  nextBtn.setAttribute('aria-label', 'Next month');
  nextBtn.addEventListener('click', () => { heading.textContent = 'May 2026'; });
  const grid = doc.createElement('div');
  grid.setAttribute('role', 'grid');
  const dayCell = doc.createElement('div');
  dayCell.setAttribute('role', 'gridcell');
  dayCell.textContent = '15';
  dayCell.addEventListener('click', () => { pickerInput.value = '2026-05-15'; });
  grid.appendChild(dayCell);
  calDialog.appendChild(heading);
  calDialog.appendChild(nextBtn);
  calDialog.appendChild(grid);
  doc.body.appendChild(calDialog);

  const calRes = runScript(PAGE_SCRIPTS.setDate, '#cal-input', '2026-05-15', false);
  assert.equal(calRes.ok, true);
  assert.equal(calRes.method, 'picker');
  assert.equal(calRes.navAttempts, 1);
  assert.equal(calRes.value, '2026-05-15');
});
