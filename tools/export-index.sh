#!/usr/bin/env bash
# Snapshot the users and files tables from the hostr CNPG cluster into a
# SQLite index on storage-01, for archive.js. Run at go-live, after uploads
# have stopped and before the database is torn down. Also takes a full
# pg_dump alongside it, as the last copy of the database.
set -euo pipefail
cd "$(dirname "$0")/.."

HOST="${ARCHIVE_HOST:-admin@storage-01.balally.cloud}"
DIR="${ARCHIVE_DIR:-/data/service-storage/hostr/archive}"
NS="${HOSTR_NAMESPACE:-hostr}"
PORT=15432
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

work=$(mktemp -d)
chmod 700 "$work"
trap 'kill "${pf:-0}" 2>/dev/null || true; rm -rf "$work"' EXIT

kubectl -n "$NS" port-forward svc/postgres-cluster-r "$PORT":5432 >"$work/pf.log" 2>&1 &
pf=$!
for _ in $(seq 40); do grep -q Forwarding "$work/pf.log" && break; sleep 0.25; done

uri=$(kubectl -n "$NS" get secret postgres-cluster-app -o jsonpath='{.data.uri}' | base64 -d \
  | sed -E "s#@[^/]+/#@127.0.0.1:$PORT/#")

DATABASE_URL="$uri" node dist/export-index.mjs "$work/hostr-index.sqlite"

echo "dumping database…"
kubectl -n "$NS" exec postgres-cluster-1 -c postgres -- pg_dump -U postgres -Fc hostr >"$work/hostr-$STAMP.pgdump"

# Keep the previous index (if any) rather than overwrite it blindly.
ssh "$HOST" "cd $DIR && if [ -f hostr-index.sqlite ]; then mv hostr-index.sqlite hostr-index.$STAMP.previous.sqlite; fi"
scp "$work/hostr-index.sqlite" "$work/hostr-$STAMP.pgdump" "$HOST:$DIR/"
ssh "$HOST" "chmod 600 $DIR/hostr-index.sqlite $DIR/hostr-$STAMP.pgdump && ls -la $DIR"
