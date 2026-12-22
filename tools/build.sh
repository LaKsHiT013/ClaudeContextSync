#!/bin/bash
# Builds the Chrome Web Store upload: dist/contextsync-<version>.zip
# Only what the extension needs at runtime goes in (no tests, tools or store assets).
#   bash tools/build.sh
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=$(python3 -c "import json; print(json.load(open('manifest.json'))['version'])")
OUT="dist/contextsync-$VERSION.zip"

# Fail early if a file the manifest points to is missing.
python3 - <<'EOF'
import json, os, sys
m = json.load(open('manifest.json'))
files = [m['background']['service_worker']] + list(m['icons'].values()) + [m['action']['default_popup']] + list(m['action']['default_icon'].values())
for cs in m['content_scripts']:
    files += cs.get('js', []) + cs.get('css', [])
missing = [f for f in files if not os.path.isfile(f)]
if missing:
    sys.exit('missing files: ' + ', '.join(missing))
EOF

# Tests must pass before packaging.
if command -v node >/dev/null; then
  node tests/core.test.js >/dev/null
else
  cat src/core.js tests/core.test.js | osascript -l JavaScript - >/dev/null 2>&1
fi

mkdir -p dist
rm -f "$OUT"
zip -qr -X "$OUT" manifest.json icons popup src -x '*.DS_Store'
echo "built $OUT"
unzip -l "$OUT" | tail -n +4 | sed '$d' | sed '$d' | awk '{print "  " $4}'
