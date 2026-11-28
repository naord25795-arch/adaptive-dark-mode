# Adaptive Dark Mode for Google Chrome

Dark mode for every website that keeps each site's design. Light pages are recolored in a perceptual color space (OKLab) instead of being inverted, so hues and brand colors survive, text is checked so it stays readable, and sites that already have a dark theme of their own are left alone.

## What it does

- **Adapts light pages**: backgrounds go dark, text goes light, borders and brand colors keep their hue. Hover, focus and responsive styles keep working.
- **Readable text**: every text element is measured against what is actually behind it and nudged until it reaches 4.5:1 (3:1 for large text). A "High" setting raises that to 7:1.
- **Respects sites**: uses a site's own dark theme when it has one, and leaves pages that are already dark, or that ask to stay light (`color-scheme: only light`), exactly as they are.
- **Logos and icons**: black logos and icons are inverted with their hue kept; photos and colorful images are untouched.
- **Control**: on or off per site with **Alt+Shift+D** or the toolbar popup, and it can follow macOS Dark Mode.

Full details: [docs/FEATURES.md](docs/FEATURES.md). How it works: [docs/ENGINE.md](docs/ENGINE.md).

## Install (developer mode)

1. Download or clone this repository.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `src/` folder.

## Tests

```
python3 tests/run_all.py
```

Loads the extension in Chromium and checks it on every page in `tests/fixtures/`. Needs Python Playwright and a Chromium that accepts `--load-extension`; see [docs/TESTS.md](docs/TESTS.md).

## Status

Version 1.0.1. Not yet published on the Chrome Web Store.
