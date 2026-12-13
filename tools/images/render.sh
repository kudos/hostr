#!/usr/bin/env bash
# Render the notice images from their HTML sources with headless Chromium,
# then quantise them (they are fetched by every hotlinked <img>).
#   gone.png  600x315  served in place of hotlinked images
#   og.png   1200x630  social preview (the same design at 2x)
# Needs chromium and pngquant, e.g. `nix shell nixpkgs#chromium nixpkgs#pngquant`.
set -euo pipefail
cd "$(dirname "$0")/../.."
shot() { # <source> <output> <scale>
  rm -f "$2"
  # Chromium exits non-zero over harmless D-Bus noise; judge by the output.
  chromium --headless=new --disable-gpu --hide-scrollbars --allow-file-access-from-files \
    --window-size=600,315 --force-device-scale-factor="$3" \
    --screenshot="$PWD/$2" "file://$PWD/$1" >/dev/null 2>&1 || true
  [ -s "$2" ] || { echo "failed to render $2" >&2; exit 1; }
  pngquant --force --skip-if-larger --quality=70-90 --output "$2" "$2" || true
  echo "wrote $2 ($(wc -c <"$2") bytes)"
}
shot tools/images/gone.html static/gone.png 1
shot tools/images/og.html static/assets/images/og.png 2
