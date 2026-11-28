// Adaptive Dark Mode — stylesheet engine.
// Reads every stylesheet of a page (CSSOM), keeps only the color-related
// declarations in a compact "IR", and generates override CSS with the same
// selectors, the same @media/@supports/@layer nesting and the same order, so
// the page's own cascade (hover states, breakpoints, specificity) keeps working.
(() => {
  'use strict';
  const ADM = globalThis.ADM;
  const Cl = ADM.color;

  // ----------------------------------------------------- property roles
  const ROLE = Object.create(null);
  ['background-color', 'background-image'].forEach((p) => (ROLE[p] = 'bg'));
  ['color', 'caret-color', '-webkit-text-fill-color', '-webkit-text-stroke-color', 'text-decoration-color', 'text-emphasis-color']
    .forEach((p) => (ROLE[p] = 'fg'));
  ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'border-block-start-color', 'border-block-end-color', 'border-inline-start-color', 'border-inline-end-color',
    'outline-color', 'column-rule-color'].forEach((p) => (ROLE[p] = 'bd'));
  ['box-shadow', 'text-shadow'].forEach((p) => (ROLE[p] = 'sh'));

  // Shorthands are only needed when they contain var(): the CSSOM cannot
  // expand those into longhands until the page computes them.
  const SHORTS = {
    bg: [['background', 'bg']],
    border: ['border', 'border-color', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-block',
      'border-inline', 'border-block-start', 'border-block-end', 'border-inline-start', 'border-inline-end',
      'border-block-color', 'border-inline-color'].map((p) => [p, 'bd']),
    outline: [['outline', 'bd']],
    column: [['column-rule', 'bd']],
    td: [['text-decoration', 'fg']]
  };
  const family = (p) => (p.startsWith('background') ? 'bg' : p.startsWith('border') ? 'border'
    : p.startsWith('outline') ? 'outline' : p.startsWith('column') ? 'column' : p.startsWith('text-decoration') ? 'td' : null);

  const VAR_RE = /var\(\s*(--[^\s,)]+)/g;
  const RGB_CHANNELS = /^(\d{1,3}(?:\.\d+)?)(\s*,\s*|\s+)(\d{1,3}(?:\.\d+)?)\2(\d{1,3}(?:\.\d+)?)$/;
  const HSL_CHANNELS = /^(-?\d+(?:\.\d+)?)(deg)?(\s*,\s*|\s+)(\d+(?:\.\d+)?)%\3(\d+(?:\.\d+)?)%$/;

  // -------------------------------------------------- value rewriting
  const TOKEN_RE = /url\([^)]*\)|--[\w-]+|#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\((?:[^()]|\([^()]*\))*\)|\b[a-zA-Z]+\b/g;

  function colorsIn(text, role) {
    return text.replace(TOKEN_RE, (tok) => {
      const c0 = tok.charCodeAt(0);
      if (c0 === 45 /* - */ || tok.startsWith('url(')) return tok;
      if (c0 !== 35 /* # */ && tok.indexOf('(') < 0 && !Cl.isNamed(tok)) return tok;
      const t = Cl.transform(tok, role);
      return t || tok;
    });
  }

  function matchParen(s, open) {
    let depth = 0;
    for (let i = open; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      if (ch === 40) depth++;
      else if (ch === 41 && --depth === 0) return i;
    }
    return -1;
  }
  function topComma(s) {
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      if (ch === 40) depth++;
      else if (ch === 41) depth--;
      else if (ch === 44 && depth === 0) return i;
    }
    return -1;
  }

  const typed = (name, role) => `--adm-${role}-${name.slice(2)}`;

  // Rewrite a declaration value for a role. Colors are mapped directly;
  // var(--x) becomes var(--adm-<role>-x, var(--x)) so a typed, already
  // dark-mapped copy is used when we have one and the original otherwise.
  // rgb(255 255 255 / var(--tw-bg-opacity)): literal channels, variable alpha (Tailwind v3).
  const VAR_ALPHA = /\b(rgba?|hsla?)\(\s*([^()]*?)\s*[/,]\s*(var\((?:[^()]|\([^()]*\))*\)|calc\((?:[^()]|\([^()]*\))*\))\s*\)/gi;
  function varAlpha(value, role) {
    return value.replace(VAR_ALPHA, (m, fn, ch, alpha) => {
      if (ch.indexOf('var(') >= 0) return m;
      const parts = ch.split(/\s*,\s*|\s+/).filter(Boolean);
      if (parts.length !== 3) return m;
      const c = Cl.parse(`${fn.replace(/a$/i, '')}(${parts.join(' ')})`);
      const t = c && Cl.parse(Cl.transform(Cl.fmt(c), role) || '');
      if (!t) return m;
      return `rgb(${Math.round(t.r)} ${Math.round(t.g)} ${Math.round(t.b)} / ${alpha})`;
    });
  }

  function rewriteRaw(value, role) {
    if (value.indexOf('var(') < 0 && value.indexOf('calc(') < 0) return colorsIn(value, role);
    if (VAR_ALPHA.test(value)) { VAR_ALPHA.lastIndex = 0; value = varAlpha(value, role); }
    VAR_ALPHA.lastIndex = 0;
    if (value.indexOf('var(') < 0) return colorsIn(value, role);
    let out = '', i = 0;
    for (;;) {
      const j = value.indexOf('var(', i);
      if (j < 0) { out += colorsIn(value.slice(i), role); break; }
      out += colorsIn(value.slice(i, j), role);
      const end = matchParen(value, j + 3);
      if (end < 0) return null; // malformed: never emit unbalanced text
      const inner = value.slice(j + 4, end);
      const comma = topComma(inner);
      const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
      if (!name.startsWith('--')) { out += value.slice(j, end + 1); i = end + 1; continue; }
      let fb = '';
      if (comma >= 0) {
        const r = rewriteRaw(inner.slice(comma + 1), role);
        if (r === null) return null;
        fb = ',' + r;
      }
      out += `var(${typed(name, role)}, var(${name}${fb}))`;
      i = end + 1;
    }
    return out;
  }
  const rwCache = new Map();
  function rewriteValue(value, role) {
    const key = role + '\u0001' + value;
    let r = rwCache.get(key);
    if (r === undefined) {
      r = rewriteRaw(value, role);
      if (rwCache.size > 30000) rwCache.clear();
      rwCache.set(key, r);
    }
    return r;
  }

  // Typed copy of a custom property definition. Handles full colors as well as
  // bare channel lists used like rgb(var(--x)) or hsl(var(--x)) (Bootstrap, shadcn/ui).
  function rewriteDef(value, role) {
    const v = value.trim();
    let m = RGB_CHANNELS.exec(v);
    if (m) {
      const c = Cl.parse(`rgb(${m[1]}, ${m[3]}, ${m[4]})`);
      const t = c && Cl.parse(Cl.transform(Cl.fmt(c), role) || '');
      return t ? [Math.round(t.r), Math.round(t.g), Math.round(t.b)].join(m[2]) : null;
    }
    m = HSL_CHANNELS.exec(v);
    if (m) {
      const c = Cl.parse(`hsl(${m[1]}, ${m[4]}%, ${m[5]}%)`);
      const t = c && Cl.parse(Cl.transform(Cl.fmt(c), role) || '');
      return t ? hslChannels(t, m[3], !!m[2]) : null;
    }
    const out = rewriteValue(v, role);
    return out === null || out === v ? null : out;
  }
  function hslChannels(c, sep, deg) {
    const r = c.r / 255, g = c.g / 255, b = c.b / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
    }
    const f = (x) => Math.round(x * 10) / 10;
    return [f(h) + (deg ? 'deg' : ''), f(s * 100) + '%', f(l * 100) + '%'].join(sep);
  }

  // A value is emitted only if it can't break out of its declaration:
  // balanced brackets and quotes, and no braces or semicolons outside quotes.
  function safe(v) {
    if (v === null || v === undefined) return false;
    let depth = 0, q = 0;
    for (let i = 0; i < v.length; i++) {
      const ch = v.charCodeAt(i);
      if (q) { if (ch === 92) i++; else if (ch === q) q = 0; continue; }
      if (ch === 34 || ch === 39) q = ch;
      else if (ch === 40 || ch === 91) depth++;
      else if (ch === 41 || ch === 93) { if (--depth < 0) return false; }
      else if (ch === 123 || ch === 125 || ch === 59) return false;
    }
    return depth === 0 && !q;
  }

  // Top-level whitespace tokens of a value (parentheses kept together).
  function tokens(v) {
    const out = [];
    let depth = 0, start = -1;
    for (let i = 0; i <= v.length; i++) {
      const ch = i < v.length ? v.charCodeAt(i) : 32;
      if (ch === 40) depth++;
      else if (ch === 41) depth--;
      if (depth === 0 && (ch === 32 || ch === 9 || ch === 10)) {
        if (start >= 0) { out.push(v.slice(start, i)); start = -1; }
      } else if (start < 0) start = i;
    }
    return out;
  }
  const LONGHAND_COLOR = {
    border: 'border-color', 'border-top': 'border-top-color', 'border-right': 'border-right-color',
    'border-bottom': 'border-bottom-color', 'border-left': 'border-left-color', 'border-block': 'border-block-color',
    'border-inline': 'border-inline-color', 'border-block-start': 'border-block-start-color',
    'border-block-end': 'border-block-end-color', 'border-inline-start': 'border-inline-start-color',
    'border-inline-end': 'border-inline-end-color', outline: 'outline-color', 'column-rule': 'column-rule-color',
    'text-decoration': 'text-decoration-color', background: 'background-color'
  };
  const NON_COLOR_TOKEN = /^(?:-?[\d.]+[a-z%]*|thin|medium|thick|none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset|auto|underline|overline|line-through|blink|wavy|from-font|(?:calc|min|max|clamp)\(.*\))$/i;
  let IMAGE_VARS = new Set();
  const isColorish = (t) => /^var\(/i.test(t) || t[0] === '#' || /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(/i.test(t) || Cl.isNamed(t);

  // `border: 3px solid var(--c)` → `border-color: var(--c)`. Re-emitting the
  // whole shorthand would also reset widths/styles that later page rules set.
  function shorthandColor(p, v) {
    const target = LONGHAND_COLOR[p];
    if (!target || v.indexOf(',') >= 0 && p === 'background') return null;
    const toks = tokens(v.trim());
    if (toks.length < 2) return null;
    let cands;
    if (p === 'background') {
      cands = toks.filter(isColorish);
      if (cands.length !== 1) return null;
      const m = /^var\(\s*(--[^\s,)]+)/.exec(cands[0]);
      if (m && IMAGE_VARS.has(m[1])) return null; // the variable holds a gradient/image
      if (toks.some((t) => /^(?:url|image-set|[\w-]*gradient)\(/i.test(t)) && !m) return null;
    } else {
      cands = toks.filter((t) => !NON_COLOR_TOKEN.test(t));
      if (cands.length !== 1) return null;
    }
    return { prop: target, value: cands[0] };
  }

  function resolveUrls(text, base) {
    if (!base || text.indexOf('url(') < 0) return text;
    return text.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => {
      if (/^(data:|blob:|[a-z][\w+.-]*:\/\/|#|\/\/)/i.test(u)) return m;
      try { return `url("${new URL(u, base).href}")`; } catch (_) { return m; }
    });
  }

  // Cheap pre-filter for custom properties: most of them (spacing, fonts) are
  // not colors and never need a typed copy.
  function maybeColorish(v) {
    if (v.indexOf('#') >= 0 || v.indexOf('(') >= 0 || v.indexOf(',') >= 0) return true;
    const t = v.trim();
    if (HSL_CHANNELS.test(t) || RGB_CHANNELS.test(t)) return true;
    const words = t.match(/[a-zA-Z]+/g);
    return !!(words && words.some((w) => Cl.isNamed(w)));
  }

  // ------------------------------------------------------------ the IR
  let irSeq = 0;
  function newIR(base) {
    return {
      id: ++irSeq, ver: 0, base, nodes: [], uses: new Map(), edges: [], images: new Set(), native: [], nativeCount: 0,
      decls: 0, n: 0, refs: null, gen: null, genSig: '', hasImports: false, src: null
    };
  }
  function noteUses(ir, v, role) {
    if (v.indexOf('var(') < 0) return;
    VAR_RE.lastIndex = 0;
    let m;
    while ((m = VAR_RE.exec(v))) {
      let s = ir.uses.get(m[1]);
      if (!s) ir.uses.set(m[1], (s = new Set()));
      s.add(role);
    }
  }
  function noteDef(ir, name, v) {
    if (v.indexOf('var(') < 0) return;
    VAR_RE.lastIndex = 0;
    let m;
    while ((m = VAR_RE.exec(v))) ir.edges.push([name, m[1]]);
  }

  function collectDecls(style, ir, base) {
    let out = null, short = null;
    for (let i = 0; i < style.length; i++) {
      const p = style[i];
      if (p.charCodeAt(0) === 45 && p.charCodeAt(1) === 45) {
        const v = style.getPropertyValue(p);
        if (!v || !maybeColorish(v)) continue;
        (out || (out = [])).push({ p, v, i: style.getPropertyPriority(p) === 'important', r: 'def' });
        noteDef(ir, p, v);
        if (/gradient\(|url\(|image-set\(/i.test(v)) ir.images.add(p);
        continue;
      }
      const role = ROLE[p];
      if (!role) continue;
      const v = style.getPropertyValue(p);
      if (v === '') { (short || (short = new Set())).add(family(p)); continue; }
      (out || (out = [])).push({ p, v: p === 'background-image' ? resolveUrls(v, base) : v, i: style.getPropertyPriority(p) === 'important', r: role });
      noteUses(ir, v, role);
    }
    if (short) {
      for (const fam of short) {
        for (const [sh, role] of SHORTS[fam] || []) {
          const v = style.getPropertyValue(sh);
          if (!v || v.indexOf('var(') < 0) continue;
          (out || (out = [])).push({ p: sh, v: resolveUrls(v, base), i: style.getPropertyPriority(sh) === 'important', r: role, sh: true });
          noteUses(ir, v, role);
        }
      }
    }
    if (out) ir.decls += out.length;
    return out;
  }

  const has = (name) => typeof globalThis[name] === 'function';
  const T = {
    style: globalThis.CSSStyleRule, imp: globalThis.CSSImportRule, media: globalThis.CSSMediaRule,
    supports: globalThis.CSSSupportsRule, kf: globalThis.CSSKeyframesRule,
    layer: has('CSSLayerBlockRule') ? globalThis.CSSLayerBlockRule : null,
    nested: has('CSSNestedDeclarations') ? globalThis.CSSNestedDeclarations : null,
    starting: has('CSSStartingStyleRule') ? globalThis.CSSStartingStyleRule : null
  };

  function headOf(rule) {
    const t = rule.cssText;
    const k = t.indexOf('{');
    return k > 0 ? t.slice(0, k).trim() : null;
  }

  // ------------------------------------------ native dark-mode detection
  const DARK_FEATURE = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi;
  function darkMedia(mediaText) {
    if (!mediaText || mediaText.indexOf('prefers-color-scheme') < 0) return null;
    const keep = mediaText.split(',').map((m) => m.trim())
      .filter((m) => /prefers-color-scheme\s*:\s*dark/i.test(m) && !/^not\b/i.test(m));
    if (!keep.length) return null;
    // "(prefers-color-scheme: dark)" → an always-true feature, keeping any other conditions.
    return keep.map((m) => m.replace(DARK_FEATURE, '(min-width: 0px)')).join(', ');
  }

  function cssTextOf(rules, base) {
    let s = '';
    for (let i = 0; i < rules.length; i++) s += rules[i].cssText + '\n';
    return resolveUrls(s, base);
  }

  // Declarations in a rule list, nested ones included. A site's whole dark
  // theme can live in one :root rule that only sets numbers (--l: 9%).
  function countRules(rules) {
    let n = 0;
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i];
      if (r.style) n += r.style.length;
      if (r.cssRules) n += countRules(r.cssRules);
    }
    return n;
  }

  function buildRules(rules, ir, ctx) {
    const out = [];
    for (let i = 0; i < rules.length; i++) {
      let n = null;
      try { n = buildRule(rules[i], ir, ctx); } catch (_) { n = null; }
      if (n) out.push(n);
    }
    return out;
  }

  function buildRule(rule, ir, ctx) {
    const base = ir.base;
    if (T.style && rule instanceof T.style) {
      const d = collectDecls(rule.style, ir, base);
      const k = rule.cssRules && rule.cssRules.length ? buildRules(rule.cssRules, ir, { wrap: null, dark: true }) : null;
      if (!d && !(k && k.length)) return null;
      return { t: 'r', s: rule.selectorText, d, k: k && k.length ? k : null };
    }
    if (T.nested && rule instanceof T.nested) {
      const d = collectDecls(rule.style, ir, base);
      return d ? { t: 'd', d } : null;
    }
    if (T.imp && rule instanceof T.imp) {
      let sheetRules = null;
      try { sheetRules = rule.styleSheet && rule.styleSheet.cssRules; } catch (_) { sheetRules = null; }
      const media = rule.media && rule.media.mediaText;
      const layer = 'layerName' in rule ? rule.layerName : null;
      if (sheetRules) {
        let k = buildRules(sheetRules, ir, ctx);
        if (layer) k = [{ t: 'g', h: `@layer ${layer}`, k }];
        return k.length ? { t: 'g', h: media && media !== 'all' ? `@media ${media}` : null, k } : null;
      }
      let href = rule.href;
      try { href = new URL(rule.href, base).href; } catch (_) { /* keep */ }
      ir.hasImports = true;
      return { t: 'x', href, media, layer };
    }
    if (T.media && rule instanceof T.media) {
      const mt = rule.media.mediaText;
      const k = buildRules(rule.cssRules, ir, { wrap: ctx.wrap, dark: ctx.dark });
      if (!ctx.dark) {
        const dm = darkMedia(mt);
        if (dm) {
          const inner = `@media ${dm}{${cssTextOf(rule.cssRules, base)}}`;
          ir.native.push(wrapWith(ctx.wrap, inner));
          ir.nativeCount += countRules(rule.cssRules);
        }
      }
      return k.length ? { t: 'g', h: `@media ${mt}`, k } : null;
    }
    if (T.supports && rule instanceof T.supports) {
      const h = `@supports ${rule.conditionText}`;
      const k = buildRules(rule.cssRules, ir, { wrap: ctx.wrap ? [...ctx.wrap, h] : [h], dark: ctx.dark });
      return k.length ? { t: 'g', h, k } : null;
    }
    if (T.layer && rule instanceof T.layer) {
      // Re-entering a named layer keeps the page's layer order; anonymous layers
      // cannot be re-entered, so their overrides go unlayered.
      const h = rule.name ? `@layer ${rule.name}` : null;
      const k = buildRules(rule.cssRules, ir, { wrap: h ? (ctx.wrap ? [...ctx.wrap, h] : [h]) : ctx.wrap, dark: ctx.dark });
      return k.length ? { t: 'g', h, k } : null;
    }
    if (T.kf && rule instanceof T.kf) {
      const frames = [];
      let colored = false;
      for (let i = 0; i < rule.cssRules.length; i++) {
        const fr = rule.cssRules[i];
        const st = fr.style;
        const d = [];
        for (let j = 0; j < st.length; j++) {
          const p = st[j];
          const role = ROLE[p] || null;
          const v = st.getPropertyValue(p);
          if (role) { colored = true; noteUses(ir, v, role); }
          d.push({ p, v, r: role, i: false });
        }
        frames.push({ key: fr.keyText, d });
      }
      return colored ? { t: 'k', name: rule.name, f: frames } : null;
    }
    if (rule.cssRules && rule.cssRules.length) {
      // @container, @scope, @starting-style and any future grouping rule.
      const h = headOf(rule);
      if (!h || /^@(font-|counter-style|property|page|namespace|font-palette-values|view-transition|position-try)/i.test(h)) return null;
      const k = buildRules(rule.cssRules, ir, { wrap: ctx.wrap ? [...ctx.wrap, h] : [h], dark: ctx.dark });
      return k.length ? { t: 'g', h, k } : null;
    }
    return null;
  }

  function wrapWith(wrap, inner) {
    if (!wrap) return inner;
    let s = inner;
    for (let i = wrap.length - 1; i >= 0; i--) s = `${wrap[i]}{${s}}`;
    return s;
  }

  // Build or extend the IR for a rule list. `from` lets CSS-in-JS sheets that
  // only append rules be processed incrementally.
  function buildSheet(ir, rules, from) {
    const k = buildRules(from ? Array.prototype.slice.call(rules, from) : rules, ir, { wrap: null, dark: false });
    if (from) ir.nodes.push(...k); else ir.nodes = k;
    ir.n = rules.length;
    ir.refs = Array.prototype.slice.call(rules);
    ir.ver++;
    ir.gen = null;
    return ir;
  }

  // ------------------------------------------------------ var typing
  function fnv(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }

  // Which roles each custom property is used for, across the whole frame,
  // following var-to-var chains (--a: var(--b) means --b serves --a's roles).
  function computeVarTypes(irs) {
    const types = new Map();
    const edges = new Map();
    const images = new Set();
    for (const ir of irs) {
      for (const n of ir.images) images.add(n);
      for (const [name, roles] of ir.uses) {
        let s = types.get(name);
        if (!s) types.set(name, (s = new Set()));
        for (const r of roles) s.add(r);
      }
      for (const [a, b] of ir.edges) {
        let l = edges.get(a);
        if (!l) edges.set(a, (l = new Set()));
        l.add(b);
      }
    }
    for (let guard = 0, changed = true; changed && guard < 25; guard++) {
      changed = false;
      for (const [a, list] of edges) {
        const ta = types.get(a);
        if (!ta || !ta.size) continue;
        for (const b of list) {
          let tb = types.get(b);
          if (!tb) types.set(b, (tb = new Set()));
          for (const r of ta) if (!tb.has(r)) { tb.add(r); changed = true; }
        }
      }
    }
    const out = new Map();
    const parts = [];
    for (const [n, s] of types) {
      if (!s.size) continue;
      const arr = [...s].sort();
      out.set(n, arr);
      parts.push(n + ':' + arr.join(''));
    }
    parts.sort();
    IMAGE_VARS = images;
    return { types: out, sig: fnv(parts.join('|') + '#' + [...images].sort().join(',')) };
  }

  // --------------------------------------------------------- generation
  function genDecls(decls, types, forceImportant) {
    if (!decls) return '';
    let s = '';
    for (const d of decls) {
      const imp = d.i || forceImportant ? '!important' : '';
      if (d.r === 'def') {
        const roles = types.get(d.p);
        if (!roles) continue;
        for (const role of roles) {
          const v = rewriteDef(d.v, role);
          if (v !== null && safe(v)) s += `${typed(d.p, role)}:${v}${imp};`;
        }
      } else {
        let p = d.p, v = d.v;
        if (d.sh) { const x = shorthandColor(p, v); if (x) { p = x.prop; v = x.value; } }
        const out = rewriteValue(v, d.r);
        if (safe(out)) s += `${p}:${out}${imp};`;
      }
    }
    return s;
  }

  function genNodes(nodes, types, resolve, seen) {
    let s = '';
    for (const n of nodes) s += genNode(n, types, resolve, seen);
    return s;
  }
  function genNode(n, types, resolve, seen) {
    switch (n.t) {
      case 'r': {
        const body = genDecls(n.d, types, false) + (n.k ? genNodes(n.k, types, resolve, seen) : '');
        return body ? `${n.s}{${body}}` : '';
      }
      case 'd':
        return genDecls(n.d, types, false);
      case 'g': {
        const body = genNodes(n.k, types, resolve, seen);
        return body ? (n.h ? `${n.h}{${body}}` : body) : '';
      }
      case 'k': {
        let s = '';
        for (const f of n.f) {
          let body = '';
          for (const d of f.d) {
            const v = d.r ? rewriteValue(d.v, d.r) : d.v;
            if (safe(v)) body += `${d.p}:${v};`;
          }
          s += `${f.key}{${body}}`;
        }
        return `@keyframes ${n.name}{${s}}`;
      }
      case 'x': {
        // @import cycles (a.css → b.css → a.css) are cut by tracking the path.
        if (!seen) seen = new Set();
        if (seen.has(n.href) || seen.size > 16) return '';
        const sub = resolve && resolve(n.href);
        if (!sub) return '';
        seen.add(n.href);
        let body;
        try { body = genNodes(sub.nodes, types, resolve, seen); } finally { seen.delete(n.href); }
        if (!body) return '';
        if (n.layer) body = `@layer ${n.layer}{${body}}`;
        if (n.media && n.media !== 'all') body = `@media ${n.media}{${body}}`;
        return body;
      }
    }
    return '';
  }

  // Adaptive overrides for one sheet (cached until var types or settings change).
  function genIR(ir, types, sig, resolve) {
    if (sig && !ir.hasImports && ir.gen !== null && ir.genSig === sig) return ir.gen;
    const s = genNodes(ir.nodes, types, resolve, null);
    if (sig) { ir.gen = s; ir.genSig = sig; }
    return s;
  }

  // The site's own dark theme, made active regardless of the OS setting.
  function genNative(ir, sheetMedia, resolve, seen) {
    const dm = darkMedia(sheetMedia);
    if (dm && ir.src) {
      try { return `@media ${dm}{${cssTextOf(ir.src.cssRules, ir.base)}}`; } catch (_) { return ''; }
    }
    let s = ir.native.join('');
    if (ir.hasImports && resolve) {
      if (!seen) seen = new Set();
      for (const n of ir.nodes) {
        if (n.t !== 'x' || seen.has(n.href) || seen.size > 16) continue;
        const sub = resolve(n.href);
        if (!sub) continue;
        seen.add(n.href);
        try { s += genNative(sub, n.media, resolve, seen); } finally { seen.delete(n.href); }
      }
    }
    return s;
  }
  function nativeWeight(ir, sheetMedia) {
    return darkMedia(sheetMedia) ? 50 : ir.nativeCount;
  }

  function clearCaches() { rwCache.clear(); }

  ADM.css = {
    clearCaches, ROLE, newIR, buildSheet, collectDecls, genDecls, genIR, genNative, nativeWeight, computeVarTypes,
    rewriteValue, rewriteDef, resolveUrls, darkMedia, typed, fnv
  };
})();
