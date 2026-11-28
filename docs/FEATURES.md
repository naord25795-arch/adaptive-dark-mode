# Features (1.0.1)

What the extension does for the person using it, and every setting. How each part works is in docs/ENGINE.md; what must always hold is in docs/RULES.md.

## What happens on a page

The extension first decides whether the page needs it, then adapts it. The popup's status line says which of these happened.

| Mode | When | What the user sees | Popup status |
| --- | --- | --- | --- |
| Adaptive | A light page with no dark theme of its own | The page recolored dark, same layout and brand colors | "Adapted for Dark Mode" + counts |
| Native | The page has its own `prefers-color-scheme: dark` styles (at least 4 declarations), or declares `color-scheme: light dark`, and turns dark when they're switched on | The site's own dark theme, even while macOS is in Light mode | "Using this site's own dark theme" |
| Already dark | Most of the visible page is dark **and** the page itself is: its background, a full-page app shell, or dark sections covering most of it. A dark first screen on a light page (apple.com) doesn't count. | Nothing changes | "Already dark, left as designed" |
| Opt-out | The page declares `color-scheme: only light` (meta tag or `:root`) | Nothing changes | "This site asks to stay light" |
| Off for this site / everywhere | The user turned it off | Nothing changes | "Off for this site" / "Adaptive Dark Mode is off" |
| Waiting | "When: With system" and macOS is in Light mode | Nothing changes until macOS turns Dark | "Waiting for system Dark Mode" |

"Already dark" is checked once more after the page finishes loading: a dark splash screen in front of a light app doesn't count.

## In Adaptive mode

- **Recolored, not inverted.** Backgrounds go dark, text goes light, borders go to a visible mid-dark, all with the same hue. Brand-colored buttons stay recognizably brand-colored. Hover, focus and responsive styles keep working because the page's own selectors are reused.
- **Readable text, guaranteed.** Every text element is measured against what is actually behind it. Below 4.5:1 (3:1 for large text) it's nudged lighter or darker until it passes. With "Text contrast: High" the targets are 7:1 and 4.5:1.
- **Text on photos** keeps the color the designer chose for that photo, because the photo is unchanged.
- **Logos and icons.** Black-on-transparent PNG/SVG images and black inline SVG icons are inverted with their hue kept, so they show on the dark background. Colorful logos, photos and JPEGs are left alone.
- **Depth.** Cards and menus with a drop shadow get a faint light overlay so they read as raised. Dark shadows get deeper.
- **Safety net.** Any surface still rendering light after recoloring is darkened directly. This covers colors built from separate variables or set by scripts.
- **Inline styles and old HTML.** `style="…"` colors and legacy `bgcolor` / `<font color>` / `<body text>` are adapted too.
- **Everywhere on the page.** This includes cross-origin stylesheets, shadow DOM components, CSS-in-JS libraries and iframes, which follow the top page's site setting.
- **No flash.** It runs before the page paints, and color transitions are paused while the theme is applied.
- **Printing** uses the original light page.

## Settings (popup)

Settings sync with the Chrome profile (`chrome.storage.sync`); the per-site list stays on this computer (`chrome.storage.local`).

| Control | Values (default first) | Storage key | Notes |
| --- | --- | --- | --- |
| Main switch | on / off | `enabled` | Off everywhere |
| This site | on / off | `disabledSites` (local) | Hostname without `www.`. ⌥⇧D toggles it. Iframes follow the top page. |
| When | Always / With system | `schedule`: `always` / `system` | With system follows macOS Light/Dark live |
| Background | Dark / Dim / Black | `theme`: `dark` / `dim` / `black` | Dark ≈ #191919, Dim is a softer gray, Black is true black |
| Text contrast | Standard / High | `contrast`: `standard` / `high` | 4.5:1 / 7:1 targets |
| Prefer the site's own dark theme | on / off | `useSiteDark` | Off: always Adaptive, even on dark sites |
| Respect developer opt-out | on / off | `respectOptOut` | Off: adapts `only light` sites too |
| Dim bright images | off / on | `dimImages` | `brightness(.82) contrast(1.06)` on images that aren't inverted |

Changes apply live to open tabs, with no reload.

## Other

- **Keyboard shortcut:** ⌥⇧D (Alt+Shift+D) turns the current site on/off. Change it at `chrome://extensions/shortcuts`; the popup's "Change shortcut" opens that page.
- **Toolbar icon:** a half-light, half-dark circle; gray when the extension is off for the current tab's site.
- **Popup status details:** color rules rewritten, contrast fixes, logos inverted, surfaces lifted, for the current tab's top frame.
- **Install and update:** tabs already open are adapted right away. Loading a newer release replaces the old one and keeps settings (pinned extension ID).

## Not done (see docs/RULES.md, "Known gaps", and docs/ROADMAP.md)

Canvas-drawn content (for example the Google Docs page area), closed shadow roots, inline `!important` colors, `chrome://` pages, the Chrome Web Store and the PDF viewer.
