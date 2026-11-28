// Adaptive Dark Mode — page orchestrator.
// One engine per frame. It decides whether the page needs adapting at all,
// keeps the generated stylesheets in sync with the page as it changes, and
// runs the contrast / icon / elevation passes in idle time.
(() => {
  'use strict';
  const ADM = globalThis.ADM;
  const Cl = ADM.color, CSS = ADM.css, DOM = ADM.dom;
  const DEFAULTS = globalThis.ADM_DEFAULTS;

  const docEl = document.documentElement;
  if (!docEl || !(docEl instanceof HTMLElement)) return; // XML, SVG files, PDFs
  if (!('adoptedStyleSheets' in Document.prototype)) return;

  const IS_TOP = (() => { try { return window.top === window; } catch (_) { return false; } })();
  const TOKEN = Math.random().toString(36).slice(2);
  const OURS = globalThis.__admOurs || (globalThis.__admOurs = new WeakSet());
  const STATE_ATTRS = ['aria-selected', 'aria-expanded', 'aria-current', 'aria-checked', 'aria-pressed',
    'data-state', 'data-active', 'data-selected', 'open', 'checked', 'selected'];
  const ATTR_FILTER = ['style', 'class', 'bgcolor', 'color', 'text', 'src', 'srcset', 'rel', 'media',
    'disabled', 'fill', 'stroke', 'hidden', 'content', ...STATE_ATTRS];
  const OUR_ATTRS = ['data-adm-i', 'data-adm-c', 'data-adm-b', 'data-adm-inv', 'data-adm-lift', 'data-adm-ib', 'data-adm-ic'];
  const OUR_SEL = OUR_ATTRS.map((a) => `[${a}]`).join(',');

  // Per-site settings follow the tab's top-level site, also inside iframes.
  const SITE = (() => {
    let host = '';
    try { if (IS_TOP) host = location.hostname || (location.protocol === 'file:' ? 'file' : ''); } catch (_) { /* */ }
    if (!host) {
      try {
        const ao = location.ancestorOrigins;
        if (ao && ao.length) host = new URL(ao[ao.length - 1]).hostname;
      } catch (_) { /* */ }
    }
    if (!host) { try { host = window.top.location.hostname; } catch (_) { host = location.hostname; } }
    return globalThis.ADM_siteKey(host);
  })();

  // ------------------------------------------------------------ state
  let settings = { ...DEFAULTS };
  let running = false, decided = false, dead = false;
  let mode = 'starting'; // starting | off | site-off | waiting | pending | adaptive | native | already-dark | opt-out
  const roots = new Map();
  let docRoot = null;
  const irCache = new WeakMap();
  const remote = new Map();
  let remoteEpoch = 0;
  let varTypes = new Map(), varSig = '';
  let inline = new DOM.Inline(document.baseURI);
  let cssDirty = true;
  let fallbackSheet = null, fallbackTimer = 0;
  let quietSheet = null, quietActive = false, quietTimer = 0;
  let theme = {};
  const stats = { inverted: 0, lifted: 0, fixed: 0, rescued: 0, regenMs: 0, maxRegenMs: 0 };
  const darkMQ = matchMedia('(prefers-color-scheme: dark)');
  // Chrome 133+ can read a color straight from an attribute, so a contrast fix
  // is one attribute write and the stylesheet never changes (no page-wide restyle).
  const TYPED_ATTR = (() => { try { return self.CSS.supports('color', 'attr(data-adm-c type(<color>), red)'); } catch (_) { return false; } })();

  // ---------------------------------------------------- sheet plumbing
  // Identical generated CSS is shared (e.g. 300 instances of one web
  // component), and a sheet is dropped as soon as no root uses it.
  const pool = new Map();
  function acquire(text) {
    if (!text) return null;
    let e = pool.get(text);
    if (!e) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text);
      OURS.add(sheet);
      pool.set(text, (e = { sheet, users: 0 }));
    }
    e.users++;
    return e.sheet;
  }
  function release(text) {
    const e = text && pool.get(text);
    if (e && --e.users <= 0) pool.delete(text);
  }

  class Root {
    constructor(node) {
      this.node = node;
      this.isDoc = node === document;
      this.irs = [];
      this.irSig = '';
      this.midSig = '';
      this.hlSig = '';
      this.low = this.mid = this.high = null;
      this.texts = { low: '', mid: '', high: '' };
      this.inlineIds = new Set();
      this.fixes = new Set();
      this.bgFixes = new Set();
      this.dirtyHL = true;
      this.mo = new MutationObserver((recs) => onMutations(this, recs));
      this.mo.observe(node, { childList: true, subtree: true, attributes: true, attributeFilter: ATTR_FILTER, characterData: true });
    }
    // Keep our sheets at the very end of adoptedStyleSheets: adopted sheets
    // come after every <style>/<link>, so equal-specificity overrides win.
    apply() {
      const mine = [this.low, this.mid, this.high];
      if (quietActive && quietSheet) mine.push(quietSheet);
      if (this.isDoc && fallbackSheet) mine.push(fallbackSheet);
      const want = mine.filter(Boolean);
      let cur;
      try { cur = this.node.adoptedStyleSheets; } catch (_) { return; }
      const n = cur.length, m = want.length;
      let ok = n >= m;
      for (let i = 0; ok && i < m; i++) if (cur[n - m + i] !== want[i]) ok = false;
      for (let i = 0; ok && i < n - m; i++) if (OURS.has(cur[i])) ok = false;
      if (ok) return;
      const others = [];
      for (const s of cur) if (!OURS.has(s)) others.push(s);
      try { this.node.adoptedStyleSheets = others.concat(want); } catch (_) { /* detached root */ }
    }
    setSlot(slot, text) {
      if (this.texts[slot] === text) return false;
      release(this.texts[slot]);
      this.texts[slot] = text;
      this[slot] = acquire(text);
      return true;
    }
    destroy() {
      this.mo.disconnect();
      for (const k of ['low', 'mid', 'high']) { release(this.texts[k]); this.texts[k] = ''; this[k] = null; }
      try { this.node.adoptedStyleSheets = Array.from(this.node.adoptedStyleSheets).filter((s) => !OURS.has(s)); } catch (_) { /* */ }
    }
  }

  function collectSheets(node) {
    const out = [];
    const list = node.styleSheets;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!s.disabled && !OURS.has(s)) out.push(s);
    }
    const ad = node.adoptedStyleSheets;
    if (ad) for (const s of ad) if (!OURS.has(s) && !s.disabled) out.push(s);
    return out;
  }

  function sameRefs(rules, refs, upto) {
    for (let i = 0; i < upto; i++) if (rules[i] !== refs[i]) return false;
    return true;
  }

  function irFor(sheet, dirty) {
    const media = sheet.media ? sheet.media.mediaText : '';
    let rules = null;
    try { rules = sheet.cssRules; } catch (_) { rules = null; }
    if (!rules) {
      // Cross-origin stylesheet: the service worker fetches its text for us.
      const ir = sheet.href ? remoteIR(sheet.href) : null;
      return ir ? { ir, media } : null;
    }
    let ir = irCache.get(sheet);
    const n = rules.length;
    if (ir) {
      if (n === ir.n && (n === 0 || rules[n - 1] === ir.refs[n - 1]) && (!dirty || sameRefs(rules, ir.refs, n))) return { ir, media };
      // CSS-in-JS libraries append rules one by one: only read the new ones.
      if (n > ir.n && ir.n > 0 && rules[ir.n - 1] === ir.refs[ir.n - 1] && (!dirty || sameRefs(rules, ir.refs, ir.n))) {
        CSS.buildSheet(ir, rules, ir.n);
        return { ir, media };
      }
    }
    ir = CSS.newIR(sheet.href || document.baseURI);
    ir.src = sheet;
    CSS.buildSheet(ir, rules, 0);
    irCache.set(sheet, ir);
    return { ir, media };
  }

  function extractImports(text, base) {
    const imports = [];
    const out = text.replace(/@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1\s*\)?\s*([^;]*);/gi, (m, q, u, rest) => {
      let href;
      try { href = new URL(u, base).href; } catch (_) { return ''; }
      let media = rest.trim(), layer = null;
      const lm = /^layer(?:\(([^)]*)\))?\s*/i.exec(media);
      if (lm) { layer = lm[1] || ''; media = media.slice(lm[0].length); }
      media = media.replace(/^supports\((?:[^()]|\([^()]*\))*\)\s*/i, '');
      imports.push({ href, media, layer });
      return '';
    });
    return { text: out, imports };
  }

  function remoteIR(href) {
    const ent = remote.get(href);
    if (ent) return ent.state === 'done' ? ent.ir : null;
    const e = { state: 'pending', ir: null };
    remote.set(href, e);
    send({ type: 'adm:fetch-css', url: href }).then((res) => {
      if (!res || !res.ok) { e.state = 'fail'; return; }
      const base = res.url || href;
      const { text, imports } = extractImports(res.text, base);
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text);
      const ir = CSS.newIR(base);
      ir.src = sheet;
      CSS.buildSheet(ir, sheet.cssRules, 0);
      if (imports.length) {
        ir.nodes = imports.map((im) => ({ t: 'x', href: im.href, media: im.media, layer: im.layer })).concat(ir.nodes);
        ir.hasImports = true;
      }
      e.ir = ir;
      e.state = 'done';
      remoteEpoch++;
      cssDirty = true;
      scheduleRegen();
    }).catch(() => { e.state = 'fail'; });
    return null;
  }

  function send(msg) {
    try { return chrome.runtime.sendMessage(msg); } catch (_) { return Promise.resolve(null); }
  }

  // ------------------------------------------------------------ regen
  let regenQueued = false;
  function scheduleRegen() {
    if (regenQueued || !running) return;
    regenQueued = true;
    const run = () => { if (regenQueued) regen(); };
    requestAnimationFrame(run); // before the next paint, so no flash
    setTimeout(run, 150);       // background tabs don't get animation frames
  }

  const nativeCache = new WeakMap();
  function nativeFor(e) {
    const key = e.ir.ver + '|' + e.media + '|' + remoteEpoch;
    const hit = nativeCache.get(e.ir);
    if (hit && hit.key === key) return hit.text;
    const text = CSS.genNative(e.ir, e.media, remoteIR);
    nativeCache.set(e.ir, { key, text });
    return text;
  }

  function regen(force) {
    regenQueued = false;
    if (!running) return;
    const t0 = performance.now();
    try { regenInner(force); } finally {
      const ms = performance.now() - t0;
      stats.regenMs = Math.round(ms * 10) / 10;
      if (ms > stats.maxRegenMs) stats.maxRegenMs = stats.regenMs;
    }
  }
  function regenInner(force) {
    if (force) cssDirty = true;
    const dirty = cssDirty;
    cssDirty = false;
    const all = new Set();
    for (const [node, r] of roots) {
      if (!r.isDoc && !(node.host && node.host.isConnected)) { r.destroy(); roots.delete(node); continue; }
      const list = [];
      for (const sh of collectSheets(node)) {
        let e = null;
        try { e = irFor(sh, dirty); } catch (_) { e = null; }
        if (e) { list.push(e); all.add(e.ir); }
      }
      r.irs = list;
      r.irSig = list.map((e) => e.ir.id + '.' + e.ir.ver + e.media).join(',');
    }
    all.add(inline.ir);
    const vt = CSS.computeVarTypes(all);
    if (vt.sig !== varSig) {
      varSig = vt.sig;
      varTypes = vt.types;
      for (const r of roots.values()) r.dirtyHL = true;
    }
    const genSig = varSig + '|' + theme.sig + '|' + remoteEpoch;
    for (const r of roots.values()) {
      const ms = r.irSig + '|' + genSig + '|' + mode;
      if (ms !== r.midSig) {
        r.midSig = ms;
        let text = '';
        for (const e of r.irs) {
          try {
            if (mode === 'native') { text += nativeFor(e); continue; }
            let part = CSS.genIR(e.ir, varTypes, genSig, remoteIR);
            if (part && e.media && e.media !== 'all') part = `@media ${e.media}{${part}}`;
            text += part;
          } catch (_) { /* one odd sheet never takes the others down */ }
        }
        if (r.setSlot('mid', text ? `@media screen{${text}}` : '') && decided) scheduleReaudit();
      }
      const hs = genSig + '|' + mode + '|' + settings.dimImages;
      if (r.dirtyHL || r.hlSig !== hs) {
        r.dirtyHL = false;
        r.hlSig = hs;
        renderLowHigh(r);
      }
      r.apply();
    }
    maybeDropFallback();
  }

  function renderLowHigh(r) {
    const low = [], high = [];
    const adaptive = mode !== 'native';
    if (r.isDoc) {
      low.push(':root{color-scheme:dark!important}');
      if (IS_TOP && adaptive) low.push(`:where(html){background-color:${theme.bg};color:${theme.fg}}`);
    }
    if (adaptive) {
      for (const id of r.inlineIds) {
        const rec = inline.byId[id];
        if (!rec) continue;
        if (rec.legacy) {
          const d = CSS.genDecls(rec.legacy, varTypes, false);
          if (d) low.push(`:where([data-adm-i="${id}"]){${d}}`);
        }
        if (rec.decls) {
          const d = CSS.genDecls(rec.decls, varTypes, true);
          if (d) high.push(`[data-adm-i="${id}"]{${d}}`);
        }
      }
      high.push(`[data-adm-lift]{background-image:linear-gradient(${theme.lift},${theme.lift})!important}`);
      if (TYPED_ATTR) {
        high.push('[data-adm-ib]{background-color:attr(data-adm-ib type(<color>))!important}');
        high.push('[data-adm-ic]{color:attr(data-adm-ic type(<color>))!important}');
      }
    }
    if (TYPED_ATTR) {
      high.push('[data-adm-c]{color:attr(data-adm-c type(<color>))!important}');
      if (adaptive) high.push('[data-adm-b]{background-color:attr(data-adm-b type(<color>))!important}');
    } else {
      for (const hex of r.fixes) high.push(`[data-adm-c="${hex}"]{color:#${hex}!important}`);
      if (adaptive) for (const hex of r.bgFixes) high.push(`[data-adm-b="${hex}"]{background-color:#${hex}!important}`);
    }
    high.push('[data-adm-inv]{filter:invert(1) hue-rotate(180deg)!important}');
    if (settings.dimImages) high.push('img:not([data-adm-inv]){filter:brightness(.82) contrast(1.06)}');
    r.setSlot('low', low.length ? `@media screen{${low.join('')}}` : '');
    r.setSlot('high', high.length ? `@media screen{${high.join('')}}` : '');
  }

  // ------------------------------------------ transitions off while switching
  // Pages that animate color changes would otherwise fade from light to dark,
  // and the contrast pass would measure colors halfway through the fade.
  function quiet(ms) {
    if (!quietSheet) {
      quietSheet = new CSSStyleSheet();
      quietSheet.replaceSync('*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important}');
      OURS.add(quietSheet);
    }
    quietActive = true;
    for (const r of roots.values()) r.apply();
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      quietActive = false;
      for (const r of roots.values()) r.apply();
    }, ms);
  }
  function colorTransitionsRunning() {
    try {
      return document.getAnimations().some((a) => a.playState === 'running' && typeof CSSTransition !== 'undefined' &&
        a instanceof CSSTransition && /color|background|border|shadow|^all$/.test(a.transitionProperty));
    } catch (_) { return false; }
  }

  // ------------------------------------------- anti-flash fallback
  function installFallback() {
    if (!IS_TOP || fallbackSheet) return;
    const css = `@media screen{html{background-color:${theme.bg}!important;color-scheme:dark!important}` +
      'html,body,body :not(img,video,canvas,iframe,svg,svg *,picture,embed,object,input[type=checkbox],input[type=radio],input[type=range])' +
      `{background-color:${theme.bg}!important;border-color:${theme.bd}!important;color:${theme.fg}!important}}`;
    fallbackSheet = new CSSStyleSheet();
    fallbackSheet.replaceSync(css);
    OURS.add(fallbackSheet);
    try { document.adoptedStyleSheets = Array.from(document.adoptedStyleSheets).concat(fallbackSheet); } catch (_) { /* */ }
    fallbackTimer = setTimeout(dropFallback, 2500);
  }
  function dropFallback() {
    if (!fallbackSheet) return;
    const s = fallbackSheet;
    fallbackSheet = null;
    clearTimeout(fallbackTimer);
    try { document.adoptedStyleSheets = Array.from(document.adoptedStyleSheets).filter((x) => x !== s); } catch (_) { /* */ }
  }
  function maybeDropFallback() {
    if (fallbackSheet && (decided || (document.body && linksPending() === 0))) dropFallback();
  }

  // ------------------------------------------------------ links
  const linkDone = new WeakSet();
  function watchLink(l) {
    if (linkDone.has(l)) return;
    linkDone.add(l);
    const done = () => { cssDirty = true; scheduleRegen(); };
    l.addEventListener('load', done);
    l.addEventListener('error', done);
  }
  function watchLinks(node) {
    for (const l of node.querySelectorAll('link')) watchLink(l);
  }
  function linksPending() {
    let n = 0;
    for (const l of document.querySelectorAll('link[rel~="stylesheet" i]')) {
      if (!l.sheet && !l.disabled && l.href) n++;
    }
    return n;
  }

  // -------------------------------------------------- roots + scans
  function addRoot(node) {
    let r = roots.get(node);
    if (r) return r;
    r = new Root(node);
    roots.set(node, r);
    if (node !== document) {
      watchLinks(node);
      for (const child of node.children) scanSubtree(child, r);
    }
    cssDirty = true;
    scheduleRegen();
    return r;
  }

  // Inline colors animated by script (a style change every frame) would make
  // us rebuild a stylesheet every frame. Those elements only get their
  // background and text color mapped, through attributes.
  const volatile = new WeakMap();
  function inlineEl(el, root, changed) {
    if (mode === 'native') return;
    if (changed) {
      const now = performance.now();
      let v = volatile.get(el);
      if (!v || (!v.on && now - v.t > 1500)) volatile.set(el, (v = { n: 0, t: now, on: false }));
      if (v.on || ++v.n > 4) { v.on = true; volatileColors(el); return; }
    }
    const id = inline.idFor(el);
    const cur = el.getAttribute('data-adm-i');
    if (!id) { if (cur !== null) el.removeAttribute('data-adm-i'); return; }
    const s = String(id);
    if (cur !== s) el.setAttribute('data-adm-i', s);
    if (!root.inlineIds.has(id)) { root.inlineIds.add(id); root.dirtyHL = true; scheduleRegen(); }
  }

  function volatileColors(el) {
    if (el.hasAttribute('data-adm-i')) el.removeAttribute('data-adm-i');
    if (!TYPED_ATTR || !el.style) return;
    const set = (attr, val) => { if (val) { if (el.getAttribute(attr) !== val) el.setAttribute(attr, val); } else if (el.hasAttribute(attr)) el.removeAttribute(attr); };
    set('data-adm-ib', el.style.backgroundColor ? Cl.transform(el.style.backgroundColor, 'bg') : null);
    set('data-adm-ic', el.style.color ? Cl.transform(el.style.color, 'fg') : null);
  }

  // Synchronous part of handling new DOM: inline colors and shadow roots must
  // be ready before the next paint. Everything else goes to idle time.
  function scanSubtree(node, root) {
    if (node.nodeType !== 1) return;
    if (node.matches(DOM.INLINE_SEL)) inlineEl(node, root);
    if (node.shadowRoot) addRoot(node.shadowRoot);
    if (node.firstElementChild) {
      for (const e of node.querySelectorAll(DOM.INLINE_SEL)) inlineEl(e, root);
      const tw = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
      let n;
      while ((n = tw.nextNode())) if (n.shadowRoot) addRoot(n.shadowRoot);
    }
    if (decided) queueWork(node, root);
  }

  function onMeta(el) {
    if (el.getAttribute('name') !== 'color-scheme' || !running) return;
    if (settings.respectOptOut && isOptOut()) finalize('opt-out');
  }

  function onMutations(root, records) {
    if (!running) return;
    let sheets = false;
    for (const rec of records) {
      const t = rec.target;
      if (rec.type === 'childList') {
        if (t.nodeName === 'STYLE') { sheets = true; continue; }
        for (const n of rec.addedNodes) {
          if (n.nodeType === 1) {
            const tag = n.nodeName;
            if (tag === 'STYLE') sheets = true;
            else if (tag === 'LINK') { watchLink(n); sheets = true; }
            else if (tag === 'META') onMeta(n);
            if (!running) return;
            scanSubtree(n, root);
            if (n.firstElementChild && n.querySelector('style,link')) {
              sheets = true;
              watchLinks(n);
            }
          } else if (n.nodeType === 3 && decided && t.nodeType === 1) {
            queueWork(t, root);
          }
        }
        for (const n of rec.removedNodes) if (n.nodeName === 'STYLE' || n.nodeName === 'LINK') sheets = true;
      } else if (rec.type === 'attributes') {
        onAttr(t, rec.attributeName, root);
        if (t.nodeName === 'LINK' || t.nodeName === 'STYLE') sheets = true;
      } else if (rec.type === 'characterData') {
        const p = t.parentNode;
        if (p && p.nodeName === 'STYLE') sheets = true;
        else if (p && p.nodeType === 1 && decided) queueWork(p, root);
      }
    }
    if (sheets) { cssDirty = true; scheduleRegen(); }
  }

  function onAttr(el, name, root) {
    switch (name) {
      case 'style': case 'bgcolor': case 'color': case 'text':
        inlineEl(el, root, true);
        if (decided) { suspect(el); queueWork(el, root); }
        break;
      case 'src': case 'srcset':
        if (el.localName === 'img' && decided) checkImage(el, root);
        break;
      case 'fill': case 'stroke': {
        let svg = el;
        while (svg.ownerSVGElement) svg = svg.ownerSVGElement;
        if (decided) queueWork(svg, root);
        break;
      }
      case 'content':
        if (el.localName === 'meta') onMeta(el);
        break;
      default:
        // class, hidden, aria-*, data-state, open…: the element may look different now.
        if (decided && (name === 'class' || name === 'hidden' || STATE_ATTRS.includes(name))) {
          suspect(el);
          queueWork(el, root);
        }
    }
  }

  // ------------------------------------------------------- idle passes
  // Elements whose fixes may be stale: re-measured without our attributes and
  // re-fixed in one synchronous step, so nothing flickers.
  const verify = new Set();
  function suspect(el) {
    if (el.hasAttribute('data-adm-c') || el.hasAttribute('data-adm-b') || el.hasAttribute('data-adm-lift')) verify.add(el);
    if (el.firstElementChild && verify.size < 2000) {
      const list = el.querySelectorAll('[data-adm-c],[data-adm-b],[data-adm-lift]');
      if (list.length <= 400) for (const d of list) verify.add(d);
    }
    if (verify.size) scheduleIdle();
  }
  function hasOwnText(el) {
    for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3 && /\S/.test(n.data)) return true;
    return FORM.has(el.nodeName);
  }
  function runVerify(P) {
    const items = [];
    for (const e of verify) {
      verify.delete(e);
      if (e.isConnected) items.push(e);
      if (items.length >= 400) break;
    }
    if (!items.length) return;
    for (const e of items) { e.removeAttribute('data-adm-c'); e.removeAttribute('data-adm-b'); e.removeAttribute('data-adm-lift'); }
    const memo = new DOM.Memo(canvasColor());
    const out = [];
    for (const e of items) {
      try {
        const cs = memo.style(e);
        const r = { e, c: null, b: null, lift: false };
        if (mode === 'adaptive') {
          r.b = DOM.bgFallback(cs);
          if (r.b) memo.bg.set(e, { c: r.b, img: false });
          r.lift = DOM.liftDecision(e, cs);
        }
        if (hasOwnText(e)) r.c = DOM.auditDecision(e, memo, P);
        out.push(r);
      } catch (_) { /* gone */ }
    }
    for (const { e, c, b, lift } of out) {
      if (b) e.setAttribute('data-adm-b', TYPED_ATTR ? '#' + Cl.toHex(b) : Cl.toHex(b));
      if (c) e.setAttribute('data-adm-c', TYPED_ATTR ? '#' + Cl.toHex(c) : Cl.toHex(c));
      if (lift) e.setAttribute('data-adm-lift', '');
      if (!TYPED_ATTR && (b || c)) {
        const root = rootOf(e);
        if (root) {
          if (b) root.bgFixes.add(Cl.toHex(b));
          if (c) root.fixes.add(Cl.toHex(c));
          root.dirtyHL = true;
          scheduleRegen();
        }
      }
    }
  }
  function rootOf(el) {
    const n = el.getRootNode();
    return roots.get(n === document ? document : n) || null;
  }

  const pendingSet = new Set();
  const pending = [];
  let cursor = null;
  let idleHandle = 0;

  function queueWork(node, root) {
    if (!node || pendingSet.has(node)) return;
    pendingSet.add(node);
    pending.push({ node, root });
    scheduleIdle();
  }
  function scheduleIdle() {
    if (idleHandle || !running || !decided) return;
    idleHandle = requestIdleCallback(runIdle, { timeout: 700 });
  }

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE', 'META', 'LINK', 'OPTION', 'IFRAME', 'VIDEO', 'CANVAS', 'AUDIO']);
  const FORM = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']);
  const filter = {
    acceptNode(n) {
      if (n.nodeType === 3) return /\S/.test(n.data) ? 1 : 3;
      if (SKIP.has(n.nodeName)) return 2;
      if (n.ownerSVGElement) return 2; // inside an <svg>: handled as a whole
      return 1;
    }
  };

  function nextTarget() {
    for (;;) {
      if (cursor) {
        const n = cursor.walker.nextNode();
        if (n) return n;
        cursor = null;
      }
      const job = pending.shift();
      if (!job) return null;
      pendingSet.delete(job.node);
      if (!job.node.isConnected && job.node !== job.root.node) continue;
      cursor = { walker: document.createTreeWalker(job.node, 5 /* elements + text */, filter), root: job.root, seen: new Set() };
      const first = job.node;
      if (first.nodeType === 1 && !SKIP.has(first.nodeName)) return first;
    }
  }

  let deferrals = 0;
  function runIdle(deadline) {
    idleHandle = 0;
    if (!running || !decided) return;
    if (regenQueued) regen(); // measure against up-to-date overrides
    if (deferrals < 12 && colorTransitionsRunning()) {
      deferrals++;
      setTimeout(scheduleIdle, 200);
      return;
    }
    deferrals = 0;
    const P = Cl.params();
    if (verify.size) runVerify(P);
    const memo = new DOM.Memo(canvasColor());
    const writes = [];
    let count = 0;
    while (count < 400 && (deadline.timeRemaining() > 1.5 || (deadline.didTimeout && count < 150))) {
      const n = nextTarget();
      if (!n) break;
      count++;
      const root = cursor ? cursor.root : docRoot;
      try {
        if (n.nodeType === 3) {
          const el = n.parentNode;
          if (!el || el.nodeType !== 1 || (cursor && cursor.seen.has(el))) continue;
          if (cursor) cursor.seen.add(el);
          audit(el, memo, P, writes, root);
          continue;
        }
        const tag = n.nodeName;
        if (n.localName === 'svg') { svgPass(n, memo, writes, root); continue; }
        if (tag === 'IMG') { checkImage(n, root); continue; }
        if (mode === 'adaptive') {
          const cs = memo.style(n);
          if (!n.hasAttribute('data-adm-b') && !n.hasAttribute('data-adm-inv')) {
            const want = DOM.bgFallback(cs);
            if (want) {
              writes.push(['b', n, root, Cl.toHex(want)]);
              memo.bg.set(n, { c: want, img: false });
            }
          }
          if (!n.hasAttribute('data-adm-lift') && DOM.liftDecision(n, cs)) writes.push(['lift', n, root]);
        }
        if (FORM.has(tag)) audit(n, memo, P, writes, root);
      } catch (_) { /* element vanished mid-pass */ }
    }
    // Write phase: attributes only, after all reads, so styles recalc once.
    let touched = false;
    for (const [kind, el, root, val] of writes) {
      if (kind === 'c') {
        if (el.hasAttribute('data-adm-c')) continue;
        if (TYPED_ATTR) el.setAttribute('data-adm-c', '#' + val);
        else {
          el.setAttribute('data-adm-c', val);
          if (!root.fixes.has(val)) { root.fixes.add(val); root.dirtyHL = true; touched = true; }
        }
        stats.fixed++;
      } else if (kind === 'b') {
        if (el.hasAttribute('data-adm-b')) continue;
        if (TYPED_ATTR) el.setAttribute('data-adm-b', '#' + val);
        else {
          el.setAttribute('data-adm-b', val);
          if (!root.bgFixes.has(val)) { root.bgFixes.add(val); root.dirtyHL = true; touched = true; }
        }
        stats.rescued = (stats.rescued || 0) + 1;
      } else if (kind === 'lift') {
        if (el.hasAttribute('data-adm-lift')) continue;
        el.setAttribute('data-adm-lift', '');
        stats.lifted++;
      } else if (kind === 'inv') {
        if (el.hasAttribute('data-adm-inv')) continue;
        el.setAttribute('data-adm-inv', '');
        stats.inverted++;
      } else if (kind === 'uninv') {
        el.removeAttribute('data-adm-inv');
      }
    }
    if (touched) scheduleRegen();
    if (cursor || pending.length || verify.size) scheduleIdle();
  }

  function audit(el, memo, P, writes, root) {
    if (el.hasAttribute('data-adm-c')) return;
    const want = DOM.auditDecision(el, memo, P);
    if (want) writes.push(['c', el, root, Cl.toHex(want)]);
  }

  function svgPass(svg, memo, writes, root) {
    const dark = DOM.svgIsDarkIcon(svg, memo);
    const has = svg.hasAttribute('data-adm-inv');
    if (dark && !has) writes.push(['inv', svg, root]);
    else if (!dark && has) writes.push(['uninv', svg, root]);
  }

  // Logos and icons shipped as <img>: black-on-transparent graphics get inverted.
  const imgVerdict = new Map();
  const imgWaiting = new Map();
  const imgLoadWatch = new WeakSet();
  function checkImage(img, root) {
    if (!running || !decided) return;
    const src = img.currentSrc || img.src;
    if (!src || /\.jpe?g(?:[?#]|$)/i.test(src)) return;
    if (!img.complete || !img.naturalWidth) {
      if (!imgLoadWatch.has(img)) {
        imgLoadWatch.add(img);
        img.addEventListener('load', () => { imgLoadWatch.delete(img); checkImage(img, root); }, { once: true });
      }
      return;
    }
    // Logos and icons only: big pictures are photos, and every check of a
    // cross-origin image costs a second download.
    if (img.width < 8 || img.height < 8 || img.width > 640 || img.height > 400) return;
    if (img.naturalWidth * img.naturalHeight > 1500000) return;
    let v = imgVerdict.get(src);
    if (v === undefined) {
      try {
        const px = DOM.imagePixels(img);
        v = px ? Cl.classifyPixels(px) : false;
        imgVerdict.set(src, v);
      } catch (_) {
        imgVerdict.set(src, 'pending');
        imgWaiting.set(src, [[img, root]]);
        send({ type: 'adm:analyze-image', url: src }).then((res) => {
          const dark = !!(res && res.dark);
          imgVerdict.set(src, dark);
          for (const [i, r] of imgWaiting.get(src) || []) applyImage(i, dark, r);
          imgWaiting.delete(src);
        }).catch(() => imgVerdict.set(src, false));
        return;
      }
    }
    if (v === 'pending') { imgWaiting.get(src).push([img, root]); return; }
    applyImage(img, v, root);
  }
  function applyImage(img, dark, root) {
    if (!running || !img.isConnected) return;
    const has = img.hasAttribute('data-adm-inv');
    if (dark) {
      const bg = DOM.effBg(DOM.parentOf(img) || img, new DOM.Memo(canvasColor()));
      if (!bg.img && Cl.lum(bg.c) < 0.2) {
        if (!has) { img.setAttribute('data-adm-inv', ''); stats.inverted++; }
        return;
      }
    }
    if (has) img.removeAttribute('data-adm-inv');
  }

  // --------------------------------------------------- site detection
  // The color behind <html> when nothing paints it: ours in the top frame,
  // otherwise whatever the active color-scheme gives the canvas.
  function pageCanvas() {
    const rs = getComputedStyle(docEl);
    const base = /dark/.test(rs.colorScheme || '') && !/light/.test(rs.colorScheme || '')
      ? { r: 18, g: 18, b: 18, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
    // CSS paints the canvas with <html>'s background, or <body>'s when <html> has none.
    for (const el of [docEl, document.body]) {
      if (!el) continue;
      const c = Cl.parse(getComputedStyle(el).backgroundColor);
      if (c && c.a > 0.01) return c.a >= 0.999 ? c : Cl.over(c, base);
    }
    return base;
  }
  function canvasColor() {
    if (IS_TOP && running && mode !== 'native' && theme.bgRgb) return theme.bgRgb;
    return pageCanvas();
  }

  function ourSheets() {
    const s = new Set();
    for (const r of roots.values()) for (const x of [r.low, r.mid, r.high]) if (x) s.add(x);
    if (fallbackSheet) s.add(fallbackSheet);
    return s;
  }
  // Run `fn` against the page as the site itself renders it.
  function withoutUs(fn) {
    const sheets = ourSheets();
    for (const s of sheets) s.disabled = true;
    try { return fn(); } finally { for (const s of sheets) s.disabled = false; }
  }
  function withoutFallback(fn) {
    if (!fallbackSheet) return fn();
    fallbackSheet.disabled = true;
    try { return fn(); } finally { if (fallbackSheet) fallbackSheet.disabled = false; }
  }

  function deepElementAt(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let i = 0; el && el.shadowRoot && i < 10; i++) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  // The site already has a dark design when most of the visible viewport is
  // dark AND the page's own surface is dark. A dark first screen on a light
  // page (apple.com's black product tile on a white page) is not enough.
  function pageLooksDark() {
    const memo = new DOM.Memo(pageCanvas());
    const w = innerWidth, h = innerHeight;
    const pts = [[0.5, 0.5], [0.2, 0.3], [0.8, 0.3], [0.2, 0.75], [0.8, 0.75], [0.5, 0.12], [0.5, 0.9]];
    let dark = 0, total = 0, first = null;
    if (w > 0 && h > 0) {
      for (const [fx, fy] of pts) {
        const el = deepElementAt(w * fx, h * fy);
        if (!el) continue;
        const bg = DOM.effBg(el, memo);
        if (bg.img) continue;
        total++;
        if (!first) first = el;
        if (Cl.lum(bg.c) < 0.1) dark++;
      }
    }
    if (!total) {
      const bg = DOM.effBg(document.body || docEl, memo);
      total = 1;
      dark = Cl.lum(bg.c) < 0.1 ? 1 : 0;
    }
    if (dark / total < 0.6) return false;
    return pageSurfaceDark(first || document.body || docEl, memo);
  }

  // The page's surface is the first ancestor that spans (almost) the whole
  // document: <body>, or an app shell like #app. It counts as dark when its
  // background is dark, or when dark full-width blocks cover most of the page.
  function pageSurfaceDark(start, memo) {
    const body = document.body;
    const docH = Math.max(docEl.scrollHeight, body ? body.scrollHeight : 0, innerHeight, 1);
    let surface = null;
    for (let e = start; e; e = DOM.parentOf(e)) {
      if (e === body || e === docEl) { surface = e; break; }
      const r = e.getBoundingClientRect();
      if (r.height >= docH * 0.8 && r.width >= innerWidth * 0.8) { surface = e; break; }
    }
    if (!surface) surface = body || docEl;
    const bg = DOM.effBg(surface, memo);
    if (!bg.img && Cl.lum(bg.c) < 0.1) return true;
    const width = surface.getBoundingClientRect().width || innerWidth;
    let covered = 0;
    const visit = (el, depth) => {
      for (const c of el.children) {
        const r = c.getBoundingClientRect();
        if (r.width < width * 0.9 || r.height < 50) continue;
        const b = DOM.effBg(c, memo);
        if (!b.img && Cl.lum(b.c) < 0.1) covered += r.height;
        else if (depth < 2 && r.height >= docH * 0.5) visit(c, depth + 1); // a page-sized wrapper
      }
    };
    visit(surface, 0);
    return covered >= docH * 0.7;
  }

  function metaScheme() {
    const m = document.querySelector('meta[name="color-scheme" i]');
    return m ? (m.getAttribute('content') || '').toLowerCase() : '';
  }
  function rootScheme() {
    return withoutUs(() => (getComputedStyle(docEl).colorScheme || '').toLowerCase());
  }
  // The developer opt-out used by Safari and Chrome on Android: "only light".
  function isOptOut() {
    const test = (s) => /\bonly\b/.test(s) && /\blight\b/.test(s) && !/\bdark\b/.test(s);
    return test(metaScheme()) || test(rootScheme());
  }

  function nativeWeight() {
    let w = 0;
    if (docRoot) for (const e of docRoot.irs) w += CSS.nativeWeight(e.ir, e.media);
    return w;
  }

  function classify() {
    if (settings.respectOptOut && isOptOut()) return 'opt-out';
    if (!settings.useSiteDark) return 'adaptive';
    if (withoutUs(pageLooksDark)) return 'already-dark';
    const declares = /dark/.test(metaScheme()) || /dark/.test(rootScheme());
    if (nativeWeight() >= 4 || declares) {
      // Try the site's own dark theme first; keep it only if it really is dark.
      mode = 'native';
      regen(true);
      if (withoutFallback(pageLooksDark)) return 'native';
      mode = 'pending';
      regen(true);
    }
    return 'adaptive';
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let decideToken = 0;
  async function decide() {
    const my = ++decideToken;
    const t0 = Date.now();
    const remotePending = () => { for (const e of remote.values()) if (e.state === 'pending') return true; return false; };
    while (running && Date.now() - t0 < 1500) {
      regen(); // starts fetches for cross-origin sheets that just finished loading
      if (!linksPending() && !remotePending()) break;
      await sleep(50);
    }
    if (!running || my !== decideToken || decided) return;
    regen(true);
    finalize(classify());
  }

  function finalize(v) {
    if (!running) return;
    if (v === 'opt-out' || v === 'already-dark') {
      stopEngine();
      mode = v;
      if (v === 'already-dark') recheckLater();
      return;
    }
    decided = true;
    mode = v;
    quiet(700);
    dropFallback();
    for (const r of roots.values()) { r.dirtyHL = true; queueWork(r.isDoc ? document.body || docEl : r.node, r); }
    regen(true);
    if (mode === 'adaptive') rescuePageSurfaces();
  }

  // The page canvas must never stay white, even when its color comes from CSS
  // we couldn't rewrite; checked synchronously so there's no white flash.
  function rescuePageSurfaces() {
    for (const el of [docEl, document.body]) {
      if (!el || el.hasAttribute('data-adm-b')) continue;
      const want = DOM.bgFallback(getComputedStyle(el));
      if (!want) continue;
      const hex = Cl.toHex(want);
      if (TYPED_ATTR) el.setAttribute('data-adm-b', '#' + hex);
      else { el.setAttribute('data-adm-b', hex); docRoot.bgFixes.add(hex); docRoot.dirtyHL = true; regen(); }
    }
  }

  // Stylesheets that arrive or change after the first pass (lazy CSS,
  // cross-origin sheets, CSS-in-JS) can change colors with no DOM mutation.
  let reauditTimer = 0, lastReaudit = 0;
  function scheduleReaudit() {
    if (!decided || reauditTimer) return;
    const wait = Math.max(300, 2000 - (Date.now() - lastReaudit));
    reauditTimer = setTimeout(() => {
      reauditTimer = 0;
      lastReaudit = Date.now();
      if (!running || !decided) return;
      if (mode === 'adaptive') rescuePageSurfaces();
      for (const r of roots.values()) {
        try { for (const el of r.node.querySelectorAll('[data-adm-b],[data-adm-lift]')) { verify.add(el); if (verify.size > 1500) break; } } catch (_) { /* */ }
        queueWork(r.isDoc ? document.body || docEl : r.node, r);
      }
    }, wait);
  }

  // A dark splash screen can hide a light app; look once more after load.
  let rechecked = false;
  function recheckLater() {
    if (rechecked) return;
    rechecked = true;
    const go = () => setTimeout(() => {
      if (dead || running || mode !== 'already-dark' || !shouldRun(settings)) return;
      if (!pageLooksDark()) startEngine();
    }, 1500);
    if (document.readyState === 'complete') go(); else addEventListener('load', go, { once: true });
  }

  // -------------------------------------------------------- lifecycle
  function refreshTheme() {
    const P = Cl.configure(settings);
    CSS.clearCaches();
    const bgRgb = Cl.surface();
    theme = {
      bg: Cl.fmt(bgRgb), bgRgb: { ...bgRgb, a: 1 },
      fg: Cl.transform('#000000', 'fg'), bd: Cl.fmt(Cl.borderColor()),
      lift: settings.theme === 'black' ? 'rgba(255,255,255,.075)' : 'rgba(255,255,255,.05)',
      sig: CSS.fnv(JSON.stringify(P))
    };
  }

  function startEngine() {
    if (dead) return;
    running = true;
    decided = false;
    mode = 'pending';
    stats.inverted = stats.lifted = stats.fixed = stats.rescued = 0;
    refreshTheme();
    installFallback();
    docRoot = addRoot(document);
    quiet(2500);
    watchLinks(document);
    scanSubtree(docEl, docRoot);
    regen(true);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decide, { once: true });
    else decide();
  }

  function cleanAttrs(node) {
    try {
      for (const el of node.querySelectorAll(OUR_SEL)) {
        for (const a of OUR_ATTRS) el.removeAttribute(a);
      }
    } catch (_) { /* */ }
  }

  function stopEngine() {
    running = false;
    decided = false;
    decideToken++;
    clearTimeout(reauditTimer);
    reauditTimer = 0;
    clearTimeout(quietTimer);
    quietActive = false;
    if (idleHandle) { cancelIdleCallback(idleHandle); idleHandle = 0; }
    pending.length = 0;
    pendingSet.clear();
    verify.clear();
    cursor = null;
    for (const r of roots.values()) { cleanAttrs(r.node); r.destroy(); }
    roots.clear();
    docRoot = null;
    dropFallback();
    inline = new DOM.Inline(document.baseURI);
  }

  function shouldRun(s) {
    return !!s.enabled && !(s.disabledSites || []).includes(SITE) && (s.schedule !== 'system' || darkMQ.matches);
  }
  function idleMode(s) {
    if (!s.enabled) return 'off';
    if ((s.disabledSites || []).includes(SITE)) return 'site-off';
    return 'waiting';
  }

  function applySettings(next) {
    const prev = settings;
    settings = next;
    if (!shouldRun(next)) {
      if (running) stopEngine();
      mode = idleMode(next);
      return;
    }
    const behavior = prev.useSiteDark !== next.useSiteDark || prev.respectOptOut !== next.respectOptOut;
    if (!running) {
      if ((mode !== 'already-dark' && mode !== 'opt-out') || behavior) startEngine();
      return;
    }
    if (behavior) { stopEngine(); startEngine(); return; }
    if (prev.theme !== next.theme || prev.contrast !== next.contrast) {
      quiet(700);
      refreshTheme();
      // Contrast fixes depend on the palette: redo them.
      for (const r of roots.values()) {
        try {
          for (const el of r.node.querySelectorAll('[data-adm-c],[data-adm-b]')) { el.removeAttribute('data-adm-c'); el.removeAttribute('data-adm-b'); }
        } catch (_) { /* */ }
        r.fixes.clear();
        r.bgFixes.clear();
        r.dirtyHL = true;
        if (decided) queueWork(r.isDoc ? document.body || docEl : r.node, r);
      }
      regen(true);
    } else if (prev.dimImages !== next.dimImages) {
      for (const r of roots.values()) r.dirtyHL = true;
      regen();
    }
  }

  // Settings sync across devices; the per-site list is local (no 8 KB sync cap).
  async function loadSettings() {
    try {
      const [sync, local] = await Promise.all([chrome.storage.sync.get(null), chrome.storage.local.get('disabledSites')]);
      return { ...DEFAULTS, ...sync, disabledSites: local.disabledSites || sync.disabledSites || [] };
    } catch (_) { return { ...DEFAULTS }; }
  }

  function die() {
    if (dead) return;
    dead = true;
    stopEngine();
    mode = 'off';
  }

  function status() {
    let rules = 0;
    for (const r of roots.values()) for (const e of r.irs) rules += e.ir.decls;
    return {
      mode, site: SITE, roots: roots.size,
      stats: { declarations: rules, inline: inline.byId.length - 1, fixed: stats.fixed, rescued: stats.rescued, inverted: stats.inverted, lifted: stats.lifted, regenMs: stats.regenMs, maxRegenMs: stats.maxRegenMs }
    };
  }

  // ------------------------------------------------------------ boot
  // A freshly injected copy (extension update/reload) replaces this one. The
  // marker lives in the extension's isolated world, so a page dispatching the
  // same event can't switch us off.
  const runtimeAlive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (_) { return false; } };
  globalThis.__admCurrent = TOKEN;
  document.dispatchEvent(new CustomEvent('adm:instance'));
  document.addEventListener('adm:instance', () => { if (globalThis.__admCurrent !== TOKEN || !runtimeAlive()) die(); });

  document.addEventListener('adm:css-change', () => { if (running) { cssDirty = true; scheduleRegen(); } }, true);
  document.addEventListener('adm:shadow', (e) => {
    if (!running) return;
    const host = e.composedPath()[0];
    if (host && host.shadowRoot) addRoot(host.shadowRoot);
  }, true);

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (dead || !msg || msg.type !== 'adm:status' || !IS_TOP) return;
    reply(status());
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (dead || (area !== 'sync' && area !== 'local')) return;
    loadSettings().then(applySettings);
  });
  darkMQ.addEventListener('change', () => { if (!dead) applySettings({ ...settings }); });

  setInterval(() => {
    if (dead) return;
    try { if (!chrome.runtime || !chrome.runtime.id) { die(); return; } } catch (_) { die(); return; }
    if (running && document.visibilityState === 'visible') {
      cssDirty = true; // catches silent CSSOM edits the hooks can't see
      if (++ticks % 5 === 0) pruneInline();
      scheduleRegen();
    }
  }, 2000);

  // Long-lived apps: forget style ids no element uses any more.
  let ticks = 0;
  function pruneInline() {
    if (mode === 'native') return;
    if (inline.byId.length > 4000) {
      inline = new DOM.Inline(document.baseURI);
      for (const r of roots.values()) {
        r.inlineIds.clear();
        r.dirtyHL = true;
        try { for (const el of r.node.querySelectorAll('[data-adm-i]')) inlineEl(el, r); } catch (_) { /* */ }
      }
      return;
    }
    for (const r of roots.values()) {
      if (r.inlineIds.size < 50) continue;
      const live = new Set();
      try { for (const el of r.node.querySelectorAll('[data-adm-i]')) live.add(Number(el.getAttribute('data-adm-i'))); } catch (_) { continue; }
      if (live.size < r.inlineIds.size) { r.inlineIds = live; r.dirtyHL = true; }
    }
  }

  loadSettings().then((s) => {
    if (dead) return;
    settings = s;
    if (shouldRun(s)) startEngine();
    else mode = idleMode(s);
  });

  // Exposed for debugging from DevTools (content-script context).
  ADM.debug = { status, regen: () => regen(true), roots };
})();
