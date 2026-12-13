#!/usr/bin/env bash
# One-time: put the hostr-archiver RustFS credentials (today only in s3.env on
# storage-01) into Bitwarden Secrets Manager, and have the sm-operator sync
# them into the `hostr-archive-secrets` Secret in the hostr-archive namespace.
#
#   tools/store-credentials.sh        (prompts for a bws access token)
#
# Safe to re-run: existing Bitwarden entries are updated, not duplicated.
# Afterwards the credentials can be read with
#   kubectl -n hostr-archive get secret hostr-archive-secrets
# and `tools/sync-credentials.sh` rewrites s3.env from that Secret.
set -euo pipefail
cd "$(dirname "$0")/.."
. tools/lib/homelab.sh

HOST="${ARCHIVE_HOST:-admin@storage-01.balally.cloud}"
DIR="${ARCHIVE_DIR:-/data/service-storage/hostr/archive}"
# The homelab project, organisation and secret naming are from homelab AGENTS.md.
BWS_PROJECT=91d9054f-ee88-4f6b-a1b2-b4c301406c8a
BWS_ORG=36b2bb13-c8e2-4676-bdb9-b4be0156609e
NAMESPACE=hostr-archive
SECRET=hostr-archive-secrets
KEYS=(S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY)

export BWS_SERVER_URL="${BWS_SERVER_URL:-https://vault.bitwarden.eu}"
if [[ -z "${BWS_ACCESS_TOKEN:-}" ]]; then
  read -rsp 'Bitwarden Secrets Manager access token: ' BWS_ACCESS_TOKEN
  echo
fi
export BWS_ACCESS_TOKEN
command -v bws >/dev/null || { echo 'bws is not installed' >&2; exit 1; }

# Read the current values from storage-01. Lines look like `export KEY=value`.
declare -A value
while IFS='=' read -r name rest; do
  name=${name#export }
  rest=${rest%\"}; rest=${rest#\"}; rest=${rest%\'}; rest=${rest#\'}
  [[ -n "$name" ]] && value[$name]=$rest
done < <(ssh "$HOST" "cat $(printf %q "$DIR/s3.env")")
for key in "${KEYS[@]}"; do
  [[ -n "${value[$key]:-}" ]] || { echo "$key is missing from $DIR/s3.env" >&2; exit 1; }
done

# Create or update one Bitwarden secret per key, named <k8s-secret>/<KEY>.
existing=$(bws secret list "$BWS_PROJECT" -o json)
declare -A id
for key in "${KEYS[@]}"; do
  name="$SECRET/$key"
  id[$key]=$(jq -r --arg k "$name" '[.[] | select(.key == $k)][0].id // empty' <<<"$existing")
  if [[ -n "${id[$key]}" ]]; then
    bws secret edit --value "${value[$key]}" "${id[$key]}" -o none
    echo "Bitwarden: updated $name (${id[$key]})"
  else
    id[$key]=$(bws secret create "$name" "${value[$key]}" "$BWS_PROJECT" \
      --note 'RustFS user hostr-archiver: hostr-archives bucket only. See the hostr repo, tools/.' \
      -o json | jq -r .id)
    echo "Bitwarden: created $name (${id[$key]})"
  fi
done

# Map them into the hostr-archive namespace.
wt=$(homelab_worktree)
cat >"$wt/kubernetes/hostr-archive/secrets.yaml" <<EOF
---
# The hostr-archiver RustFS user (access to the hostr-archives bucket only),
# for the hostr repo's archive tool. storage-01 keeps a copy in
# /data/service-storage/hostr/archive/s3.env; the hostr repo's
# tools/sync-credentials.sh rewrites it from this Secret.
apiVersion: k8s.bitwarden.com/v1
kind: BitwardenSecret
metadata:
  name: $SECRET
  namespace: $NAMESPACE
spec:
  organizationId: $BWS_ORG
  secretName: $SECRET
  map:
    - bwSecretId: ${id[S3_ACCESS_KEY_ID]}
      secretKeyName: S3_ACCESS_KEY_ID
    - bwSecretId: ${id[S3_SECRET_ACCESS_KEY]}
      secretKeyName: S3_SECRET_ACCESS_KEY
  authToken:
    secretName: bw-auth-token
    secretKey: token
EOF
homelab_push "$wt" "hostr-archive: hostr-archiver RustFS credentials from Bitwarden"
argo_refresh hostr-archive

secret_synced() {
  local key
  for key in "${KEYS[@]}"; do
    [[ "$(kubectl -n "$NAMESPACE" get secret "$SECRET" -o jsonpath="{.data.$key}" | base64 -d)" == "${value[$key]}" ]] || return 1
  done
}
wait_for "the $SECRET Secret to match s3.env" 600 secret_synced
echo "Done. kubectl -n $NAMESPACE get secret $SECRET now holds the hostr-archiver credentials."
