/**
 * Pure, self-contained browser function strings for WebDriver BiDi `script.callFunction`.
 * Each entry in `PAGE_SCRIPTS` must parse and execute with zero external closure dependencies.
 */

function queryDeep(root, sel) {
  try {
    const direct = root.querySelector(sel);
    if (direct) return direct;
  } catch {
    return null;
  }
  for (const node of root.querySelectorAll('*')) {
    if (node.shadowRoot) {
      const found = queryDeep(node.shadowRoot, sel);
      if (found) return found;
    }
  }
  return null;
}

function queryAllDeep(root, sel, out = []) {
  try {
    for (const el of root.querySelectorAll(sel)) out.push(el);
  } catch {
    return out;
  }
  for (const node of root.querySelectorAll('*')) {
    if (node.shadowRoot) queryAllDeep(node.shadowRoot, sel, out);
  }
  return out;
}

function collectAll(root, results = []) {
  for (const el of root.querySelectorAll('*')) {
    results.push(el);
    if (el.shadowRoot) collectAll(el.shadowRoot, results);
  }
  return results;
}

function parseSelector(selector) {
  const tagTextMatch = String(selector).match(/^(\w+):text\((.+)\)$/);
  if (tagTextMatch) return { type: 'text', tag: tagTextMatch[1], text: tagTextMatch[2] };
  if (String(selector).startsWith('text=')) return { type: 'text', tag: null, text: String(selector).slice(5) };
  return { type: 'css', selector: String(selector) };
}

function inde(n, maal) {
  for (let i = 0; n && i < 1000; i++) {
    if (n === maal) return true;
    n = n.assignedSlot || n.parentNode || n.host;
  }
  return false;
}

function dybtPunkt(x, y) {
  let hit = document.elementFromPoint(x, y);
  for (let i = 0; i < 20 && hit && hit.shadowRoot; i++) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

function redigerbarTekst(root) {
  if (!root) return null;
  const FOLD = {};
  const BLOK = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
    'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL',
  ]);
  const lines = [[]];
  let closed = false;
  const last = () => lines[lines.length - 1];
  const empty = (l) => l.every((x) => x === FOLD);
  const style = (el) => {
    try { return getComputedStyle(el); } catch { return { display: 'block', whiteSpace: 'normal' }; }
  };
  const isBlock = (el) => BLOK.has(el.tagName) || /^(block|flex|grid|table|list-item)$/.test(style(el).display);
  const preWrap = (el) => /^(pre|pre-wrap|break-spaces)$/.test(style(el.parentElement || el).whiteSpace);
  const placeholderBr = (br) => {
    let p = br.parentElement;
    while (p && p !== root && !isBlock(p)) p = p.parentElement;
    for (let n = br.nextSibling; n; n = n.nextSibling) {
      if (n.nodeType === 1 && style(n).display !== 'none') return false;
      if (n.nodeType === 3 && n.nodeValue.replace(/[\u200B\uFEFF]/g, '')) return false;
    }
    if (p && p !== root) {
      for (let n = br.previousSibling; n; n = n.previousSibling) {
        if (n.nodeType === 1 && style(n).display !== 'none') return true;
        if (n.nodeType === 3 && n.nodeValue.replace(/[\u200B\uFEFF]/g, '')) return true;
      }
      return false;
    }
    return true;
  };
  const newlineAfterBlock = () => {
    if (closed) { lines.push([]); closed = false; }
  };
  const walk = (node) => {
    for (const b of node.childNodes) {
      if (b.nodeType === 3) {
        newlineAfterBlock();
        const raw = b.nodeValue.replace(/[\u200B\uFEFF]/g, '');
        if (!raw) continue;
        const preserve = preWrap(b);
        const chunks = preserve ? raw.split('\n') : [raw];
        const mapChars = (s) => [...s].map((c) => (!preserve && /\s/.test(c) ? FOLD : c));
        const mapped = chunks.map(mapChars);
        for (const x of mapped[0]) last().push(x);
        for (const l of mapped.slice(1)) lines.push([...l]);
      } else if (b.nodeType === 1) {
        if (style(b).display === 'none') continue;
        if (b.tagName === 'BR') {
          if (placeholderBr(b)) continue;
          newlineAfterBlock();
          lines.push([]);
        } else if (isBlock(b)) {
          if (closed) newlineAfterBlock();
          else if (!empty(last())) lines.push([]);
          else lines[lines.length - 1] = [];
          walk(b);
          closed = true;
        } else {
          walk(b);
        }
      }
    }
  };
  walk(root);
  return lines.map((l) => {
    const u = l.filter((x, k) => x !== FOLD || l[k - 1] !== FOLD);
    while (u[0] === FOLD) u.shift();
    while (u[u.length - 1] === FOLD) u.pop();
    return u.map((x) => (x === FOLD ? ' ' : x)).join('');
  }).join('\n');
}

function describeFileInput(el) {
  const all = [...document.querySelectorAll('input[type="file"]')];
  const idx = all.indexOf(el);
  const where = idx >= 0
    ? 'file input ' + (idx + 1) + ' of ' + all.length + ' on the page'
    : 'a file input outside the main document or inside a shadow root';
  const matchesOne = (sel) => {
    try {
      const m = document.querySelectorAll(sel);
      return m.length === 1 && m[0] === el;
    } catch {
      return false;
    }
  };
  let selector = null;
  if (idx >= 0) {
    const candidates = [];
    if (el.id) candidates.push('#' + CSS.escape(el.id));
    if (el.name) candidates.push('input[type="file"][name="' + CSS.escape(String(el.name)) + '"]');
    const buildPath = (stopAtId) => {
      const parts = [];
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        if (stopAtId && n !== el && n.id) {
          parts.unshift('#' + CSS.escape(n.id));
          break;
        }
        let k = 1;
        for (let b = n.previousElementSibling; b; b = b.previousElementSibling) {
          if (b.tagName === n.tagName) k++;
        }
        parts.unshift(n.tagName.toLowerCase() + ':nth-of-type(' + k + ')');
      }
      return parts.join(' > ');
    };
    candidates.push(buildPath(true), buildPath(false));
    selector = candidates.find(matchesOne) || null;
  }
  return {
    selector,
    description: where + (el.id ? ', id "' + el.id + '"' : '') + (el.name ? ', name "' + el.name + '"' : ''),
  };
}

function parsePlaceholderFormat(placeholder) {
  if (!placeholder) return null;
  const upper = placeholder.toUpperCase();
  let sep = null;
  if (upper.includes('/')) sep = '/';
  else if (upper.includes('-')) sep = '-';
  else if (upper.includes('.')) sep = '.';
  else return null;
  const parts = upper.split(sep);
  if (parts.length !== 3) return null;
  const order = parts.map((p) => (p.includes('Y') ? 'Y' : p.includes('M') ? 'M' : p.includes('D') ? 'D' : null));
  if (order.includes(null) || new Set(order).size !== 3) return null;
  return {
    sep,
    order,
    padded: parts.map((p) => p.length >= 2),
    lengths: parts.map((p) => p.length),
  };
}

function isoToFormat(iso, fmt) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const [, y, mo, d] = m;
  return fmt.order.map((slot, i) => {
    if (slot === 'Y') return fmt.lengths && fmt.lengths[i] === 2 ? y.slice(2) : y;
    if (slot === 'M') return fmt.padded[i] ? mo : String(parseInt(mo, 10));
    return fmt.padded[i] ? d : String(parseInt(d, 10));
  }).join(fmt.sep);
}

function parseMonthYearText(text) {
  if (!text) return null;
  const monthsEn = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const monthsDa = ['januar', 'februar', 'marts', 'april', 'maj', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'december'];
  const monthsAbbr = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const lower = String(text).toLowerCase();
  const ym = /\b(19\d{2}|20\d{2})\b/.exec(lower);
  if (!ym) return null;
  const year = parseInt(ym[1], 10);
  for (let i = 0; i < 12; i++) {
    if (lower.includes(monthsEn[i]) || lower.includes(monthsDa[i]) || new RegExp('\\b' + monthsAbbr[i] + '\\b').test(lower)) {
      return { year, month: i + 1 };
    }
  }
  const numMatch = /\b(0?[1-9]|1[0-2])\b/.exec(lower.replace(ym[1], ''));
  if (numMatch) return { year, month: parseInt(numMatch[1], 10) };
  return null;
}

function resolveTargetHelper() {
  return `
  const CLICKABLE = 'a,button,summary,label,[role="button"],[role="menuitem"],' +
    '[role="menuitemcheckbox"],[role="menuitemradio"],[role="option"],[role="tab"],' +
    '[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[onclick],' +
    '[mat-button],[mat-raised-button],[mat-stroked-button],[mat-flat-button],' +
    '[mat-icon-button],[mat-fab],[mat-mini-fab],[mat-menu-item],[mat-list-item],' +
    'mat-checkbox,mat-slide-toggle,mat-radio-button';
  ${collectAll.toString()}
  ${queryDeep.toString()}
  ${parseSelector.toString()}
  ${inde.toString()}
  ${dybtPunkt.toString()}
  function aabenDialog(all) {
    const iRuden = (r) => r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight;
    const visRekt = (d) => {
      const egen = d.getBoundingClientRect();
      if (egen.width > 0 && egen.height > 0) return egen;
      let l = Infinity, o = Infinity, h = -Infinity, u = -Infinity;
      for (const b of Array.from(d.querySelectorAll ? d.querySelectorAll('*') : []).slice(0, 200)) {
        const bs = getComputedStyle(b);
        if (bs.visibility === 'hidden' || bs.display === 'none') continue;
        const r = b.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) continue;
        l = Math.min(l, r.left); o = Math.min(o, r.top); h = Math.max(h, r.right); u = Math.max(u, r.bottom);
      }
      return h > l ? { left: l, top: o, right: h, bottom: u, width: h - l, height: u - o } : egen;
    };
    const iVinduet = (d) => {
      const cs = getComputedStyle(d);
      if (cs.visibility === 'hidden' || cs.display === 'none') return false;
      return iRuden(visRekt(d));
    };
    const kandidater = all.filter((d) => {
      let modal = false;
      try { modal = d.matches('dialog:modal'); } catch {}
      return (modal || (d.getAttribute && d.getAttribute('aria-modal') === 'true')) && iVinduet(d);
    });
    if (kandidater.length < 2) return kandidater[0] || null;
    const bokse = (d) => {
      const egen = d.getBoundingClientRect();
      if (egen.width > 0 && egen.height > 0) return [egen];
      return Array.from(d.querySelectorAll ? d.querySelectorAll('*') : []).slice(0, 200).filter((b) => {
        const bs = getComputedStyle(b);
        const r = b.getBoundingClientRect();
        return bs.visibility !== 'hidden' && bs.display !== 'none' && r.width > 0 && r.height > 0;
      }).map((b) => b.getBoundingClientRect()).slice(0, 50);
    };
    const over = (a, b) => {
      for (const ra of bokse(a)) for (const rb of bokse(b)) {
        const l = Math.max(ra.left, rb.left, 0), r = Math.min(ra.right, rb.right, window.innerWidth);
        const t = Math.max(ra.top, rb.top, 0), u = Math.min(ra.bottom, rb.bottom, window.innerHeight);
        if (r <= l || u <= t) continue;
        const h = dybtPunkt((l + r) / 2, (t + u) / 2);
        if (inde(h, a) && !inde(h, b)) return true;
        if (inde(h, b) && !inde(h, a)) return false;
      }
      return null;
    };
    const oeverst = kandidater.filter((d) => kandidater.every((o) => o === d || over(d, o) !== false));
    const list = oeverst.length ? oeverst : kandidater;
    return list[list.length - 1];
  }
  function findTekst(tekst, wantTag) {
    const all = collectAll(document, []);
    const tag = wantTag ? String(wantTag).toUpperCase() : null;
    const tagOk = (el) => !tag || el.tagName === tag;
    const toClickable = (el) => {
      if (el.matches && el.matches(CLICKABLE)) return el;
      const anc = el.closest && el.closest(CLICKABLE);
      if (anc && (anc.textContent || '').trim().length <= tekst.length + 40) return anc;
      const desc = el.querySelector && el.querySelector(CLICKABLE);
      if (desc && (desc.textContent || '').includes(tekst)) return desc;
      return el;
    };
    const synlig = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const pick = (kandidater, test, kunSynlige) => {
      const matches = kandidater.filter((el) => tagOk(el) && test((el.textContent || '').trim()));
      if (!matches.length) return null;
      const inner = matches.filter((el) => !matches.some((o) => o !== el && el.contains && el.contains(o)));
      const pool = inner.length ? inner : matches;
      for (const el of pool) {
        const c = toClickable(el);
        if (c && c.matches && c.matches(CLICKABLE) && (!kunSynlige || synlig(c))) return c;
      }
      return kunSynlige ? null : toClickable(pool[0]);
    };
    const eksakt = (t) => t === tekst;
    const delvis = (t) => Boolean(t && t.includes(tekst));
    const dlg = aabenDialog(all);
    const iDlg = dlg ? all.filter((el) => inde(el, dlg)) : null;
    const kaede = (s) => dlg
      ? pick(iDlg, eksakt, s) || pick(all, eksakt, s) || pick(iDlg, delvis, s) || pick(all, delvis, s)
      : pick(all, eksakt, s) || pick(all, delvis, s);
    return kaede(true) || kaede(false);
  }
  `;
}

export const PAGE_SCRIPTS = Object.freeze({
  resolveTargetAndRect: `function resolveTargetAndRect(selector, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const stashTarget = options.stashTarget !== false;
    const noScroll = Boolean(options.noScroll);
    ${resolveTargetHelper()}

    const INTERAKTIV = 'a[href],button,input,select,textarea,details,embed,iframe,audio[controls],video[controls],img[usemap],label';
    const HANDLING = CLICKABLE + ',input[type="button"],input[type="submit"],input[type="reset"],input[type="image"]';
    const FELTROLLE = '[role="checkbox"],[role="switch"],[role="radio"]';
    const iLabelHandling = (n) => !!n.matches && n.matches(INTERAKTIV + ',' + HANDLING);
    const feltSkjult = (felt) => {
      if (!felt || !felt.getBoundingClientRect) return false;
      const r = felt.getBoundingClientRect();
      return r.width * r.height <= 1;
    };
    const boksRolle = (n) => !!n.matches && n.matches(FELTROLLE) && !n.matches(INTERAKTIV);
    const naboTil = (n, felt) => {
      const p = n.parentNode;
      if (!p || p !== felt.parentNode || !p.children) return false;
      const born = Array.from(p.children);
      if (Math.abs(born.indexOf(n) - born.indexOf(felt)) !== 1) return false;
      let lab = null;
      for (let l = n.assignedSlot || n.parentNode || n.host, i = 0; l && i < 1000; l = l.assignedSlot || l.parentNode || l.host, i++) {
        if (l.tagName === 'LABEL') { lab = l.control === felt ? l : null; break; }
      }
      if (!lab) return false;
      const alle = collectAll(document, []);
      return alle.filter((k) => k !== lab && inde(k, lab) && !!k.matches && k.matches(FELTROLLE) && !k.matches(INTERAKTIV)).length === 1;
    };
    const egenBoks = (n, felt) => !!felt && (inde(n, felt) ||
      (inde(felt, n) && (!n.matches || !n.matches(HANDLING) || boksRolle(n))) ||
      (boksRolle(n) && feltSkjult(felt) && naboTil(n, felt)));
    const lukket = (k) => (k && k.tagName === 'INPUT' && String(k.getAttribute('type') || '').toLowerCase() === 'hidden' ? null : k);

    function daekketVed(el, hit) {
      if (inde(hit, el)) {
        const erLabel = el.tagName === 'LABEL';
        let indre = null;
        const klikbartMaal = !!el.matches && (el.matches(CLICKABLE) || (!!el.getAttribute && el.getAttribute('tabindex') !== null));
        const etLink = (n) => {
          const rolle = String((n.getAttribute && n.getAttribute('role')) || '');
          if (n.getAttribute('onclick') !== null || (rolle && rolle !== 'link')) return false;
          if (n.tagName !== 'A') return false;
          const href = n.getAttribute('href');
          if (href === null) return false;
          const a = href.replace(/[\\t\\n\\r]/g, '').replace(/^[\\u0000- ]+|[\\u0000- ]+$/g, '');
          if (a === '' || /^javascript:/i.test(a)) return false;
          let u = null;
          try { u = new URL(a, a[0] === '#' ? document.URL : document.baseURI); } catch {}
          if (!u || u.protocol === 'javascript:') return false;
          const udenFrag = (s) => String(s).replace(/#.*$/, '');
          if (!u.href.includes('#') || udenFrag(u.href) !== udenFrag(document.URL)) return true;
          const frag = u.hash.slice(1);
          if (frag === '') return false;
          if (/^!?\\/./.test(frag)) return true;
          const find = (f) => (document.getElementById && document.getElementById(f)) ||
            Array.from(document.querySelectorAll('a[name]')).find((x) => x.getAttribute('name') === f) || null;
          let spring = find(frag), afkodet = frag;
          if (!spring) {
            const b = new TextEncoder().encode(frag), ud = [];
            for (let i = 0; i < b.length; i++) {
              const hex = i + 2 < b.length ? String.fromCharCode(b[i + 1], b[i + 2]) : '';
              if (b[i] === 37 && /^[0-9a-f]{2}$/i.test(hex)) { ud.push(parseInt(hex, 16)); i += 2; } else ud.push(b[i]);
            }
            afkodet = new TextDecoder('utf-8', { ignoreBOM: true }).decode(new Uint8Array(ud));
            spring = find(afkodet);
          }
          if (!spring) return afkodet.toLowerCase() === 'top';
          return !inde(n, spring);
        };
        if (erLabel) {
          for (let n = hit; n && n !== el; n = n.assignedSlot || n.parentNode || n.host) {
            if (iLabelHandling(n) && !egenBoks(n, el.control)) { indre = lukket(n); break; }
          }
        } else {
          let fundet = null, link = null;
          const iEgenSkygge = (k) => {
            for (let x = k, i = 0; x && i < 1000; x = x.parentNode || x.host, i++) if (x.host === el) return true;
            return false;
          };
          const daekker = (k) => {
            const a = k.getBoundingClientRect(), b = el.getBoundingClientRect();
            const bred = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const hoej = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            return b.width * b.height > 0 && bred > 0 && hoej > 0 && bred * hoej >= 0.9 * b.width * b.height;
          };
          const interaktive = [];
          for (let n = hit; n && n !== el; n = n.assignedSlot || n.parentNode || n.host) {
            const handling = !!n.matches && n.matches(HANDLING) && !!lukket(n);
            const egenStor = handling && iEgenSkygge(n) && daekker(n);
            const fremmed = n.tagName === 'LABEL' ? interaktive.find((k) => !egenBoks(k, n.control)) : null;
            if (egenStor && fremmed) { fundet = fremmed; break; }
            if (iLabelHandling(n) && lukket(n)) interaktive.push(n);
            if (!handling || egenStor) continue;
            let egetFelt = false;
            for (let o = n.assignedSlot || n.parentNode || n.host, i = 0; o && o !== el && i < 1000; o = o.assignedSlot || o.parentNode || o.host, i++) {
              if (o.tagName === 'LABEL' && o.control && inde(n, o.control) && o.matches && o.matches(HANDLING) && iEgenSkygge(o) && daekker(o)) {
                egetFelt = true; break;
              }
            }
            if (egetFelt) continue;
            if (etLink(n)) { link = link || n; continue; }
            fundet = n; break;
          }
          indre = fundet || (klikbartMaal ? link : null);
        }
        if (indre && indre !== el && inde(indre, el)) {
          const iSkygge = !!indre.getRootNode && indre.getRootNode() !== document;
          return {
            tag: indre.tagName,
            id: indre.id || null,
            text: (indre.textContent || '').trim().slice(0, 60),
            inside: true,
            ...(erLabel ? { label: true } : {}),
            ...(iSkygge ? { skygge: true } : {}),
          };
        }
        return null;
      }

      const SEMANTISK = 'label,button,a,summary,[role="button"],[role="link"],[role="menuitem"],[role="menuitemcheckbox"],' +
        '[role="menuitemradio"],[role="option"],[role="tab"],[role="checkbox"],[role="radio"],[role="switch"]';
      let ramme = null;
      for (let n = el, i = 0; n && i < 1000; n = n.assignedSlot || n.parentNode || n.host, i++) {
        if (n.matches && n.matches(SEMANTISK + ',[onclick]')) { ramme = n; break; }
      }
      const semantisk = !!ramme && !!ramme.matches && ramme.matches(SEMANTISK);
      const elKontrol = !!el.matches && el.matches(CLICKABLE + ',input,select,textarea') && el.tagName !== 'LABEL';
      const iEgenLabel = Array.from(el.labels || []).some((l) => inde(hit, l)) || (!!ramme && ramme.tagName === 'LABEL');
      let hitKontrol = null;
      const labelFelt = (!!ramme && ramme.tagName === 'LABEL' && ramme.control) ||
        (Array.from(el.labels || []).some((l) => inde(hit, l)) ? el : null) || el.control || null;
      for (let n = hit, i = 0; n && i < 1000; n = n.assignedSlot || n.parentNode || n.host, i++) {
        if (iEgenLabel ? (iLabelHandling(n) && !egenBoks(n, labelFelt)) : (!!n.matches && n.matches(CLICKABLE + ',input,select,textarea'))) {
          hitKontrol = lukket(n); break;
        }
      }
      const omFeltet = !!hitKontrol && iEgenLabel && !!labelFelt && inde(labelFelt, hitKontrol) && hitKontrol.tagName !== 'LABEL';
      const egenKontrol = !omFeltet && (!hitKontrol || hitKontrol === ramme || inde(el, hitKontrol) || hitKontrol === el.control ||
        egenBoks(hitKontrol, el.control) || Array.from(el.labels || []).includes(hitKontrol));
      const andenKontrol = !egenKontrol;
      if (ramme && (!elKontrol || ramme.tagName === 'LABEL') && inde(hit, ramme) && !andenKontrol && (semantisk || inde(el, hit))) return null;
      for (const l of Array.from(el.labels || [])) if (inde(hit, l) && !andenKontrol) return null;
      if (el.control && inde(hit, el.control)) return null;
      return { tag: hit.tagName, id: hit.id || null, text: (hit.textContent || '').trim().slice(0, 60) };
    }

    function daekketAf(el, x, y) {
      const hit = dybtPunkt(x, y);
      if (!hit) return { tag: null, id: null, text: '', outside: true };
      return daekketVed(el, hit);
    }

    const parsed = parseSelector(selector);
    const el = parsed.type === 'text' ? findTekst(parsed.text, parsed.tag) : queryDeep(document, parsed.selector);
    if (!el) return { found: false };

    if (stashTarget) {
      window.__bmcpMaal = el;
      window.__bmcpMaalTjek = (px, py, node) => (node ? daekketVed(el, node) : daekketAf(el, px, py));
    }

    const rBefore = el.getBoundingClientRect();
    if (!noScroll && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    }
    const r = el.getBoundingClientRect();
    const scrolled = r.top !== rBefore.top || r.left !== rBefore.left;
    const text = (el.textContent || '').trim().slice(0, 80);
    const rect = { x: r.left, y: r.top, width: r.width, height: r.height };

    if (r.width <= 0 || r.height <= 0) {
      return { found: false, hidden: true, tag: el.tagName, id: el.id || null, text, rect };
    }

    const boxes = el.getClientRects ? Array.from(el.getClientRects()).filter((b) => b.width > 0 && b.height > 0) : [];
    const box = boxes.length > 1
      ? (boxes.find((b) => inde(dybtPunkt(b.left + b.width / 2, b.top + b.height / 2), el)) || boxes[0])
      : r;
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const inViewport = cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight;
    const coveredInfo = daekketAf(el, cx, cy);

    return {
      found: true,
      tag: el.tagName,
      id: el.id || null,
      text,
      center: { x: cx, y: cy },
      rect,
      scrolled,
      inViewport,
      covered: Boolean(coveredInfo),
      covered_by: coveredInfo || null,
    };
  }`,

  findElementForInput: `function findElementForInput(selector) {
    ${resolveTargetHelper()}
    const parsed = parseSelector(selector);
    return parsed.type === 'text' ? findTekst(parsed.text, parsed.tag) : queryDeep(document, parsed.selector);
  }`,

  armPointerGuard: `function armPointerGuard(x, y, types, allowInner) {
    const tjek = window.__bmcpMaalTjek;
    const maal = window.__bmcpMaal;
    const typer = Array.isArray(types) && types.length ? types : ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    const inderOk = Boolean(allowInner);
    try { delete window.__bmcpMaalTjek; } catch {}
    const prev = window.__bmcpVagt;
    if (prev && prev.ryd) prev.ryd();
    window.__bmcpVagt = null;
    if (typeof tjek !== 'function' || !maal) return { armed: false, reason: 'no-target' };
    if (!maal.isConnected) return { armed: false, reason: 'gone' };
    const nu = tjek(x, y);
    if (nu && !(inderOk && nu.inside)) return { armed: false, covered: nu };

    ${inde.toString()}
    const felt = maal.tagName === 'LABEL' && maal.control ? maal.control : null;
    const v = {
      x,
      y,
      typer,
      maal,
      blokeret: null,
      delvis: false,
      sendt: 0,
      naaet: {},
      vaek: false,
      paa: [],
      labelKlik: null,
      felt,
      kunAktivering: Boolean(felt) && typer.includes('click'),
      feltKlik: null,
      tekstLabel: null,
      tekstLabelKlik: null,
      urent: false,
      synligVedArm: document.visibilityState === 'visible',
      maalFelt: Boolean(maal.matches) && (maal.matches('input,select,textarea,button') || String(maal.tagName || '').includes('-')),
    };
    for (let n = maal, i = 0; n && i < 1000; n = n.assignedSlot || n.parentNode || n.host, i++) {
      if (n.tagName === 'LABEL') {
        if (n !== maal && n.control && !inde(n.control, maal)) v.tekstLabel = n;
        break;
      }
    }
    v.fn = (ev) => {
      if (!ev.isTrusted) return;
      const vej = ev.composedPath ? ev.composedPath() : [];
      const vedPunkt = Math.abs(ev.clientX - x) <= 1 && Math.abs(ev.clientY - y) <= 1;
      const aktivering = ev.type === 'click' && vej.includes(maal) && ev.clientX === 0 && ev.clientY === 0 && Boolean(v.labelKlik) && !v.labelKlik.defaultPrevented;
      if (aktivering) v.labelKlik = null;
      const feltAktivering = v.kunAktivering && ev.type === 'click' && ev !== v.feltKlik && vej.includes(v.felt) && Boolean(v.feltKlik);
      if (feltAktivering) v.feltKlik = null;
      if (ev.type === 'click' && v.tekstLabel && v.tekstLabelKlik && ev !== v.tekstLabelKlik && !v.tekstLabelKlik.defaultPrevented && vej.includes(v.tekstLabel.control)) {
        v.tekstLabelKlik = null;
        return;
      }
      if (!vedPunkt && !aktivering && !feltAktivering) return;
      if (v.blokeret) {
        if (vedPunkt) { ev.preventDefault(); ev.stopImmediatePropagation(); }
        return;
      }
      if (!maal.isConnected) { v.vaek = true; return; }
      if (feltAktivering) {
        const k = vej[0] || ev.target;
        const naaetFelt = (e2) => { if (e2 === ev) v.naaet.click = (v.naaet.click || 0) + 1; };
        try { k.addEventListener('click', naaetFelt, { once: true, capture: true }); v.paa.push([k, 'click', naaetFelt]); } catch {}
        return;
      }
      const knude = vej[0] || ev.target;
      if ((ev.type === 'pointerenter' || ev.type === 'mouseenter') && knude !== maal && inde(maal, knude)) return;
      let d = tjek(x, y, knude);
      if (d && inderOk && d.inside) d = null;
      if (d && v.sendt > 0 && (ev.type === 'pointerup' || ev.type === 'mouseup')) { v.urent = true; return; }
      if (d) { v.blokeret = d; v.delvis = v.sendt > 0; ev.preventDefault(); ev.stopImmediatePropagation(); return; }
      v.sendt++;
      if (v.kunAktivering && ev.type === 'click' && !inde(knude, v.felt)) {
        v.feltKlik = ev;
        setTimeout(() => { if (v.feltKlik === ev) v.feltKlik = null; }, 0);
        return;
      }
      if (ev.type === 'click' && v.tekstLabel && inde(knude, v.tekstLabel)) {
        v.tekstLabelKlik = ev;
        setTimeout(() => { if (v.tekstLabelKlik === ev) v.tekstLabelKlik = null; }, 0);
      }
      if (ev.type === 'click' && !inde(knude, maal) && maal.labels && Array.from(maal.labels).some((l) => inde(knude, l))) {
        v.labelKlik = ev;
        setTimeout(() => { if (v.labelKlik === ev) v.labelKlik = null; }, 0);
      }
      const semanticSelector = 'button,a,summary,[role="button"],[role="link"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="option"],[role="tab"],[role="checkbox"],[role="radio"],[role="switch"]';
      if (!(inde(knude, maal) || (!v.maalFelt && inde(maal, knude) && knude.tagName !== 'LABEL' && Boolean(knude.matches) && knude.matches(semanticSelector)))) {
        return;
      }
      const type = ev.type;
      const naaet = (e2) => { if (e2 === ev) v.naaet[type] = (v.naaet[type] || 0) + 1; };
      try { knude.addEventListener(type, naaet, { once: true, capture: true }); v.paa.push([knude, type, naaet]); } catch {}
    };
    v.ryd = () => {
      for (const t of typer) window.removeEventListener(t, v.fn, true);
      for (const [k, t, f] of v.paa) { try { k.removeEventListener(t, f, true); } catch {} }
      v.paa = [];
      clearTimeout(v.udloeb);
    };
    for (const t of typer) window.addEventListener(t, v.fn, true);
    v.udloeb = setTimeout(() => v.ryd(), 10000);
    window.__bmcpVagt = v;
    return { armed: true };
  }`,

  readPointerGuard: `function readPointerGuard() {
    const v = window.__bmcpVagt;
    const maal = window.__bmcpMaal;
    window.__bmcpVagt = null;
    try { delete window.__bmcpMaal; } catch {}
    if (!v || !v.ryd) {
      return { landed: null, sendt: 0, blokeret: null, delvis: false, fremmedRamme: null, replaced: true };
    }
    v.ryd();
    let fremmedRamme = null;
    if (typeof v.x === 'number' && typeof v.y === 'number') {
      let p = document.elementFromPoint(v.x, v.y);
      for (let i = 0; i < 20 && p && p.shadowRoot; i++) {
        const n = p.shadowRoot.elementFromPoint(v.x, v.y);
        if (!n || n === p) break;
        p = n;
      }
      let iMaalet = false;
      for (let n = p; n; n = n.assignedSlot || n.parentNode || n.host) {
        if (n === maal) { iMaalet = true; break; }
      }
      if (p && /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(p.tagName || '') && !iMaalet) {
        fremmedRamme = { tag: p.tagName, id: p.id || null, text: '' };
      }
    }
    const trykNaaet = ((v.naaet.pointerdown || 0) + (v.naaet.mousedown || 0)) > 0;
    const skjultHele = !v.synligVedArm && document.visibilityState !== 'visible';
    let landed = null;
    if (v.blokeret) {
      landed = false;
    } else if (v.kunAktivering && (v.typer.includes('click') || v.typer.includes('dblclick'))) {
      if (!v.urent && (v.naaet.click || 0) > 0) landed = true;
    } else if (!v.urent && v.typer.some((t) => (v.naaet[t] || 0) > 0)) {
      landed = true;
    } else if (fremmedRamme) {
      landed = null;
    } else if (skjultHele && !v.sendt && !v.vaek) {
      landed = false;
    }
    return {
      landed,
      sendt: v.sendt,
      blokeret: v.blokeret,
      delvis: Boolean(v.delvis),
      fremmedRamme,
      naaet: v.naaet,
      vaek: Boolean(v.vaek),
      trykNaaet,
    };
  }`,

  armKeyGuard: `function armKeyGuard(expectedKey) {
    const p = (window.__bmcpTast = window.__bmcpTast || {});
    if (p.fn) window.removeEventListener('keydown', p.fn, true);
    p.expectedKey = expectedKey ?? null;
    p.count = 0;
    p.matched = false;
    p.lastKey = null;
    p.fn = (e) => {
      p.count++;
      p.lastKey = e.key;
      if (p.expectedKey == null || e.key === p.expectedKey) p.matched = true;
    };
    window.addEventListener('keydown', p.fn, true);
    return { armed: true };
  }`,

  readKeyGuard: `function readKeyGuard() {
    const p = window.__bmcpTast;
    if (!p || !p.fn) return { seen: false, key: null, count: 0, replaced: true };
    window.removeEventListener('keydown', p.fn, true);
    const seen = p.expectedKey != null ? Boolean(p.matched) : p.count > 0;
    const key = p.expectedKey != null ? (p.matched ? p.expectedKey : p.lastKey) : p.lastKey;
    const count = p.count;
    p.fn = null;
    window.__bmcpTast = null;
    return { seen, key, count };
  }`,

  armFileChangeGuard: `function armFileChangeGuard(selector) {
    ${queryDeep.toString()}
    const prev = window.__bmcpFilSkift;
    if (prev && prev.off) { try { prev.off(); } catch {} }
    const el = queryDeep(document, selector);
    if (!el) { window.__bmcpFilSkift = null; return { armed: false }; }
    const state = { el, captured: null, off: null };
    const fang = (e) => {
      if (e.target !== el || state.captured) return;
      state.captured = el.files ? [...el.files].map((f) => f.name) : [];
    };
    const hosts = el.isConnected ? [window, el] : [el];
    for (const h of hosts) h.addEventListener('change', fang, true);
    state.off = () => { for (const h of hosts) h.removeEventListener('change', fang, true); };
    window.__bmcpFilSkift = state;
    return { armed: true };
  }`,

  readFileChangeGuard: `function readFileChangeGuard() {
    const state = window.__bmcpFilSkift;
    window.__bmcpFilSkift = null;
    if (!state) return { seenInField: null, currentFiles: [] };
    try { if (state.off) state.off(); } catch {}
    const currentFiles = state.el && state.el.files ? [...state.el.files].map((f) => f.name) : [];
    return {
      seenInField: state.captured,
      currentFiles,
    };
  }`,

  readPageContent: `function readPageContent(format, selector, maxChars) {
    ${queryDeep.toString()}
    const fmt = format || 'text';
    const limit = Number(maxChars) > 0 ? Number(maxChars) : 30000;
    const target = selector ? queryDeep(document, selector) : null;
    if (selector && !target) {
      return { ok: false, error: 'Element not found: ' + selector };
    }
    let raw;
    if (fmt === 'html') {
      raw = (target || document.documentElement).outerHTML;
    } else if (target) {
      raw = target.innerText !== undefined ? target.innerText : target.textContent;
    } else {
      const body = document.body || document.documentElement;
      raw = body.innerText !== undefined ? body.innerText : body.textContent;
    }
    const text = typeof raw === 'string' ? raw : String(raw ?? '');
    const total_chars = text.length;
    const truncated = total_chars > limit;
    return {
      ok: true,
      url: location.href,
      title: document.title,
      content: truncated ? text.slice(0, limit) : text,
      total_chars,
      truncated,
    };
  }`,

  extractListStep: `function extractListStep(rowSelector, containerSelector, seenKeysArray, scrollStep) {
    ${queryDeep.toString()}
    ${queryAllDeep.toString()}
    const rows = queryAllDeep(document, rowSelector);
    const seen = new Set(Array.isArray(seenKeysArray) ? seenKeysArray : []);
    const newRows = [];
    for (const el of rows) {
      const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        newRows.push(t);
      }
    }

    let c = containerSelector ? queryDeep(document, containerSelector) : null;
    if (!c && rows.length) {
      for (let p = rows[0].parentElement; p && p !== document.documentElement; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (/(auto|scroll)/.test(s.overflowY) && p.scrollHeight > p.clientHeight + 20) { c = p; break; }
      }
    }
    if (!c && rows.length) {
      for (let p = rows[0].parentElement; p && p !== document.documentElement; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (/(auto|scroll)/.test(s.overflowY) && p.clientHeight > 0 && p.clientHeight < window.innerHeight) { c = p; break; }
      }
    }

    const clientHeight = c ? c.clientHeight : window.innerHeight;
    const scrollTop = c ? c.scrollTop : window.scrollY;
    const scrollHeight = c ? c.scrollHeight : document.documentElement.scrollHeight;
    const atBottom = scrollTop + clientHeight >= scrollHeight - 4;
    const cr = c
      ? c.getBoundingClientRect()
      : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight };
    const containerRect = { left: cr.left, top: cr.top, right: cr.right, bottom: cr.bottom, width: cr.width, height: cr.height };

    if (scrollStep) {
      const delta = typeof scrollStep === 'number' && scrollStep > 0 ? scrollStep : clientHeight * 0.85;
      if (c) c.scrollTop = scrollTop + delta;
      else if (typeof window.scrollBy === 'function') window.scrollBy(0, delta);
    }

    return {
      newRows,
      totalSeen: seen.size,
      atBottom,
      scrollTop,
      scrollHeight,
      clientHeight,
      containerRect,
      hidden: document.visibilityState === 'hidden',
      hasRows: rows.length > 0,
    };
  }`,

  fillElementValue: `function fillElementValue(selector, value, options) {
    ${queryDeep.toString()}
    ${redigerbarTekst.toString()}
    const opts = options && typeof options === 'object' ? options : {};
    const el = queryDeep(document, selector);
    if (!el) return { ok: false, error: 'Element not found: ' + selector };
    if (el.disabled || (el.matches && el.matches(':disabled'))) {
      return { ok: false, tag: el.tagName, error: 'field-disabled' };
    }
    if (el.readOnly) {
      return { ok: false, tag: el.tagName, error: 'field-readonly' };
    }
    if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', behavior: 'instant' });
    if (typeof el.focus === 'function') el.focus();

    const strVal = String(value ?? '');
    const isCE = Boolean(el.isContentEditable) || (el.getAttribute && el.getAttribute('contenteditable') === 'true');
    const before = isCE ? (redigerbarTekst(el) ?? '') : ('value' in el ? String(el.value ?? '') : String(el.textContent ?? ''));

    let actual;
    let framework_did_not_hear = false;

    if (isCE) {
      let inserted = false;
      if (!opts.skipExecCommand && typeof document.execCommand === 'function') {
        try {
          document.execCommand('selectAll', false, null);
          document.execCommand('delete', false, null);
          inserted = Boolean(document.execCommand('insertText', false, strVal));
        } catch {}
      }
      if (!inserted || redigerbarTekst(el) !== strVal) {
        el.textContent = strVal;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      actual = redigerbarTekst(el) ?? '';
    } else {
      const proto = el.tagName === 'TEXTAREA'
        ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : Object.getPrototypeOf(el))
        : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : Object.getPrototypeOf(el));
      const setter = Object.getOwnPropertyDescriptor(proto || {}, 'value')?.set
        || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) || {}, 'value')?.set;
      if (setter) setter.call(el, strVal);
      else el.value = strVal;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      actual = 'value' in el ? String(el.value ?? '') : String(el.textContent ?? '');
      try {
        const tracker = el._valueTracker;
        if (tracker && typeof tracker.getValue === 'function') {
          framework_did_not_hear = String(tracker.getValue()) !== actual;
        }
      } catch {}
    }

    const differs = actual !== strVal;
    const unchanged = differs && actual === before;
    return {
      ok: true,
      tag: el.tagName,
      value: strVal,
      actual,
      differs,
      unchanged,
      framework_did_not_hear,
    };
  }`,

  selectOption: `function selectOption(selector, optionTextOrValue, phase) {
    ${queryDeep.toString()}
    const el = queryDeep(document, selector);
    const computeFp = (targetEl) => {
      const scope = targetEl && targetEl.form ? targetEl.form : (document.body || document.documentElement);
      const t = (scope && (scope.innerText || scope.textContent)) || '';
      let h = 2166136261;
      for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
      const len = targetEl && targetEl.options ? targetEl.options.length : 0;
      return len + '|' + (h >>> 0);
    };

    if (phase === 'fingerprint') {
      if (!el) return { ok: false, error: 'Element not found: ' + selector };
      return { ok: true, value: el.value ?? null, fp: computeFp(el) };
    }
    if (!el && phase !== 'pick') {
      return { ok: false, error: 'Element not found: ' + selector };
    }
    if (phase === 'check') {
      return { ok: true, isNative: el.tagName === 'SELECT', tag: el.tagName };
    }

    const wanted = String(optionTextOrValue ?? '');
    if (el && el.tagName === 'SELECT') {
      if (!wanted) return { ok: false, type: 'native_select', error: 'Missing option' };
      const opts = Array.from(el.options || []);
      const opt = opts.find((o) => o.value === wanted)
        || opts.find((o) => (o.text || '').trim() === wanted)
        || opts.find((o) => (o.text || '').includes(wanted));
      if (!opt) {
        return {
          ok: false,
          type: 'native_select',
          error: 'No option matched: ' + wanted,
          available: opts.map((o) => (o.text || '').trim()).slice(0, 25),
        };
      }
      const beforeFp = computeFp(el);
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) || {}, 'value')?.set;
      if (setter) setter.call(el, opt.value);
      else el.value = opt.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        ok: true,
        type: 'native_select',
        wanted: opt.value,
        actual: el.value,
        selected: (opt.text || '').trim(),
        beforeFp,
      };
    }

    if (phase === 'open') {
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.click();
      return { ok: true, type: 'custom_dropdown', phase: 'open', opened: true };
    }

    const findAndClickOption = () => {
      const lbSelectors = '[role="listbox"], [role="menu"], [class*="menu" i]:not([aria-hidden="true"]), [class*="dropdown" i], .cdk-overlay-pane';
      const containers = [...document.querySelectorAll(lbSelectors)].filter((c) => {
        const st = getComputedStyle(c);
        return st.display !== 'none' && st.visibility !== 'hidden';
      });
      const options = [];
      for (const c of containers) {
        const found = c.querySelectorAll('[role="option"], [role="menuitem"], [data-option-index], mat-option, li');
        for (const o of found) {
          if (o.getAttribute('aria-disabled') === 'true' || o.classList.contains('disabled')) continue;
          const st = getComputedStyle(o);
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          options.push(o);
        }
      }
      if (!options.length) return { ok: false, type: 'custom_dropdown', error: 'no-options-found' };
      const q = wanted.toLowerCase();
      const byExact = options.find((o) => (o.textContent || '').trim().toLowerCase() === q);
      const byStarts = options.find((o) => (o.textContent || '').trim().toLowerCase().startsWith(q));
      const byIncludes = options.find((o) => (o.textContent || '').trim().toLowerCase().includes(q));
      const match = byExact || byStarts || byIncludes;
      if (!match) {
        return {
          ok: false,
          type: 'custom_dropdown',
          error: 'no-match-found',
          available: options.map((o) => (o.textContent || '').trim()).slice(0, 25),
        };
      }
      const method = byExact ? 'exact' : byStarts ? 'startsWith' : 'contains';
      match.click();
      return { ok: true, type: 'custom_dropdown', method, selected: (match.textContent || '').trim() };
    };

    if (phase === 'pick') return findAndClickOption();
    el.click();
    const picked = findAndClickOption();
    if (picked.ok) return picked;
    return { ok: true, type: 'custom_dropdown', opened: true, needsPick: true };
  }`,

  setDate: `function setDate(selector, isoDate, skipPicker) {
    ${queryDeep.toString()}
    ${parsePlaceholderFormat.toString()}
    ${isoToFormat.toString()}
    ${parseMonthYearText.toString()}
    const MONTHS_EN = ['january','february','march','april','may','june','july','august','september','october','november','december'];
    const MONTHS_DA = ['januar','februar','marts','april','maj','juni','juli','august','september','oktober','november','december'];
    const MONTHS_ABBR = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    const PICKER_SELS = [
      '[role="dialog"] [role="grid"]',
      '[role="dialog"] [role="gridcell"]',
      '.react-datepicker',
      '.MuiPickersPopper-root',
      '.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)',
      '[class*="DayPicker"]:not(input)',
      '[class*="Calendar"][class*="open" i]',
    ];
    const HEADER_ROOTS = () => [
      document.querySelector('[role="dialog"]'),
      document.querySelector('.react-datepicker'),
      document.querySelector('.MuiPickersPopper-root'),
      document.querySelector('.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)'),
    ].filter(Boolean);
    const isPickerOpen = () => PICKER_SELS.some((s) => { try { return Boolean(document.querySelector(s)); } catch { return false; } });
    const readHeader = () => {
      for (const root of HEADER_ROOTS()) {
        const candidates = [
          root.querySelector('[role="heading"]'),
          root.querySelector('[aria-live]'),
          root.querySelector('.MuiPickersCalendarHeader-label'),
          root.querySelector('.react-datepicker__current-month'),
          root.querySelector('.ant-picker-header-view'),
        ].filter(Boolean);
        for (const c of candidates) {
          const t = (c.textContent || '').trim();
          if (t && t.length < 80) return { text: t, parsed: parseMonthYearText(t) };
        }
      }
      return null;
    };
    const stepMonth = (direction) => {
      const labels = direction === 'next' ? ['next month', 'next', 'forward', 'næste'] : ['previous month', 'previous', 'prev', 'back', 'forrige'];
      const classes = direction === 'next'
        ? ['.react-datepicker__navigation--next', '.ant-picker-header-next-btn', '.ant-picker-header-super-next-btn']
        : ['.react-datepicker__navigation--previous', '.ant-picker-header-prev-btn', '.ant-picker-header-super-prev-btn'];
      for (const root of HEADER_ROOTS()) {
        for (const b of root.querySelectorAll('button, [role="button"]')) {
          const lbl = (b.getAttribute('aria-label') || b.title || '').toLowerCase();
          if (labels.some((l) => lbl.includes(l))) { b.click(); return true; }
        }
        for (const cs of classes) {
          const b = root.querySelector(cs);
          if (b) { b.click(); return true; }
        }
      }
      return false;
    };
    const pickDay = (year, month, day) => {
      const mEn = MONTHS_EN[month - 1], mDa = MONTHS_DA[month - 1], mAbbr = MONTHS_ABBR[month - 1];
      for (const root of HEADER_ROOTS()) {
        const cells = [...root.querySelectorAll('[role="gridcell"], .react-datepicker__day, .ant-picker-cell, [class*="PickersDay"]')];
        const disabled = (c) => c.getAttribute('aria-disabled') === 'true' || c.classList.contains('disabled') ||
          c.classList.contains('react-datepicker__day--disabled') || c.classList.contains('ant-picker-cell-disabled') || c.classList.contains('Mui-disabled');
        const outside = (c) => /outside|other-month|--prev|--next|adjacent/i.test(c.className || '') ||
          c.classList.contains('react-datepicker__day--outside-month') ||
          (c.classList.contains('ant-picker-cell') && !c.classList.contains('ant-picker-cell-in-view'));
        for (const c of cells) {
          if (disabled(c) || outside(c)) continue;
          const lbl = (c.getAttribute('aria-label') || '').toLowerCase();
          if (!lbl) continue;
          if ((lbl.includes(mEn) || lbl.includes(mDa) || lbl.includes(mAbbr)) && lbl.includes(String(year))) {
            const p1 = new RegExp('\\\\b' + day + '(st|nd|rd|th)?\\\\b');
            const p2 = new RegExp('\\\\b' + String(day).padStart(2, '0') + '\\\\b');
            if (p1.test(lbl) || p2.test(lbl)) { c.click(); return { ok: true, method: 'aria-label', label: lbl }; }
          }
        }
        for (const c of cells) {
          if (disabled(c) || outside(c)) continue;
          const txt = (c.textContent || '').trim();
          if (txt === String(day) || txt === String(day).padStart(2, '0')) {
            c.click();
            return { ok: true, method: 'text-content' };
          }
        }
      }
      return { ok: false, error: 'day-not-found' };
    };

    if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(String(isoDate || ''))) {
      return { ok: false, error: 'Invalid ISO date: ' + isoDate };
    }
    const [yStr, mStr, dStr] = isoDate.split('-');
    const targetYear = parseInt(yStr, 10), targetMonth = parseInt(mStr, 10), targetDay = parseInt(dStr, 10);

    if (skipPicker && typeof skipPicker === 'object' && skipPicker.action) {
      const act = skipPicker.action;
      if (act === 'isPickerOpen') return { open: isPickerOpen(), header: readHeader() };
      if (act === 'stepMonth') return { stepped: stepMonth(skipPicker.direction || 'next'), header: readHeader() };
      if (act === 'pickDay') return pickDay(targetYear, targetMonth, targetDay);
      if (act === 'errors') {
        const el = queryDeep(document, selector);
        const errs = [];
        if (el?.getAttribute('aria-invalid') === 'true') errs.push('aria-invalid=true on input');
        for (const c of [...document.querySelectorAll('[role="alert"], .error-text, [class*="error" i]:not(input):not(button)')].slice(0, 8)) {
          const t = (c.textContent || '').trim();
          if (t && t.length < 200 && c.getBoundingClientRect().height > 0) errs.push(t);
        }
        return { errors: errs };
      }
    }

    const el = queryDeep(document, selector);
    if (!el) return { ok: false, error: 'Element not found: ' + selector };
    const inputType = (el.type || '').toLowerCase();
    const inputInfo = {
      found: true,
      tag: el.tagName,
      inputType,
      readOnly: Boolean(el.readOnly),
      disabled: Boolean(el.disabled),
      placeholder: el.placeholder || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      value: el.value !== undefined ? el.value : (el.textContent || ''),
    };

    if (el.tagName === 'INPUT' && (inputType === 'date' || inputType === 'datetime-local')) {
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', behavior: 'instant' });
      if (typeof el.focus === 'function') el.focus();
      const proto = typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : Object.getPrototypeOf(el);
      const setter = Object.getOwnPropertyDescriptor(proto || {}, 'value')?.set;
      if (setter) setter.call(el, isoDate);
      else el.value = isoDate;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (typeof el.blur === 'function') el.blur();
      return { ok: String(el.value || '').startsWith(isoDate), method: 'native', value: el.value, inputInfo };
    }

    const maskedFormat = parsePlaceholderFormat(inputInfo.placeholder) || parsePlaceholderFormat(inputInfo.ariaLabel);
    const formattedDate = maskedFormat ? isoToFormat(isoDate, maskedFormat) : null;

    if (skipPicker === true) {
      return { ok: false, method: 'masked-info', inputInfo, maskedFormat, formattedDate };
    }

    if (!isPickerOpen()) {
      el.click();
      if (!isPickerOpen()) {
        const candidates = [
          ...(el.parentElement?.querySelectorAll('button, [role="button"], [aria-haspopup]') || []),
          ...(el.parentElement?.parentElement?.querySelectorAll('button, [role="button"], [aria-haspopup]') || []),
        ];
        for (const c of candidates) {
          const lbl = (c.getAttribute('aria-label') || '').toLowerCase();
          if (lbl.includes('calendar') || lbl.includes('date') || lbl.includes('open') || c.querySelector('svg, [class*="calendar" i]')) {
            c.click();
            break;
          }
        }
      }
    }

    if (isPickerOpen()) {
      let navAttempts = 0;
      let lastText = null;
      let stuck = 0;
      for (let i = 0; i < 36; i++) {
        const h = readHeader();
        if (!h || !h.parsed) break;
        if (h.text === lastText) { if (++stuck >= 3) break; } else { stuck = 0; lastText = h.text; }
        const delta = (targetYear * 12 + targetMonth) - (h.parsed.year * 12 + h.parsed.month);
        if (delta === 0) break;
        if (!stepMonth(delta > 0 ? 'next' : 'prev')) break;
        navAttempts++;
      }
      const picked = pickDay(targetYear, targetMonth, targetDay);
      if (picked.ok) {
        return { ok: true, method: 'picker', dayMethod: picked.method, navAttempts, value: el.value !== undefined ? el.value : (el.textContent || ''), inputInfo };
      }
    }

    return {
      ok: false,
      method: 'needs-masked-or-picker',
      inputInfo,
      maskedFormat,
      formattedDate,
      pickerOpen: isPickerOpen(),
      pickerHeader: readHeader(),
    };
  }`,

  setCombobox: `function setCombobox(selector, step, arg) {
    ${queryDeep.toString()}
    const mode = step || 'check';
    const LISTBOX_SEL = '[role="listbox"], [role="grid"][aria-label*="suggest" i], [class*="autocomplete" i], [class*="menu" i][role]:not([aria-hidden="true"]), .MuiAutocomplete-popper, .ant-select-dropdown:not(.ant-select-dropdown-hidden)';
    const OPT_SEL = '[role="option"], [role="menuitem"], [data-option-index], .ant-select-item-option, [class*="option" i]:not([class*="optgroup" i])';
    const isVisible = (node) => {
      if (!node) return false;
      const st = getComputedStyle(node);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const collectOptions = () => {
      const lbs = [...document.querySelectorAll(LISTBOX_SEL)].filter(isVisible);
      const out = [];
      for (const lb of lbs) {
        let opts = [...lb.querySelectorAll(OPT_SEL)];
        if (opts.length === 0) opts = [...lb.querySelectorAll('li')];
        for (const o of opts) {
          if (o.getAttribute('aria-disabled') === 'true' || o.classList.contains('disabled')) continue;
          if (!isVisible(o)) continue;
          out.push(o);
        }
      }
      return out;
    };

    if (mode === 'hasOptions') {
      const opts = collectOptions();
      return { ready: opts.length > 0, count: opts.length };
    }
    if (mode === 'pick') {
      const opts = collectOptions();
      const q = String(arg ?? '').trim().toLowerCase();
      const exact = opts.find((o) => (o.textContent || '').trim().toLowerCase() === q);
      const starts = opts.find((o) => (o.textContent || '').trim().toLowerCase().startsWith(q));
      const includes = opts.find((o) => (o.textContent || '').trim().toLowerCase().includes(q));
      const hit = exact || starts || includes;
      if (!hit) return { ok: false, error: 'no-match-found', optionCount: opts.length };
      hit.click();
      return { ok: true, method: exact ? 'exact' : starts ? 'startsWith' : 'contains', selected: (hit.textContent || '').trim() };
    }

    const el = queryDeep(document, selector);
    if (!el) return { ok: false, error: 'input-not-found' };
    if (el.tagName === 'SELECT') return { ok: false, error: 'native-select' };

    if (mode === 'check') {
      return { ok: true, tag: el.tagName, value: 'value' in el ? el.value : (el.textContent || '') };
    }
    if (mode === 'open') {
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', behavior: 'instant' });
      if (typeof el.focus === 'function') el.focus();
      el.click();
      return { ok: true, value: 'value' in el ? el.value : (el.textContent || '') };
    }
    if (mode === 'clear' || mode === 'query') {
      const nextVal = mode === 'clear' ? '' : String(arg ?? '');
      if (typeof el.focus === 'function') el.focus();
      const proto = el.tagName === 'TEXTAREA'
        ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : Object.getPrototypeOf(el))
        : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : Object.getPrototypeOf(el));
      const setter = Object.getOwnPropertyDescriptor(proto || {}, 'value')?.set;
      if (setter) setter.call(el, nextVal);
      else if ('value' in el) el.value = nextVal;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true, value: 'value' in el ? el.value : (el.textContent || '') };
    }
    return { ok: false, error: 'unknown-step: ' + mode };
  }`,

  dismissOverlays: `function dismissOverlays(scope) {
    const mode = scope || 'non_critical';
    const safeTexts = [
      'luk', 'dismiss', 'close', 'got it', 'got it, thanks',
      'not now', 'ikke nu', 'senere', 'later',
      "don't show", "don't show again", 'dont show again', 'dont show',
      'no thanks', 'maybe later', 'ok', 'ok!', 'okay',
    ];
    const ambiguousTexts = ['skip', 'cancel', 'afvis', 'spring over'];
    const xChars = ['×', '✕', '✖', '⨯'];
    const VETO = [
      'account', 'konto', 'subscription', 'abonnement', 'membership', 'medlemskab',
      'payment', 'betaling', 'kort', 'card', 'billing', 'faktura', 'invoice',
      'delete', 'slet', 'remove', 'fjern', 'erase', 'wipe', 'destroy',
      'permanent', 'permanently', 'forever', 'for evigt', 'irreversibl',
      'unsubscribe', 'opsig', 'afmeld', 'terminate', 'opheav',
      'deactivate', 'deaktiver', 'disable', 'deaktivér',
      'sign out', 'log out', 'log ud', 'logout', 'sign-out',
      'order', 'ordre', 'purchase', 'koeb', 'køb', 'refund', 'refunder',
    ];
    const isDangerous = (text) => {
      const t = (text || '').toLowerCase();
      return VETO.some((v) => t.includes(v));
    };
    const isVisible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
      if (parseFloat(st.opacity) === 0) return false;
      return true;
    };
    const findCloseAffordance = (overlay, allowAmbiguous) => {
      const all = [...overlay.querySelectorAll('button, [role="button"], a[href="#"], [aria-label]')];
      const allTexts = allowAmbiguous ? [...safeTexts, ...ambiguousTexts] : safeTexts;

      for (const c of all) {
        if (!isVisible(c)) continue;
        const label = (c.getAttribute('aria-label') || '').toLowerCase();
        if (!label) continue;
        if (isDangerous(label) || isDangerous(c.textContent)) continue;
        if (label.includes('close') || label.includes('dismiss') || label.includes('luk')) {
          return { el: c, method: 'aria-label', label };
        }
        if (allowAmbiguous && label.includes('afvis')) {
          return { el: c, method: 'aria-label', label };
        }
      }
      for (const c of all) {
        if (!isVisible(c)) continue;
        const text = (c.textContent || '').trim().toLowerCase();
        if (!text || text.length > 30) continue;
        if (isDangerous(text) || isDangerous(c.getAttribute('aria-label'))) continue;
        if (allTexts.some((t) => text === t || text === t + '!' || text === t + '.')) {
          return { el: c, method: 'text-exact', label: text };
        }
      }
      for (const c of all) {
        if (!isVisible(c)) continue;
        const text = (c.textContent || '').trim().toLowerCase();
        if (!text || text.length > 40) continue;
        if (isDangerous(text) || isDangerous(c.getAttribute('aria-label'))) continue;
        if (allTexts.filter((t) => t.length >= 5).some((t) => text.includes(t))) {
          return { el: c, method: 'text-contains', label: text };
        }
      }
      for (const c of all) {
        if (!isVisible(c)) continue;
        const text = (c.textContent || '').trim();
        if (isDangerous(c.getAttribute('aria-label'))) continue;
        if (xChars.includes(text)) return { el: c, method: 'x-char', label: text };
      }
      return null;
    };

    const overlays = new Set();
    const selectors = [
      '[role="dialog"]:not([aria-hidden="true"])',
      '[role="alertdialog"]:not([aria-hidden="true"])',
      '[role="tooltip"]:not([aria-hidden="true"])',
      '[role="alert"]',
      '[class*="modal" i]:not([class*="-hidden"]):not([style*="display: none"])',
      '[class*="tooltip" i]:not([class*="-hidden"])',
      '[class*="popover" i]:not([class*="-hidden"])',
      '[class*="overlay" i]:not([class*="-hidden"])',
      '[class*="banner" i]:not([class*="-hidden"]):not(input):not(button)',
      '[data-testid*="dialog" i]',
      '[data-testid*="modal" i]',
      '[id*="modal" i]:not(input):not(button)',
      '[id*="overlay" i]:not(input):not(button)',
      '[id*="popover" i]:not(input):not(button)',
      '[id*="banner" i]:not(input):not(button)',
      '[id*="dialog" i]:not(input):not(button)',
    ];
    for (const sel of selectors) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el) && el.tagName !== 'INPUT' && el.tagName !== 'BUTTON') overlays.add(el);
        }
      } catch {}
    }

    const dismissed = [];
    const skipped = [];
    for (const overlay of overlays) {
      const role = overlay.getAttribute('role') || (String(overlay.className || '').split(' ')[0]) || 'unknown';
      const editableTextInputs = overlay.querySelectorAll(
        'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled]), [contenteditable="true"]'
      );
      const hasTextFields = editableTextInputs.length > 0;
      const allowAmbiguous = mode === 'aggressive' || role === 'tooltip' || role === 'alert' || !hasTextFields;
      const found = findCloseAffordance(overlay, allowAmbiguous);
      if (found) {
        try {
          found.el.click();
          dismissed.push({ role, method: found.method, label: found.label, scope: allowAmbiguous ? 'ambiguous-ok' : 'safe-only' });
        } catch (e) {
          skipped.push({ role, reason: 'click-error', error: e.message });
        }
      } else {
        skipped.push({
          role,
          reason: hasTextFields && !allowAmbiguous ? 'no-safe-dismiss-affordance (text fields present)' : 'no-dismiss-affordance-found',
          hasTextFields,
        });
      }
    }
    return { dismissed, skipped };
  }`,

  detectCaptcha: `function detectCaptcha() {
    const res = { detected: false, types: [], pageUrl: window.location.href };

    const recaptchaAnchor = document.querySelector('iframe[src*="recaptcha/api2/anchor"], iframe[src*="recaptcha/enterprise/anchor"]');
    if (recaptchaAnchor) {
      res.detected = true;
      res.types.push('recaptcha_v2_checkbox');
      const r = recaptchaAnchor.getBoundingClientRect();
      res.checkboxRect = { x: r.x, y: r.y, width: r.width, height: r.height, clickX: r.x + 27, clickY: r.y + 30 };
      const container = document.querySelector('.g-recaptcha');
      if (container) res.sitekey = container.getAttribute('data-sitekey');
    }

    const recaptchaChallenge = document.querySelector('iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"]');
    if (recaptchaChallenge) {
      res.detected = true;
      if (!res.types.includes('recaptcha_v2_checkbox')) res.types.push('recaptcha_v2_image');
      res.types.push('recaptcha_v2_challenge_visible');
      const r = recaptchaChallenge.getBoundingClientRect();
      res.gridInfo = { x: r.x, y: r.y, width: r.width, height: r.height };
    }

    const recaptchaV3 = document.querySelector('.grecaptcha-badge');
    if (recaptchaV3 && !recaptchaAnchor) {
      res.detected = true;
      res.types.push('recaptcha_v3_invisible');
      res.note = 'reCAPTCHA v3 is invisible and score-based: there is nothing to click.';
    }

    const hcaptcha = document.querySelector('iframe[src*="hcaptcha.com"], .h-captcha');
    if (hcaptcha) {
      res.detected = true;
      res.types.push('hcaptcha');
      const container = document.querySelector('.h-captcha');
      if (container) res.sitekey = container.getAttribute('data-sitekey');
    }

    const turnstile = document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile');
    if (turnstile) {
      res.detected = true;
      res.types.push('cloudflare_turnstile');
      const container = document.querySelector('.cf-turnstile');
      if (container) res.sitekey = container.getAttribute('data-sitekey');
    }

    if (document.title.includes('Just a moment') || document.querySelector('#challenge-running')) {
      res.detected = true;
      res.types.push('cloudflare_challenge_page');
      res.note = 'Cloudflare challenge page detected.';
    }

    const funcaptcha = document.querySelector('#FunCaptcha, iframe[src*="funcaptcha"], iframe[src*="arkoselabs"]');
    if (funcaptcha) {
      res.detected = true;
      res.types.push('funcaptcha');
    }

    if (!res.detected) res.note = 'No CAPTCHA detected on this page.';
    return res;
  }`,

  mountAskUserOverlay: `function mountAskUserOverlay(payload) {
    const spec = payload && typeof payload === 'object' ? payload : {};
    const fields = Array.isArray(spec.fields) ? spec.fields : [];
    const hasFields = fields.length > 0;

    const prev = window.__bmcpAskState;
    if (prev && prev.cleanup) {
      try { prev.cleanup(); } catch {}
    }

    const host = document.createElement('div');
    host.setAttribute('data-bmcp-ask', String(spec.askId || 'ask'));
    const root = host.attachShadow({ mode: 'closed' });

    const card = document.createElement('div');
    if (hasFields) {
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:2147483647;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,sans-serif;';
      card.style.cssText = 'background:#1e293b;border-radius:12px;padding:24px;max-width:420px;width:90%;color:#e2e8f0;box-shadow:0 20px 60px rgba(0,0,0,0.5);';
      overlay.appendChild(card);
      root.appendChild(overlay);
    } else {
      card.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:2147483647;box-sizing:border-box;width:320px;max-width:calc(100vw - 32px);background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px;color:#e2e8f0;box-shadow:0 12px 40px rgba(0,0,0,0.45);font-family:-apple-system,BlinkMacSystemFont,sans-serif;';
      root.appendChild(card);
    }

    const h = document.createElement('div');
    h.style.cssText = 'font-size:14px;font-weight:600;color:#3b82f6;margin-bottom:4px';
    h.textContent = String(spec.title || 'Agent360 - Action Required');
    card.appendChild(h);

    if (spec.sessionLabel) {
      const badge = document.createElement('div');
      badge.style.cssText = 'font-size:10px;color:#94a3b8;margin-bottom:12px';
      badge.textContent = String(spec.sessionLabel);
      card.appendChild(badge);
    }

    const msg = document.createElement('div');
    msg.style.cssText = 'font-size:13px;color:#cbd5e1;margin-bottom:16px;line-height:1.5';
    msg.textContent = String(spec.message || '');
    card.appendChild(msg);

    const inputs = {};
    for (const f of fields) {
      const name = String(f?.name || '');
      const labelText = String(f?.label || name);
      const lbl = document.createElement('label');
      lbl.style.cssText = 'display:block;font-size:11px;color:#94a3b8;margin-bottom:4px;margin-top:8px';
      lbl.textContent = labelText;
      card.appendChild(lbl);
      const input = document.createElement('input');
      input.type = String(f?.type || 'text');
      input.placeholder = labelText;
      input.style.cssText = 'width:100%;padding:8px 10px;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;font-size:13px;outline:none;box-sizing:border-box';
      card.appendChild(input);
      inputs[name] = input;
    }

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;margin-top:16px';
    const doneBtn = document.createElement('button');
    doneBtn.textContent = hasFields ? 'Submit' : 'Done';
    doneBtn.style.cssText = 'flex:1;padding:10px;background:#3b82f6;color:white;border:none;border-radius:6px;font-size:13px;cursor:pointer;font-weight:500';
    const skipBtn = document.createElement('button');
    skipBtn.textContent = 'Skip';
    skipBtn.style.cssText = 'flex:1;padding:10px;background:#334155;color:#94a3b8;border:none;border-radius:6px;font-size:13px;cursor:pointer';
    btnRow.appendChild(doneBtn);
    btnRow.appendChild(skipBtn);
    card.appendChild(btnRow);

    const state = {
      askId: spec.askId || null,
      status: 'pending',
      values: {},
      position: spec.position || null,
      host,
      observer: null,
      cleanup: () => {
        if (state.observer) state.observer.disconnect();
        if (host.parentNode) host.remove();
      },
    };
    window.__bmcpAskState = state;

    const finish = (action) => {
      if (state.status !== 'pending') return;
      const values = {};
      if (action === 'done') {
        for (const [k, el] of Object.entries(inputs)) values[k] = el.value;
      }
      state.values = values;
      state.status = action === 'done' ? 'done' : 'skip';
      state.cleanup();
    };

    doneBtn.addEventListener('click', (e) => { if (e.isTrusted) finish('done'); });
    skipBtn.addEventListener('click', (e) => { if (e.isTrusted) finish('skip'); });
    card.addEventListener('keydown', (e) => { if (e.isTrusted && e.key === 'Enter') finish('done'); });

    (document.body || document.documentElement).appendChild(host);

    if (!hasFields && spec.position && Number.isFinite(spec.position.left) && Number.isFinite(spec.position.top)) {
      card.style.left = spec.position.left + 'px';
      card.style.top = spec.position.top + 'px';
      card.style.bottom = 'auto';
    }

    let reinserts = [];
    if (typeof MutationObserver === 'function') {
      state.observer = new MutationObserver(() => {
        if (state.status !== 'pending' || host.isConnected) return;
        const now = Date.now();
        reinserts = reinserts.filter((t) => now - t < 2000);
        reinserts.push(now);
        if (reinserts.length > 20) {
          state.status = 'removed';
          state.cleanup();
          return;
        }
        (document.body || document.documentElement).appendChild(host);
      });
      state.observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    return { mounted: true, askId: state.askId };
  }`,

  pollAskUserOverlay: `function pollAskUserOverlay() {
    const state = window.__bmcpAskState;
    if (!state) return { status: 'removed', values: {} };
    return {
      status: state.status,
      values: state.values || {},
      position: state.position || null,
    };
  }`,

  unmountAskUserOverlay: `function unmountAskUserOverlay() {
    const state = window.__bmcpAskState;
    if (state && state.cleanup) {
      try { state.cleanup(); } catch {}
    }
    window.__bmcpAskState = null;
    return { unmounted: true };
  }`,

  inspectFileInputs: `function inspectFileInputs(selector) {
    ${queryDeep.toString()}
    ${queryAllDeep.toString()}
    ${describeFileInput.toString()}
    const target = selector ? queryDeep(document, selector) : (document.body || document.documentElement);
    const listOtherInputs = () =>
      queryAllDeep(document, 'input[type="file"]').slice(0, 10).map((el) => describeFileInput(el));

    if (selector && !target) {
      return { found: false, targetFound: false, other_file_inputs: listOtherInputs() };
    }

    const candidates = [];
    if (target.matches && target.matches('input[type="file"]')) {
      candidates.push(target);
    } else {
      candidates.push(...queryAllDeep(target, 'input[type="file"]'));
    }

    if (candidates.length === 0) {
      return { found: false, targetFound: true, other_file_inputs: listOtherInputs() };
    }

    const chosen = candidates[0];
    const info = describeFileInput(chosen);
    return {
      found: true,
      targetFound: true,
      input: info,
      accept: chosen.accept || '',
      multiple: Boolean(chosen.multiple),
      inShadowRoot: Boolean(chosen.getRootNode && chosen.getRootNode() !== document),
    };
  }`,

  getViewportMetrics: `function getViewportMetrics() {
    return {
      css_width: window.innerWidth,
      css_height: window.innerHeight,
      device_pixel_ratio: window.devicePixelRatio || 1,
      scroll_x: window.scrollX,
      scroll_y: window.scrollY,
    };
  }`,

  storageOp: `function storageOp(op, key, value) {
    try {
      const store = window.localStorage;
      if (op === 'get') {
        if (key !== undefined && key !== null) {
          return { ok: true, key: String(key), value: store.getItem(String(key)) };
        }
        const items = {};
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k !== null) items[k] = store.getItem(k);
        }
        return { ok: true, items };
      }
      if (op === 'set') {
        const strVal = String(value ?? '');
        store.setItem(String(key), strVal);
        return { ok: true, key: String(key), value: strVal };
      }
      if (op === 'remove' || op === 'delete') {
        store.removeItem(String(key));
        return { ok: true, key: String(key) };
      }
      if (op === 'clear') {
        store.clear();
        return { ok: true };
      }
      if (op === 'keys') {
        const keys = [];
        for (let i = 0; i < store.length; i++) keys.push(store.key(i));
        return { ok: true, keys };
      }
      return { ok: false, error: 'Unsupported storage op: ' + op };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }`,
});
