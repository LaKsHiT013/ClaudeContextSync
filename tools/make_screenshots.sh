#!/bin/bash
# Renders the real popup with demo data into 1280x800 store screenshots.
#   bash tools/make_screenshots.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
SRC="$ROOT/store/screenshots/src"
OUT="$ROOT/store/screenshots"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"

# Build popup-demo.html: the real popup.html with the chrome.* stub loaded first.
python3 - "$ROOT" <<'EOF'
import sys, re
root = sys.argv[1]
html = open(f'{root}/popup/popup.html').read()
html = html.replace('href="popup.css"', 'href="../../../popup/popup.css"')
html = html.replace('src="../src/', 'src="../../../src/').replace('src="popup.js"', 'src="../../../popup/popup.js"')
html = html.replace('<script', '<script src="chrome-stub.js"></script>\n  <script', 1)
html = html.replace('<body>', '<body style="width:auto">', 1)
open(f'{root}/store/screenshots/src/popup-demo.html', 'w').write(html)
EOF

PROFILE="$(mktemp -d)"
trap 'rm -rf "$PROFILE"' EXIT
n=1
for mode in linked long new catchup; do
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --no-first-run \
    --user-data-dir="$PROFILE/$mode" --allow-file-access-from-files \
    --window-size=1280,800 --virtual-time-budget=4000 \
    --screenshot="$OUT/screenshot-$n-$mode.png" \
    "file://$SRC/frame.html?mode=$mode" >/dev/null 2>&1 &
  pids[n]=$!
  n=$((n + 1))
done
for pid in "${pids[@]}"; do wait "$pid"; done
rm -f "$SRC/popup-demo.html"
ls "$OUT"/*.png
