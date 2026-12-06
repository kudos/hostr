#!/usr/bin/env bash
# Run the bundled archive tool on storage-01, where the uploads and RustFS
# live, from any machine that can SSH there:
#
#   tools/remote.sh create someone@example.com --dry-run
#   tools/remote.sh list
#
# `make deploy-tools` copies dist/*.mjs to $ARCHIVE_DIR first.
set -euo pipefail

HOST="${ARCHIVE_HOST:-admin@storage-01.balally.cloud}"
DIR="${ARCHIVE_DIR:-/data/service-storage/hostr/archive}"
PUBLIC_URL="${ARCHIVE_PUBLIC_URL:-https://download.hostr.co/archive}"

# Quote every argument for the remote shell.
args=$(printf ' %q' "$@")

# s3.env holds the hostr-archiver RustFS credentials (mode 600).
exec ssh -t "$HOST" "cd $(printf %q "$DIR") && set -a && . ./s3.env && set +a && \
  HOSTR_INDEX=\$PWD/hostr-index.sqlite \
  UPLOAD_STORAGE_PATH=/data/service-storage/hostr/uploads \
  ARCHIVE_PUBLIC_URL=$(printf %q "$PUBLIC_URL") \
  nix shell nixpkgs#nodejs_24 -c node archive.mjs${args}"
