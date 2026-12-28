#!/usr/bin/env bash
# Check every route of the closure site behaves: run against
# https://archive.hostr.co while testing and https://hostr.co after go-live.
#
#   tools/check-site.sh https://hostr.co ["<archive link>"]
set -uo pipefail
BASE="${1:?usage: check-site.sh <base-url> [archive-link]}"
ARCHIVE="${2:-}"
fails=0

check() { # <description> <path or url> <want status> <want content-type prefix> [grep pattern]
  local url="$2"; [[ "$url" == http* ]] || url="$BASE$2"
  local out status type body
  body=$(mktemp)
  out=$(curl -s -o "$body" -w '%{http_code} %{content_type}' "$url")
  status=${out%% *}; type=${out#* }
  if [[ "$status" != "$3" || "$type" != "$4"* ]] || { [[ -n "${5:-}" ]] && ! grep -aq -- "$5" "$body"; }; then
    echo "FAIL $1: $url -> $status $type (want $3 $4${5:+ containing \"$5\"})"
    fails=$((fails + 1))
  else
    echo "ok   $1: $status $type"
  fi
  rm -f "$body"
}

check 'home page'                 /                              200 text/html        'Hostr has closed'
check 'unknown path'              /definitely-not-here          404 text/html        'This link no longer works'
check 'old file landing page'     /aB3dE5Fg                     404 text/html        'This link no longer works'
check 'old download link'         /file/aB3dE5Fg/report.pdf     404 text/html        'This link no longer works'
check 'old app page'              /signin                       404 text/html        'This link no longer works'
check 'hotlinked image'           /file/aB3dE5Fg/cat.JPG        404 image/png
check 'hotlinked thumbnail'       /file/970/aB3dE5Fg/cat.png    404 image/png
check 'API'                       /api/file                     404 application/json '"code":604'
check 'API root'                  /api                          404 application/json '"code":604'
check 'stylesheet'                /assets/style.css             200 text/css
check 'font'                      /assets/fonts/lato-300.woff2  200 font/woff2
check 'favicon'                   /favicon.ico                  200 image/
check 'robots.txt'                /robots.txt                   200 text/plain
check 'missing asset'             /assets/nope.css              404 text/html
check 'old archive link'          '/archive/x/x.zip?a=1'        302 text/html
# The archive bucket is private, so RustFS can only say 403 for these.
check 'unknown archive'           https://download.hostr.co/archive/00000000000000000000000000000000/x.zip 403 text/html 'This link no longer works'

for path in '//' '/?list-type=2' '/assets/' '/%2F'; do
  if curl -s "$BASE$path" | grep -q ListBucketResult; then
    echo "FAIL bucket listing exposed at $path"; fails=$((fails + 1))
  else
    echo "ok   no bucket listing at $path"
  fi
done

if [[ -n "$ARCHIVE" ]]; then
  check 'archive download'        "$ARCHIVE"                    200 application/zip
  ranged=$(curl -s -o /dev/null -w '%{http_code}' -r 0-99 "$ARCHIVE")
  if [[ "$ranged" == 206 ]]; then echo 'ok   archive resumes (range request): 206'
  else echo "FAIL archive resumes (range request): $ranged (want 206)"; fails=$((fails + 1)); fi
  # Flip the signature's first hex digit: well-formed, but wrong.
  sig=${ARCHIVE#*X-Amz-Signature=}
  [[ ${sig:0:1} == 0 ]] && flip=1 || flip=0
  check 'tampered archive link'   "${ARCHIVE/X-Amz-Signature=${sig:0:1}/X-Amz-Signature=$flip}" 403 text/html 'This link no longer works'
fi

echo
[[ $fails == 0 ]] && echo 'All checks passed.' || { echo "$fails check(s) failed."; exit 1; }
