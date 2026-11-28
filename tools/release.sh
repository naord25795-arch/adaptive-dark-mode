#!/usr/bin/env bash
# Builds releases/<version>/ from src/:
#   adaptive-dark-mode-<version>/      unpacked copy: pick this folder in chrome://extensions → Load unpacked
#   adaptive-dark-mode-<version>.zip   the same files zipped, for sharing or the Chrome Web Store
# The version is "version" in src/manifest.json: bump it there before a new release.
# The manifest's "key" pins the extension ID, so loading a newer release folder replaces
# the old one and keeps its settings. Remove "key" before uploading to the Web Store.
# Checks before packing: the manifest is valid JSON, every file it names exists, every
# .js file parses. Never overwrites an existing release; --force rebuilds that version.
# Usage: bash tools/release.sh            build the version in src/manifest.json
#        bash tools/release.sh --force    rebuild it even if releases/<version>/ has a zip
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
VER="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' src/manifest.json | head -1)"
[ -n "$VER" ] || { echo "REFUSED: no \"version\" in src/manifest.json"; exit 2; }
DIR="releases/$VER"
ZIP="$ROOT/$DIR/adaptive-dark-mode-$VER.zip"
if [ -s "$ZIP" ] && [ "${1:-}" != "--force" ]; then
  echo "REFUSED: $DIR already has a build. Bump \"version\" in src/manifest.json, or pass --force to rebuild $VER."
  exit 3
fi

if command -v node >/dev/null 2>&1; then
  node -e '
    const fs = require("fs");
    let m;
    try { m = JSON.parse(fs.readFileSync("src/manifest.json", "utf8")); }
    catch (e) { console.error("REFUSED: src/manifest.json is not valid JSON: " + e.message); process.exit(4); }
    const named = [
      m.background && m.background.service_worker,
      m.action && m.action.default_popup,
      ...Object.values(m.icons || {}),
      ...Object.values((m.action && m.action.default_icon) || {}),
      ...(m.content_scripts || []).flatMap((c) => [...(c.js || []), ...(c.css || [])])
    ].filter(Boolean);
    const missing = named.filter((f) => !fs.existsSync("src/" + f));
    if (missing.length) { console.error("REFUSED: the manifest names missing files: " + missing.join(", ")); process.exit(4); }
  '
  while IFS= read -r f; do
    node --check "$f" || { echo "REFUSED: syntax error in $f"; exit 4; }
  done < <(find src -name '*.js' -not -path '*/node_modules/*')
else
  echo "note: node not found, skipped the manifest and syntax checks"
fi

grep -q "^## $VER " CHANGELOG.md 2>/dev/null || echo "note: CHANGELOG.md has no entry for $VER yet"

mkdir -p "$DIR"
# Build in a temp folder, then copy in: a half-written zip never lands in releases/.
# Files sit at the zip's root, as Chrome and the Web Store expect.
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
(cd src && zip -qrX "$TMP/build.zip" . -x '*.DS_Store')
cp "$TMP/build.zip" "$ZIP"
# The unpacked copy is made from the zip, so the two are always identical.
UNPACKED="$DIR/adaptive-dark-mode-$VER"
rm -rf "$UNPACKED"
mkdir -p "$UNPACKED"
unzip -q "$ZIP" -d "$UNPACKED"

if [ ! -f "$DIR/NOTES.md" ]; then
  cat > "$DIR/NOTES.md" <<EOF
# $VER: <one-line summary>

Built $(date '+%-d %b %Y'), not published.

## What changed

## Tested

## What to check on real sites
EOF
  echo "wrote $DIR/NOTES.md (template: fill it in)"
fi

echo "released $VER → $DIR (load $UNPACKED in Chrome)"
sha256sum "$ZIP" 2>/dev/null || shasum -a 256 "$ZIP"
