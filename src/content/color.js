// Adaptive Dark Mode — color science.
// Parses CSS colors, converts to OKLab (a perceptual color space), and maps
// light-theme colors to dark-theme colors while preserving hue. Also loaded by
// the service worker, so it must not touch the DOM.
(() => {
  'use strict';
  const ADM = (globalThis.ADM = globalThis.ADM || {});

  // ---------------------------------------------------------------- parsing
  const NAMED = new Map();
  ('aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc ' +
   'bisque ffe4c4 black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a ' +
   'burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e coral ff7f50 ' +
   'cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b ' +
   'darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b ' +
   'darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 ' +
   'darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f ' +
   'darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 ' +
   'dimgrey 696969 dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 ' +
   'fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 ' +
   'green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c ' +
   'indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 ' +
   'lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff ' +
   'lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 ' +
   'lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 ' +
   'lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 ' +
   'linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd ' +
   'mediumorchid ba55d3 mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee ' +
   'mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 midnightblue 191970 ' +
   'mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 oldlace fdf5e6 ' +
   'olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa ' +
   'palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 ' +
   'peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 ' +
   'red ff0000 rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 ' +
   'seagreen 2e8b57 seashell fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd ' +
   'slategray 708090 slategrey 708090 snow fffafa springgreen 00ff7f steelblue 4682b4 tan d2b48c ' +
   'teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 ' +
   'white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32')
    .split(' ')
    .forEach((tok, i, arr) => {
      if (i % 2 === 0) {
        const h = arr[i + 1];
        NAMED.set(tok, { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 });
      }
    });

  // Values that are never rewritten: they either inherit, adapt by themselves
  // (system colors follow color-scheme: dark) or carry no color.
  const PASS = new Set([
    'transparent', 'currentcolor', 'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'none', 'auto',
    'canvas', 'canvastext', 'linktext', 'visitedtext', 'activetext', 'buttonface', 'buttontext',
    'buttonborder', 'field', 'fieldtext', 'highlight', 'highlighttext', 'selecteditem',
    'selecteditemtext', 'mark', 'marktext', 'graytext', 'accentcolor', 'accentcolortext',
    'activeborder', 'activecaption', 'appworkspace', 'background', 'buttonhighlight', 'buttonshadow',
    'captiontext', 'inactiveborder', 'inactivecaption', 'inactivecaptiontext', 'infobackground',
    'infotext', 'menu', 'menutext', 'scrollbar', 'threeddarkshadow', 'threedface', 'threedhighlight',
    'threedlightshadow', 'threedshadow', 'window', 'windowframe', 'windowtext'
  ]);

  function parseHex(h) {
    const n = h.length;
    if (!/^[0-9a-f]+$/.test(h) || (n !== 3 && n !== 4 && n !== 6 && n !== 8)) return null;
    if (n <= 4) {
      return {
        r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16),
        a: n === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1
      };
    }
    return {
      r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16),
      a: n === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
    };
  }

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function channel(t) {
    if (t === 'none') return 0;
    const v = parseFloat(t);
    if (Number.isNaN(v)) return NaN;
    return clamp(t.endsWith('%') ? v * 2.55 : v, 0, 255);
  }
  function alphaOf(t) {
    if (t === undefined) return 1;
    if (t === 'none') return 0;
    const v = parseFloat(t);
    if (Number.isNaN(v)) return NaN;
    return clamp(t.endsWith('%') ? v / 100 : v, 0, 1);
  }
  function hueOf(t) {
    if (t === 'none') return 0;
    const v = parseFloat(t);
    if (t.endsWith('rad')) return (v * 180) / Math.PI;
    if (t.endsWith('grad')) return v * 0.9;
    if (t.endsWith('turn')) return v * 360;
    return v;
  }
  function pct(t) {
    if (t === 'none') return 0;
    const v = parseFloat(t);
    return clamp(v / 100, 0, 1);
  }
  function hslToRgb(h, s, l) {
    h = (((h % 360) + 360) % 360) / 360;
    const k = (n) => (n + h * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255 };
  }

  function parseFn(fn, body) {
    if (/var\(|calc\(|env\(|attr\(|\bfrom\b/.test(body)) return null;
    const p = body.trim().split(/\s*[,/]\s*|\s+/).filter(Boolean);
    if (p.length < 3 || p.length > 4) return null;
    const a = alphaOf(p[3]);
    let c;
    if (fn === 'rgb' || fn === 'rgba') {
      c = { r: channel(p[0]), g: channel(p[1]), b: channel(p[2]) };
    } else {
      c = hslToRgb(hueOf(p[0]), pct(p[1]), pct(p[2]));
    }
    c.a = a;
    if ([c.r, c.g, c.b, c.a].some(Number.isNaN)) return null;
    return c;
  }

  // Modern color functions (oklch(), lab(), color(...)) are resolved by
  // painting a single pixel, which always yields sRGB.
  let px = null;
  function parseViaCanvas(s) {
    try {
      if (!px) px = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
      px.fillStyle = '#010203';
      px.fillStyle = s;
      if (px.fillStyle === '#010203') return null;
      px.clearRect(0, 0, 1, 1);
      px.fillRect(0, 0, 1, 1);
      const d = px.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    } catch (_) {
      return null;
    }
  }

  const parseCache = new Map();
  function parse(input) {
    if (!input) return null;
    const s = String(input).trim().toLowerCase();
    let c = parseCache.get(s);
    if (c !== undefined) return c;
    c = parseUncached(s);
    if (parseCache.size > 10000) parseCache.clear();
    parseCache.set(s, c);
    return c;
  }
  function parseUncached(s) {
    if (s[0] === '#') return parseHex(s.slice(1));
    if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    const named = NAMED.get(s);
    if (named) return { ...named };
    const m = /^(rgba?|hsla?)\((.*)\)$/.exec(s);
    if (m) return parseFn(m[1], m[2]);
    if (/^(hwb|lab|lch|oklab|oklch|color)\(/.test(s) && !/var\(|calc\(|\bfrom\b/.test(s)) return parseViaCanvas(s);
    return null;
  }

  // ------------------------------------------------------- color spaces
  const lin = (v) => {
    v /= 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const delin = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055) * 255;

  function toLab(c) {
    const r = lin(c.r), g = lin(c.g), b = lin(c.b);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
    ];
  }
  function labToRgb(L, A, B) {
    const l = Math.pow(L + 0.3963377774 * A + 0.2158037573 * B, 3);
    const m = Math.pow(L - 0.1055613458 * A - 0.0638541728 * B, 3);
    const s = Math.pow(L - 0.0894841775 * A - 1.291485548 * B, 3);
    return {
      r: delin(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
      g: delin(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
      b: delin(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
    };
  }
  const inGamut = (c) => c.r >= -0.5 && c.r <= 255.5 && c.g >= -0.5 && c.g <= 255.5 && c.b >= -0.5 && c.b <= 255.5;
  const fix = (c) => ({ r: clamp(Math.round(c.r), 0, 255), g: clamp(Math.round(c.g), 0, 255), b: clamp(Math.round(c.b), 0, 255) });

  // OKLCH → sRGB, reducing chroma (never lightness or hue) until it fits.
  function lchToRgb(L, C, h) {
    L = clamp(L, 0, 1);
    const ca = Math.cos(h), sa = Math.sin(h);
    let c = labToRgb(L, C * ca, C * sa);
    if (inGamut(c)) return fix(c);
    let lo = 0, hi = C;
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(labToRgb(L, mid * ca, mid * sa))) lo = mid; else hi = mid;
    }
    return fix(labToRgb(L, lo * ca, lo * sa));
  }
  function toLch(c) {
    const [L, A, B] = toLab(c);
    return { L, C: Math.hypot(A, B), h: Math.atan2(B, A) };
  }

  // WCAG 2.x relative luminance and contrast ratio.
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const contrast = (l1, l2) => (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  // Alpha-composite `top` over the opaque color `bottom`.
  const over = (top, bottom) => {
    const a = top.a === undefined ? 1 : top.a;
    return { r: top.r * a + bottom.r * (1 - a), g: top.g * a + bottom.g * (1 - a), b: top.b * a + bottom.b * (1 - a), a: 1 };
  };

  function fmt(c, a) {
    const r = clamp(Math.round(c.r), 0, 255), g = clamp(Math.round(c.g), 0, 255), b = clamp(Math.round(c.b), 0, 255);
    if (a === undefined || a >= 0.999) return `rgb(${r}, ${g}, ${b})`;
    return `rgba(${r}, ${g}, ${b}, ${Math.round(a * 1000) / 1000})`;
  }
  const hex2 = (v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  const toHex = (c) => hex2(c.r) + hex2(c.g) + hex2(c.b);

  // ------------------------------------------------------- the dark mapping
  // All lightness values are OKLab L (0 = black, 1 = white).
  const THEMES = {
    dark: { white: 0.215, darkScale: 1, border: 0.31 },
    dim: { white: 0.275, darkScale: 1, border: 0.36 },
    black: { white: 0.0, darkScale: 0.8, border: 0.26 }
  };
  const CONTRASTS = {
    standard: { fgBlack: 0.925, fgMax: 0.955, target: 4.5, large: 3 },
    high: { fgBlack: 0.975, fgMax: 0.985, target: 7, large: 4.5 }
  };
  let P = { ...THEMES.dark, ...CONTRASTS.standard };
  const tCache = new Map();
  const reverse = new Map(); // transformed text color → original text color

  function configure(settings) {
    const t = THEMES[settings && settings.theme] || THEMES.dark;
    const k = CONTRASTS[settings && settings.contrast] || CONTRASTS.standard;
    const next = { ...t, ...k };
    if (JSON.stringify(next) !== JSON.stringify(P)) {
      P = next;
      tCache.clear();
      reverse.clear();
    }
    return P;
  }

  // Vivid brand colors keep more of their identity instead of going muddy.
  function vivid(out, L, C, cap) {
    if (C > 0.08 && L > 0.35) {
      const w = Math.min(1, (C - 0.08) / 0.12) * 0.5;
      const target = Math.min(L, cap);
      if (target > out) out += (target - out) * w;
    }
    return out;
  }
  // Backgrounds: light → dark (white becomes the theme surface), dark stays dark.
  function bgL(L, C) {
    const out = L >= 0.5 ? P.white + (1 - L) * (0.5 - P.white) * 2 : L * P.darkScale;
    return vivid(out, L, C, 0.62);
  }
  // Text: dark → light. Text that is already light (e.g. on a colored button) stays light.
  // The pivot keeps the hierarchy: black > #666 > #999 in brightness after mapping.
  function fgL(L) {
    if (L >= 0.7) return 0.68 + ((L - 0.7) / 0.3) * (P.fgMax - 0.68);
    return P.fgBlack - (L / 0.7) * (P.fgBlack - 0.68);
  }
  // Borders: inverted into a visible mid-dark band.
  function bdL(L, C) {
    return vivid(P.border + (1 - L) * 0.34, L, C, 0.65);
  }

  function compute(str, role) {
    const s = str.trim().toLowerCase();
    if (PASS.has(s)) return null;
    const c = parse(s);
    if (!c || c.a === 0) return null;
    const { L, C, h } = toLch(c);
    let a = c.a, outL;
    switch (role) {
      case 'bg':
        // Faint black overlays (hover tints, zebra stripes) become faint white overlays.
        if (L < 0.3 && a <= 0.12) outL = 1 - L;
        else outL = bgL(L, C);
        break;
      case 'fg':
        outL = fgL(L);
        break;
      case 'bd':
        outL = bdL(L, C);
        break;
      case 'sh':
        // Rebalance shadows: dark shadows get deeper so raised layers still read.
        if (L < 0.5) { outL = L; a = Math.min(0.9, a * 1.6 + 0.03); }
        else outL = bdL(L, C);
        break;
      default:
        return null;
    }
    const out = fmt(lchToRgb(outL, C, h), a);
    if (role === 'fg') {
      if (reverse.size > 5000) reverse.clear();
      reverse.set(out, fmt(c, c.a));
    }
    return out;
  }

  // Transform a single color token for a role: 'bg' | 'fg' | 'bd' | 'sh'.
  // Returns null when the token is not a color or must be left alone.
  function transform(str, role) {
    const key = role + '\u0001' + str;
    let r = tCache.get(key);
    if (r !== undefined) return r;
    r = compute(str, role);
    if (tCache.size > 20000) tCache.clear();
    tCache.set(key, r);
    return r;
  }

  // Lightness-only search for the closest color that meets `target` contrast.
  function adjustForContrast(fg, bg, target) {
    const bl = lum(bg);
    const { L, C, h } = toLch(fg);
    const towardLight = contrast(1, bl) >= contrast(0, bl);
    let lo = towardLight ? L : 0, hi = towardLight ? 1 : L;
    const ok = (l) => contrast(lum(lchToRgb(l, C, h)), bl) >= target;
    if (!ok(towardLight ? 1 : 0)) return towardLight ? { r: 255, g: 255, b: 255 } : { r: 0, g: 0, b: 0 };
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) / 2;
      if (towardLight) { if (ok(mid)) hi = mid; else lo = mid; }
      else { if (ok(mid)) lo = mid; else hi = mid; }
    }
    return lchToRgb(towardLight ? hi : lo, C, h);
  }

  // Theme constants handy for the page engine.
  function surface() {
    return lchToRgb(P.white, 0, 0);
  }
  function textColor() {
    return lchToRgb(P.fgBlack, 0, 0);
  }
  function borderColor() {
    return lchToRgb(P.border, 0, 0);
  }

  // ----------------------------------------- logo / icon classification
  // Is this a dark, mostly-transparent graphic (a black logo or icon) that
  // would disappear on a dark background? Input is RGBA pixel data.
  function classifyPixels(data) {
    let transparent = 0, opaque = 0, sum = 0, bright = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 40) { transparent++; continue; }
      opaque++;
      const l = 0.2126 * lin(data[i]) + 0.7152 * lin(data[i + 1]) + 0.0722 * lin(data[i + 2]);
      sum += l;
      if (l > 0.35) bright++;
    }
    const total = transparent + opaque;
    if (!total || !opaque) return false;
    return transparent / total >= 0.15 && sum / opaque < 0.1 && bright / opaque < 0.08;
  }

  // Same question for SVG source text, without rendering it.
  function svgTextIsDark(text) {
    if (!text || text.length > 2e6) return false;
    if (/<image\b|<foreignObject\b/i.test(text)) return false;
    const paints = [];
    const re = /(?:^|[\s;"'{])(fill|stroke|stop-color)\s*[:=]\s*["']?\s*([^"';}\s>]+)/gi;
    let m;
    while ((m = re.exec(text)) && paints.length < 500) paints.push(m[2].toLowerCase());
    let colored = 0;
    for (const p of paints) {
      if (p === 'none' || p === 'transparent' || p.startsWith('url(')) continue;
      if (p === 'currentcolor' || p === 'black') { colored++; continue; }
      const c = parse(p);
      if (!c) continue;
      if (c.a < 0.05) continue;
      if (lum(c) > 0.07) return false;
      colored++;
    }
    // No paints at all means everything renders in the default fill: black.
    return colored > 0 || !paints.length;
  }

  ADM.color = {
    parse, transform, configure, fmt, toHex, lum, contrast, over, toLch, lchToRgb,
    adjustForContrast, surface, textColor, borderColor, classifyPixels, svgTextIsDark,
    isNamed: (w) => NAMED.has(w.toLowerCase()),
    isPass: (w) => PASS.has(w.toLowerCase()),
    original: (transformed) => reverse.get(transformed),
    params: () => P
  };
})();
