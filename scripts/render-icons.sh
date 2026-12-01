#!/usr/bin/env bash
# Render scripts/icon.svg to the PNG icons in public/ with headless Chrome:
#   npm run icons
# Outputs: public/apple-touch-icon.png (180, iOS home screen) and
# public/icons/icon-{192,512}.png (web app manifest).
set -euo pipefail
cd "$(dirname "$0")/.."
CHROME="${CHROME:-google-chrome}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
render() { # size output
  cat > "$work/icon.html" <<HTML
<!doctype html><html><head><style>
html,body{margin:0;padding:0;overflow:hidden;background:#0a5137}
svg{display:block;width:$1px;height:$1px}
</style></head><body>$(cat scripts/icon.svg)</body></html>
HTML
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --window-size="$1,$1" --screenshot="$2" "file://$work/icon.html" >/dev/null 2>&1
  echo "wrote $2 ($1x$1)"
}
mkdir -p public/icons
render 180 public/apple-touch-icon.png
render 192 public/icons/icon-192.png
render 512 public/icons/icon-512.png
