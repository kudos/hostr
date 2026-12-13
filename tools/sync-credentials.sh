#!/usr/bin/env bash
# Rewrite s3.env on storage-01 from the hostr-archive-secrets Secret, which the
# sm-operator keeps in step with Bitwarden. Run after changing the
# hostr-archiver credentials in Bitwarden.
set -euo pipefail

HOST="${ARCHIVE_HOST:-admin@storage-01.balally.cloud}"
DIR="${ARCHIVE_DIR:-/data/service-storage/hostr/archive}"

field() {
  kubectl -n hostr-archive get secret hostr-archive-secrets -o jsonpath="{.data.$1}" | base64 -d
}
id=$(field S3_ACCESS_KEY_ID)
key=$(field S3_SECRET_ACCESS_KEY)
[[ -n "$id" && -n "$key" ]] || { echo 'hostr-archive-secrets is missing a key' >&2; exit 1; }

# Sent over stdin so the values never appear in a command line.
printf 'export S3_ACCESS_KEY_ID=%q\nexport S3_SECRET_ACCESS_KEY=%q\n' "$id" "$key" |
  ssh "$HOST" "cd $(printf %q "$DIR") && umask 077 && cat > s3.env.new && mv s3.env.new s3.env"
echo "Updated $DIR/s3.env on ${HOST#*@}"
