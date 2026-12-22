#!/bin/bash
# Runs tests/page.html in headless Chrome.
#   bash tools/test_page.sh
set -euo pipefail
cd "$(dirname "$0")/.."
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
PROFILE="$(mktemp -d)"
trap 'rm -rf "$PROFILE"' EXIT
run() { # query, name: both runs are independent, so they go side by side
  "$CHROME" --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE/$2" \
    --allow-file-access-from-files --virtual-time-budget=200000 --dump-dom "file://$PWD/tests/page.html$1" 2>/dev/null |
    sed -n '/<pre id="out">/,/<\/pre>/p' | sed 's/.*<pre id="out">//; s/<\/pre>.*//' >"$PROFILE/$2.txt"
}
run "" main & run "?continue" continue & wait
cat "$PROFILE/main.txt" "$PROFILE/continue.txt"
grep -q 'PAGE TESTS PASSED' "$PROFILE/main.txt" && grep -q 'PAGE TESTS PASSED' "$PROFILE/continue.txt"
