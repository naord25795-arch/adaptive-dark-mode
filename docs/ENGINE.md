# Engine

How the extension works, file by file, and why it works this way. Names refer to functions, constants and storage keys; find code with `grep -n "function name(" src/...`. Line numbers are never used.

## Files

| File | World | Role |
| --- | --- | --- |
| `src/manifest.json` | — | MV3. `storage`, `scripting`, `<all_urls>`. Two content-script entries at `document_start`, `all_frames`, `match_about_blank`, `match_origin_as_fallback`: `page-hooks.js` in the MAIN world, the other five in the isolated world, in this order: `shared/defaults.js`, `content/color.js`, `content/css-engine.js`, `content/dom-engine.js`, `content/main.js`. Command `toggle-site` (Alt+Shift+D). `key` pins the ID. |
| `src/shared/defaults.js` | all | `ADM_DEFAULTS` and `ADM_siteKey()` (lowercase hostname without `www.`). |
| `src/content/page-hooks.js` | page | Wraps `CSSStyleSheet` / `CSSGroupingRule` insert/delete/replace and the `adoptedStyleSheets` setters to dispatch `adm:css-change` on `document`. Wraps `attachShadow` to dispatch `adm:shadow` from new open shadow hosts. Reads and changes nothing. |
| `src/content/color.js` | isolated + worker | `ADM.color`: CSS color parsing, OKLab/OKLCH, the dark mapping, WCAG math, logo classification. No DOM, so the service worker loads it too. |
| `src/content/css-engine.js` | isolated | `ADM.css`: reads stylesheets into an IR and generates override CSS; custom-property typing; native dark-theme extraction. |
| `src/content/dom-engine.js` | isolated | `ADM.dom`: inline/legacy attributes, effective background, contrast decision, raised-surface lift, dark SVG detection, image pixels, light-surface safety net. |
| `src/content/main.js` | isolated | One engine per frame: lifecycle, site detection, stylesheet roots, mutation handling, idle passes, settings, status. |
| `src/background.js` | worker | Cross-origin CSS fetch, image classification, shortcut, toolbar icon, injection into open tabs on install/update. |
| `src/popup/*` | popup | Settings UI and the status line. `popup.html?tab=<id>` targets a given tab (debugging). |

## Lifecycle of a frame (`main.js`)

1. **Boot.** Sets `globalThis.__admCurrent` to this instance's token and dispatches `adm:instance`. An older instance in the same world, or one whose `chrome.runtime.id` is gone (after an update), sees the token change and calls `die()`. A page can't fake this, because the token lives in the isolated world. `loadSettings()` merges `ADM_DEFAULTS`, `storage.sync` and `disabledSites` from `storage.local`.
2. **`shouldRun()`**: `enabled`, the site not in `disabledSites` (iframes use the top site via `location.ancestorOrigins`), and `schedule` = `always` or macOS currently Dark. Otherwise the mode is `off` / `site-off` / `waiting` and nothing is touched.
3. **`startEngine()`**: `refreshTheme()`, then `installFallback()` (top frame only; a blunt dark sheet that stops a white flash until the head's stylesheets are read, dropped by `maybeDropFallback()` or after 2.5 s). Then `quiet(2500)` pauses transitions, `addRoot(document)` and `scanSubtree()` process what is already parsed, and `regen()` runs. Mode `pending`: overrides are already applied tentatively.
4. **`decide()`** at DOMContentLoaded waits up to 1.5 s for `<link>` stylesheets and cross-origin fetches, then calls `classify()`:
   - **Opt-out** (`isOptOut()`): `<meta name="color-scheme">` or the computed `:root` `color-scheme` (with our sheets disabled) contains `only` and `light` and not `dark`. Applies when `respectOptOut` is on.
   - **Already dark** (`pageLooksDark()` inside `withoutUs()`): 7 points of the viewport, each element's effective background composited down to the canvas, `pageCanvas()` (html, then body, then the color-scheme default). Dark = WCAG luminance < 0.1. At least 60% of the points must be dark, **and** the page's surface must be dark (`pageSurfaceDark()`, since 1.0.1). The surface is the first ancestor of a sampled element that is `<body>`/`<html>`, or spans ≥ 80% of the document's height and the viewport's width (an app shell like `#app`). It counts as dark when its effective background is dark, or when dark blocks ≥ 90% of its width cover ≥ 70% of the document height. The scan looks two levels into page-sized wrappers. So a dark first screen on a light page (apple.com's black tile on a white body) is not "already dark". Skipped when `useSiteDark` is off.
   - **Native**: if `nativeWeight()` ≥ 4 (declarations inside `@media (prefers-color-scheme: dark)`, or a whole `<link media=…dark>` sheet), or the page declares `dark` in its color-scheme, the mode becomes `native`. The site's dark rules are applied, and `pageLooksDark()` is measured again with our sheets on. Native is kept only if the page now really is dark.
   - Otherwise **adaptive**.
5. **`finalize()`**: `opt-out` and `already-dark` call `stopEngine()` (everything removed). `already-dark` gets `recheckLater()` once, 1.5 s after load. `adaptive` / `native` set `decided`, call `quiet(700)` and drop the fallback, queue idle work for every root, and, in adaptive, run `rescuePageSurfaces()` (html/body safety net, synchronous).
6. **Live changes**: `chrome.storage.onChanged` → `applySettings()`. Changing the theme or contrast clears every fix and redoes it. Changing `useSiteDark` / `respectOptOut` restarts the engine. A change to `dimImages` only re-renders. A macOS appearance change re-evaluates `schedule`.
7. **`stopEngine()`** removes every `data-adm-*` attribute and every sheet of ours from every root, then resets state.

## Stylesheets and roots

- A **root** is the document or an open shadow root (`class Root`). Each has three slots, applied at the very end of its `adoptedStyleSheets` in this order: `low` (`:root{color-scheme:dark}`, the top frame's `:where(html)` background/text, legacy-attribute rules in `:where()` so author rules beat them), `mid` (the generated overrides) and `high` (inline-style rules, contrast fixes, inversion, lift, dim). Then the `quiet` sheet while active, and the fallback (document only) while active. Adopted sheets come after every `<style>` and `<link>`, so an override with the page's own selector wins at equal specificity. `apply()` keeps them last when the page reassigns its own adopted sheets.
- Sheets are **shared and reference-counted** by text (`acquire()` / `release()`): 300 copies of one web component share one sheet, and a sheet is dropped when no root uses it.
- Everything generated is wrapped in `@media screen`.
- **Shadow roots** are found by `scanSubtree()` (new nodes), the `adm:shadow` signal (shadows attached later), and `regen()` drops roots whose host left the page.

## Generating overrides (`css-engine.js`)

1. **`irFor(sheet)`** (main.js) reads `sheet.cssRules`. If the sheet is cross-origin, `remoteIR()` asks the service worker for its text (`adm:fetch-css`), strips `@import`s into `x` nodes (`extractImports()`) and parses the rest in a constructed sheet. IRs are cached per sheet. A sheet that only grew at the end, as CSS-in-JS sheets do, is extended (`buildSheet(ir, rules, from)`). A dirty check compares rule object identities.
2. **`buildRule()`** keeps only color-related declarations (`ROLE`): `bg` = background-color/-image, `fg` = color, caret, text-fill/stroke, decoration, emphasis, `bd` = border/outline/column-rule colors, `sh` = box-/text-shadow. It also keeps custom properties that look like colors (`maybeColorish()`), and shorthands containing `var()` (marked `sh: true`). It mirrors `@media`, `@supports`, named `@layer`, `@container` / `@scope` / `@starting-style` (header from `cssText`), CSS nesting and nested declarations. `@keyframes` with colors are copied whole. `@import` is followed, cut on cycles by path tracking in `genNode()` / `genNative()`.
3. **Custom properties** (`computeVarTypes()`): every `var(--x)` used in a color property gives `--x` that role. `--a: var(--b)` passes `--a`'s roles to `--b`. Each definition gets typed copies `--adm-<role>-<name>` (`rewriteDef()`), including bare channel lists like `255, 255, 255` (Bootstrap) or `0 0% 100%` (shadcn). Uses become `var(--adm-<role>-x, var(--x))`, so the original is used when there is no typed copy. Variables holding gradients or images (`IMAGE_VARS`) are never turned into `background-color`.
4. **`rewriteValue()`** maps every color token for its role (`colorsIn()`). It handles Tailwind's `rgb(255 255 255 / var(--tw-bg-opacity))` (`varAlpha()`) and turns `var()` into typed vars. A shorthand with `var()` is reduced to its color longhand (`shorthandColor()`: `border: 3px solid var(--c)` → `border-color`), so a later page rule that sets `border-width: 0` still wins. Values failing `safe()` are dropped.
5. **`genIR()`** caches per IR on the signature (var types + theme + fetch epoch). `regen()` concatenates per root and wraps each sheet's part in its own `media`. Each sheet's part is generated in its own `try`, so one odd sheet can't take the others down.
6. **Native mode** uses `genNative()`: the `cssText` of every dark-scheme `@media` rule, with the media query rewritten to always match (`darkMedia()`: `(prefers-color-scheme: dark)` → `(min-width: 0px)`), and relative URLs resolved.

## The color mapping (`color.js`)

All in OKLab lightness L (0 = black, 1 = white); hue and chroma are kept, and chroma is reduced only to stay in sRGB (`lchToRgb()`).

| Role | Mapping | Notes |
| --- | --- | --- |
| `bg` | L ≥ 0.5: `white + (1−L)·(0.5−white)·2`; L < 0.5: `L·darkScale` | Light → dark, dark stays dark. Vivid colors (chroma > 0.08) blend up to 50% back toward min(L, 0.62) (`vivid()`). Faint black overlays (L < 0.3, alpha ≤ 0.12) become faint white overlays. |
| `fg` | L ≥ 0.7: `0.68 + (L−0.7)/0.3·(fgMax−0.68)`; else `fgBlack − L/0.7·(fgBlack−0.68)` | Black text is brightest, #666 above #999, light text stays light |
| `bd` | `border + (1−L)·0.34` | Visible mid-dark; vivid cap 0.65 |
| `sh` | L < 0.5: same L, alpha ×1.6 + 0.03 (max 0.9); else as `bd` | Shadows get deeper |

| Preset (`THEMES`, `CONTRASTS`) | white | darkScale | border | | fgBlack | fgMax | target / large |
| --- | --- | --- | --- | --- | --- | --- | --- |
| dark (default) | 0.215 (#191919) | 1 | 0.31 | standard | 0.925 | 0.955 | 4.5 / 3 |
| dim | 0.275 | 1 | 0.36 | high | 0.975 | 0.985 | 7 / 4.5 |
| black | 0 | 0.8 | 0.26 | | | | |

Every text transform is remembered (`original()`), so text on a photo can get its original color back.

## Element passes (`dom-engine.js`, run from `main.js`)

- **Inline styles and legacy attributes** (`inlineEl()`, synchronous on mutation so there's no flash). Elements with the same `style` + legacy attributes share an id in `data-adm-i`. Inline declarations become `[data-adm-i="n"]{…!important}` in `high`. Legacy `bgcolor` / `<font color>` / `<body text>` become `:where([data-adm-i="n"])` in `low`. An element whose style changes more than 4 times within 1.5 s (script animation) switches to `volatileColors()`: `data-adm-ib` / `data-adm-ic` with `attr()`, so no sheet is rebuilt. `pruneInline()` drops unused ids every ~10 s and resets past 4,000.
- **Idle passes** (`runIdle()`, `requestIdleCallback`, at most 400 targets per slice). These are deferred while a color transition is running (`colorTransitionsRunning()`, up to 12 × 200 ms), and `regen()` is flushed first. A TreeWalker visits elements and text, skipping scripts, `<svg>` insides and media. Each slice reads everything first, then writes attributes, so styles recalculate once.
  - **Contrast** (`auditDecision()`): computed `color` over `effBg()`. `effBg()` walks ancestors and out of shadow roots, compositing translucent layers. Gradients count as their average color; a `url()` background marks the backdrop as a picture. Below target → `adjustForContrast()` searches lightness only, with a 0.15 margin. The result is written as `data-adm-c="#rrggbb"`, applied by one static rule `[data-adm-c]{color:attr(data-adm-c type(<color>))!important}` (`TYPED_ATTR`, Chrome 133+); older Chrome gets one rule per color.
  - **Safety net** (`bgFallback()`): computed background with alpha ≥ 0.5 and L > 0.66 after recoloring → mapped color in `data-adm-b`. The memo is updated so descendants are measured against the new color.
  - **Lift** (`liftDecision()`): an outer shadow with blur ≥ 2 or spread > 0, an opaque dark background (luminance ≤ 0.06), no background image, at least 24×16 px → `data-adm-lift`. It gets an overlay of `rgba(255,255,255,.05)` (.075 on Black).
  - **Inline SVG** (`svgIsDarkIcon()`): at most 400 shapes, no `<image>` / `foreignObject` / `url()` paint, every painted fill/stroke at luminance ≤ 0.06, backdrop < 0.2 → `data-adm-inv` (`filter: invert(1) hue-rotate(180deg)`).
  - **Images** (`checkImage()`): not JPEG, rendered 8–640 × 8–400 px, ≤ 1.5 MP. Same-origin pixels are read in a canvas, downscaled to 48 px. Cross-origin ones go to the worker (`adm:analyze-image`). `classifyPixels()`: ≥ 15% transparent, opaque mean luminance < 0.1, < 8% bright pixels. SVG files use `svgTextIsDark()`.
- **Staying correct over time.** A change to `class`, `style`, `hidden` or a state attribute (`aria-selected/expanded/current/checked/pressed`, `data-state/active/selected`, `open`, `checked`, `selected`) calls `suspect()`. The element and up to 400 fixed descendants are re-measured without our attributes and re-fixed in one synchronous step (`runVerify()`), with no flicker. When a `mid` sheet changes after the decision (late CSS), `scheduleReaudit()` re-checks rescued and lifted elements and queues the roots again, at most every 2 s.

## Scheduling

- `scheduleRegen()`: `requestAnimationFrame` (runs before paint) plus a 150 ms timeout (background tabs get no frames).
- A 2-second interval, in visible tabs only, re-checks sheets for silent CSSOM edits, keeps our sheets last and prunes inline ids. It also notices when the extension was reloaded and calls `die()`.
- `status()` answers the popup (`adm:status`): mode, site, root count, and stats (declarations, inline ids, fixed, rescued, inverted, lifted, `regenMs`, `maxRegenMs`).

## Service worker (`background.js`)

- `fetchCss()` / `analyzeImage()`: rules in docs/RULES.md (rule 2). Caches up to 200 CSS / 500 image verdicts per worker lifetime. Images are decoded straight to a 48×48 thumbnail.
- `onInstalled`: merges defaults into `storage.sync` and moves an old `disabledSites` from sync to local. It also injects the content scripts into open http(s)/file tabs, so they work without a reload.
- `toggle-site` command and the on/off toolbar icon per tab (`refreshIcon()`).

## Storage and messages

| Where | Key | Shape |
| --- | --- | --- |
| `storage.sync` | `enabled`, `schedule`, `theme`, `contrast`, `dimImages`, `useSiteDark`, `respectOptOut` | see docs/FEATURES.md |
| `storage.local` | `disabledSites` | array of hostnames without `www.` |

| Message | From → to | Payload → reply |
| --- | --- | --- |
| `adm:fetch-css` | content → worker | `{url}` → `{ok, text, url}` |
| `adm:analyze-image` | content → worker | `{url}` → `{dark}` |
| `adm:status` | popup → content (frame 0) | — → `{mode, site, roots, stats}` |
| `adm:css-change`, `adm:shadow` | page hook → content (DOM events) | signal only |
| `adm:instance` | new instance → old (DOM event) | signal; the token is checked in the isolated world |

## Why it works this way

- **Recolor, don't invert.** A filter inversion breaks photos, hues and shadows. Recoloring each color in OKLab keeps hue and design. It is also what Safari's version does ("inverts luminosity and preserves hue").
- **Same selectors, same order, appended last.** The page's cascade (specificity, hover, breakpoints, layers) keeps working, instead of being flattened into per-element inline styles.
- **Typed variables instead of resolving them.** One variable can feed a background and a text color. Typed copies let each use get the right mapping, and `var(--x)` stays the fallback.
- **Native theme first.** A site's own dark design is better than any automatic one. It's used only after checking the page really turns dark.
- **Contrast is measured, not assumed.** Stylesheet rewriting can't know which text sits on which background. The idle check measures the real result and fixes it.
- **Attributes plus `attr()` for fixes.** Adding a fix never rebuilds a stylesheet, so there's no page-wide restyle. This took the heavy test page from 6.4 s to about 2 s of style work.
- **Constructed sheets in `adoptedStyleSheets`.** They come after every page stylesheet without inserting `<style>` elements into the page's DOM, and they work the same inside shadow roots.
- **Pinned ID.** Unpacked extensions are identified by their folder path. Without `key`, every release folder would be a new extension with fresh settings.
