// Adaptive Dark Mode — element-level helpers.
// Inline styles and legacy color attributes, the effective background behind
// an element, the WCAG contrast check, raised-surface detection and dark
// icon/logo detection. Pure functions over the DOM; main.js decides when.
(() => {
  'use strict';
  const ADM = globalThis.ADM;
  const Cl = ADM.color, CSS = ADM.css;

  const INLINE_SEL = '[style],[bgcolor],font[color],body[text]';

  // ------------------------------------------------- inline + legacy
  function legacyColor(v) {
    v = (v || '').trim();
    return /^[0-9a-f]{6}$/i.test(v) || /^[0-9a-f]{3}$/i.test(v) ? '#' + v : v;
  }
  function legacySig(el) {
    let s = '';
    const bg = el.getAttribute('bgcolor');
    if (bg) s += 'b' + bg;
    if (el.localName === 'font') { const c = el.getAttribute('color'); if (c) s += 'c' + c; }
    if (el.localName === 'body') { const t = el.getAttribute('text'); if (t) s += 't' + t; }
    return s;
  }
  function legacyDecls(el) {
    const d = [];
    const bg = el.getAttribute('bgcolor');
    if (bg) d.push({ p: 'background-color', v: legacyColor(bg), i: false, r: 'bg' });
    if (el.localName === 'font' && el.getAttribute('color')) d.push({ p: 'color', v: legacyColor(el.getAttribute('color')), i: false, r: 'fg' });
    if (el.localName === 'body' && el.getAttribute('text')) d.push({ p: 'color', v: legacyColor(el.getAttribute('text')), i: false, r: 'fg' });
    return d.length ? d : null;
  }

  // Elements with identical style attributes share one generated rule.
  class Inline {
    constructor(base) {
      this.ir = CSS.newIR(base);
      this.bySig = new Map();
      this.byId = [null];
    }
    idFor(el) {
      const st = el.getAttribute('style') || '';
      const lg = legacySig(el);
      if (!st && !lg) return 0;
      const sig = st + '\u0001' + lg;
      let id = this.bySig.get(sig);
      if (id !== undefined) return id;
      const decls = st && el.style ? CSS.collectDecls(el.style, this.ir, this.ir.base) : null;
      const legacy = lg ? legacyDecls(el) : null;
      if (!decls && !legacy) id = 0;
      else { id = this.byId.length; this.byId.push({ decls, legacy }); }
      if (this.bySig.size > 30000) this.bySig.clear();
      this.bySig.set(sig, id);
      return id;
    }
  }

  // ----------------------------------------------- effective background
  class Memo {
    constructor(canvas) {
      this.canvas = canvas;
      this.bg = new Map();
      this.cs = new Map();
    }
    style(el) {
      let s = this.cs.get(el);
      if (!s) { s = getComputedStyle(el); this.cs.set(el, s); }
      return s;
    }
  }
  const parentOf = (el) => el.parentElement || (el.parentNode && el.parentNode.host) || null;

  function gradientAvg(img) {
    const m = img.match(/rgba?\([^)]*\)/g);
    if (!m) return null;
    let r = 0, g = 0, b = 0, a = 0, n = 0;
    for (const t of m) {
      const c = Cl.parse(t);
      if (!c) continue;
      r += c.r; g += c.g; b += c.b; a += c.a; n++;
    }
    return n ? { r: r / n, g: g / n, b: b / n, a: a / n } : null;
  }

  // What color is actually behind this element? Walks up through ancestors
  // (and out of shadow roots), compositing translucent layers. `img: true`
  // means the backdrop is a picture we can't measure.
  function effBg(el, memo) {
    const hit = memo.bg.get(el);
    if (hit) return hit;
    const cs = memo.style(el);
    const parent = parentOf(el);
    const below = () => (parent ? effBg(parent, memo) : { c: memo.canvas, img: false });
    const own = Cl.parse(cs.backgroundColor);
    const image = cs.backgroundImage;
    let res;
    if (image && image !== 'none' && image.indexOf('url(') >= 0 && image.indexOf('gradient') < 0 && (!own || own.a < 0.5)) {
      res = { c: below().c, img: true };
    } else if (image && image.indexOf('gradient') >= 0) {
      const avg = gradientAvg(image);
      const b0 = below();
      let c = own && own.a > 0 ? Cl.over(own, b0.c) : b0.c;
      if (avg) c = Cl.over(avg, c);
      res = { c, img: false };
    } else if (own && own.a >= 0.999) {
      res = { c: own, img: false };
    } else if (own && own.a > 0.01) {
      const b0 = below();
      res = { c: Cl.over(own, b0.c), img: b0.img && own.a < 0.5 };
    } else {
      res = below();
    }
    memo.bg.set(el, res);
    return res;
  }

  // ---------------------------------------------------- contrast check
  // Returns the color the element's text should be, or null if it's fine.
  function auditDecision(el, memo, P) {
    const cs = memo.style(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return null;
    const fg = Cl.parse(cs.color);
    if (!fg || fg.a < 0.05) return null;
    const fill = cs.webkitTextFillColor;
    if (fill && fill !== cs.color) {
      const f = Cl.parse(fill);
      if (!f || f.a < 0.05) return null; // gradient / clipped text
    }
    const bg = effBg(el, memo);
    if (bg.img) {
      // Text sitting on a photo: the photo is unchanged, so its original color
      // (chosen by the designer for that photo) is the readable one.
      const orig = Cl.original(cs.color);
      return orig ? Cl.parse(orig) : null;
    }
    const size = parseFloat(cs.fontSize) || 16;
    const weight = parseInt(cs.fontWeight, 10) || 400;
    const large = size >= 24 || (size >= 18.66 && weight >= 700);
    const target = large ? P.large : P.target;
    const shown = Cl.over(fg, bg.c);
    if (Cl.contrast(Cl.lum(shown), Cl.lum(bg.c)) >= target - 0.02) return null;
    return Cl.adjustForContrast(shown, bg.c, target + 0.15);
  }

  // ---------------------------------------------------- raised surfaces
  function splitTop(s) {
    const out = [];
    let depth = 0, start = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      if (ch === 40) depth++;
      else if (ch === 41) depth--;
      else if (ch === 44 && depth === 0) { out.push(s.slice(start, i)); start = i + 1; }
    }
    out.push(s.slice(start));
    return out;
  }
  // Cards and menus with an outer drop shadow get a faint light overlay so
  // they read as raised, the way native dark themes show elevation.
  function liftDecision(el, cs) {
    const sh = cs.boxShadow;
    if (!sh || sh === 'none' || cs.backgroundImage !== 'none') return false;
    const own = Cl.parse(cs.backgroundColor);
    if (!own || own.a < 0.9 || Cl.lum(own) > 0.06) return false;
    let raised = false;
    for (const part of splitTop(sh)) {
      if (/\binset\b/.test(part)) continue;
      const col = part.match(/rgba?\([^)]*\)/);
      const c = col ? Cl.parse(col[0]) : null;
      if (c && c.a < 0.04) continue;
      const lens = part.replace(/rgba?\([^)]*\)/, '').match(/-?[\d.]+px/g) || [];
      const blur = parseFloat(lens[2] || '0'), spread = parseFloat(lens[3] || '0');
      if (blur >= 2 || spread > 0) { raised = true; break; }
    }
    if (!raised) return false;
    return el.offsetWidth >= 24 && el.offsetHeight >= 16;
  }

  // ------------------------------------------------- icons and logos
  // An inline <svg> painted only in near-black, on a dark backdrop, would
  // vanish; it gets inverted (hue preserved).
  const SHAPES = 'path,circle,rect,ellipse,polygon,polyline,line,text,use';
  function svgIsDarkIcon(svg, memo) {
    if (svg.querySelector('image,foreignObject')) return false;
    const shapes = svg.querySelectorAll(SHAPES);
    if (!shapes.length || shapes.length > 400) return false;
    let painted = 0;
    for (const s of shapes) {
      const cs = getComputedStyle(s);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
      for (const v of [cs.fill, cs.stroke]) {
        if (!v || v === 'none') continue;
        if (v.startsWith('url(')) return false;
        const c = Cl.parse(v);
        if (!c || c.a < 0.05) continue;
        if (Cl.lum(c) > 0.06) return false;
        painted++;
      }
    }
    if (!painted) return false;
    const bg = effBg(parentOf(svg) || svg, memo);
    return !bg.img && Cl.lum(bg.c) < 0.2;
  }

  // Downscaled RGBA pixels of a loaded <img>; throws if the image is cross-origin.
  function imagePixels(img) {
    const nw = img.naturalWidth, nh = img.naturalHeight;
    if (!nw || !nh) return null;
    const k = Math.min(1, 48 / Math.max(nw, nh));
    const w = Math.max(1, Math.round(nw * k)), h = Math.max(1, Math.round(nh * k));
    const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h).data;
  }

  // Safety net for colors the stylesheet rewrite couldn't reach (colors built
  // from separate hue/lightness variables, values set by scripts, etc.): any
  // surface that still renders light after adapting gets its color mapped here.
  function bgFallback(cs) {
    const c = Cl.parse(cs.backgroundColor);
    if (!c || c.a < 0.5) return null;
    if (Cl.toLch(c).L <= 0.66) return null;
    const t = Cl.parse(Cl.transform(Cl.fmt(c), 'bg') || '');
    return t ? { r: t.r, g: t.g, b: t.b, a: 1 } : null;
  }

  ADM.dom = { bgFallback, INLINE_SEL, Inline, Memo, effBg, auditDecision, liftDecision, svgIsDarkIcon, imagePixels, parentOf };
})();
