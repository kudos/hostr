#!/usr/bin/env bash
# Switch hostr.co over to the closure site, in three steps you run in order:
#
#   tools/go-live.sh preflight   read-only checks; safe any time
#   tools/go-live.sh cutover     hostr.co -> closure site, stop uploads, purge
#                                Bunny, export the final index + pg_dump, check
#   tools/go-live.sh merge       merge the retirement PR
#   tools/go-live.sh teardown    delete the old app, its database and namespace
#
# Each step re-checks what the previous one should have done, cutover and
# teardown ask for confirmation, and cutover can be re-run if it fails partway. homelab changes are pushed straight to main
# from a temporary worktree (see tools/lib/homelab.sh).
set -euo pipefail
cd "$(dirname "$0")/.."
. tools/lib/homelab.sh

HOST="${ARCHIVE_HOST:-admin@storage-01.balally.cloud}"
DIR="${ARCHIVE_DIR:-/data/service-storage/hostr/archive}"
PR="${HOSTR_PR:-jonathan/hostr#360}"
# Bunny pull zones for the hostr.co apex, api and www records (homelab
# terraform/modules/records/pullzones.tf).
PULL_ZONES=(6063410 5578735 5578746)
HOSTS=(hostr.co www.hostr.co api.hostr.co)

step() { printf '\n== %s\n' "$*"; }
die() { echo "error: $*" >&2; exit 1; }

confirm() { # <word the user must type>, or set CONFIRM=<word> to run unattended
  local answer
  if [[ -n "${CONFIRM:-}" ]]; then
    [[ "$CONFIRM" == "$1" ]] || die "CONFIRM must be '$1'"
    echo "Confirmed with CONFIRM=$1"
    return
  fi
  read -rp "Type '$1' to continue: " answer
  [[ "$answer" == "$1" ]] || die 'cancelled'
}

route_matches() {
  kubectl -n hostr-archive get ingressroute hostr-archive-ingress -o jsonpath='{.spec.routes[*].match}'
}
live() { [[ "$(route_matches)" == *'Host(`hostr.co`)'* ]]; }
old_ingress_exists() { kubectl -n hostr get ingress hostr-ingress >/dev/null 2>&1; }
serves_notice() { [[ "$(curl -sf "https://$1/")" == *'Hostr has closed'* ]]; }

bunny_key() {
  if [[ -z "${BUNNYNET_API_KEY:-}" ]]; then
    BUNNYNET_API_KEY=$(bash -c ". $(printf %q "$HOMELAB/terraform/.envrc") >/dev/null 2>&1; printf %s \"\$BUNNYNET_API_KEY\"")
  fi
  [[ -n "$BUNNYNET_API_KEY" ]] || die "BUNNYNET_API_KEY isn't set and isn't in $HOMELAB/terraform/.envrc"
}

preflight() {
  step 'Tools'
  for tool in kubectl curl jq git node fj ssh; do
    command -v "$tool" >/dev/null || die "$tool is not installed"
  done
  bunny_key
  ssh -o BatchMode=yes "$HOST" "test -f $DIR/archive.mjs && test -f $DIR/s3.env" \
    || die "can't reach $HOST, or $DIR is incomplete"
  echo 'ok   kubectl, curl, jq, git, node, fj, ssh, Bunny API key, storage-01'
  corepack pnpm -s run build-tools >/dev/null
  echo 'ok   tools build'

  step 'Cluster'
  kubectl -n hostr get cluster.postgresql.cnpg.io postgres-cluster >/dev/null \
    || die 'the hostr Postgres cluster is gone; the index can no longer be exported'
  echo 'ok   hostr Postgres cluster is up'
  if live; then echo 'note the closure site already answers for hostr.co'; fi
  if old_ingress_exists; then echo 'ok   old app ingress still present'; else echo 'note old app ingress is already gone'; fi

  step 'Closure site on archive.hostr.co'
  tools/check-site.sh https://archive.hostr.co
}

edit_ingress() { # <homelab worktree>
  local file="$1/kubernetes/hostr-archive/ingress.yaml"
  grep -qF 'Host(`hostr.co`)' "$file" && { echo 'ingress already has the hostr.co hosts'; return; }
  local new='Host(`hostr.co`) || Host(`www.hostr.co`) || Host(`api.hostr.co`) || Host(`archive.hostr.co`)'
  perl -pi -e '
    s/\QHost(`archive.hostr.co`) || Host(`download.hostr.co`)\E/'"$new"' || Host(`download.hostr.co`)/;
    s/^(\s*match: )\QHost(`archive.hostr.co`)\E( &&)/$1('"$new"')$2/;
    s/^# Served on archive\.hostr\.co while it runs beside the old app; at go-live the$/# Served on hostr.co, www and api. archive.hostr.co was the test host while the/;
    s/^# apex, www and api hosts are added to every route below\.$/# old app still ran./;
  ' "$file"
  local n
  n=$(grep -cF 'Host(`hostr.co`)' "$file")
  [[ "$n" == 5 ]] || die "expected all 5 routes to gain hostr.co, got $n; see $file"
}

drop_old_ingress() { # <homelab worktree>
  local dir="$1/kustomize/hostr"
  [[ -f "$dir/ingress.yaml" ]] || return 0
  rm "$dir/ingress.yaml"
  sed -i '/^  - ingress\.yaml$/d' "$dir/kustomization.yaml"
}

cutover() {
  preflight

  step 'Cutover'
  cat <<'EOF'
This points hostr.co, www and api at the closure site, deletes the old app's
ingress (uploads stop), purges Bunny, exports the final index and pg_dump to
storage-01, and checks the live site. The old app and database keep running
until `teardown`.
EOF
  confirm hostr.co

  step 'homelab: route hostr.co to the closure site'
  local wt
  wt=$(homelab_worktree)
  edit_ingress "$wt"
  drop_old_ingress "$wt"
  homelab_push "$wt" 'hostr: serve the closure site on hostr.co, www and api'
  argo_refresh hostr-archive
  argo_refresh hostr
  wait_for 'Argo CD to apply the new routes' 600 live

  step 'Stop the old app taking requests'
  kubectl -n hostr delete ingress hostr-ingress --ignore-not-found
  # Recorded once, so re-running cutover after a failure keeps the real time.
  ssh "$HOST" "cd $DIR && test -f cutover-at || date -u +%Y-%m-%dT%H:%M:%SZ > cutover-at"

  step 'Purge Bunny'
  bunny_key
  for zone in "${PULL_ZONES[@]}"; do
    curl -sf -X POST -H "AccessKey: $BUNNYNET_API_KEY" "https://api.bunny.net/pullzone/$zone/purgeCache" >/dev/null \
      || die "purging pull zone $zone failed"
    echo "purged pull zone $zone"
  done
  for host in "${HOSTS[@]}"; do
    wait_for "https://$host/ to show the notice" 300 serves_notice "$host"
  done

  step 'Export the final index and database dump'
  corepack pnpm -s run build-tools && tools/export-index.sh

  step 'Check the live site'
  tools/check-site.sh https://hostr.co
  for host in www.hostr.co api.hostr.co; do
    serves_notice "$host" && echo "ok   $host shows the notice" || die "$host doesn't show the notice"
  done

  printf '\nCutover done. Next: tools/go-live.sh merge\n'
}

merge() {
  live || die 'hostr.co is not on the closure site yet; run cutover first'
  step "Merge $PR"
  fj -H cremin.dev pr merge -M merge "$PR"
  git fetch -q origin
  echo 'Merged. Next, once you are happy: tools/go-live.sh teardown'
}

index_is_final() {
  # The index must have been exported after the old app stopped taking uploads,
  # and a pg_dump taken alongside it.
  ssh "$HOST" "cd $DIR && test -f cutover-at" || die 'cutover-at is missing on storage-01; was cutover run?'
  local cut exported dump
  cut=$(ssh "$HOST" "cat $DIR/cutover-at")
  exported=$(ssh "$HOST" "cd $DIR && nix shell nixpkgs#sqlite -c sqlite3 -readonly hostr-index.sqlite \"SELECT value FROM meta WHERE key = 'exportedAt'\"")
  dump=$(ssh "$HOST" "cd $DIR && ls -1 hostr-*.pgdump 2>/dev/null | tail -1")
  [[ -n "$exported" && "$exported" > "$cut" ]] || die "the index was exported at ${exported:-?}, before cutover at $cut; run tools/export-index.sh"
  [[ -n "$dump" ]] || die 'no pg_dump on storage-01; run tools/export-index.sh'
  echo "ok   index exported $exported (cutover $cut), dump $dump"
}

teardown() {
  live || die 'hostr.co is not on the closure site yet'
  ! old_ingress_exists || die 'the old ingress still exists'
  git fetch -q origin
  git merge-base --is-ancestor origin/retire origin/main 2>/dev/null \
    || echo 'note the retire branch is not merged into main yet'
  step 'Final index'
  index_is_final

  step 'Teardown'
  cat <<'EOF'
This removes the old app from homelab and deletes the hostr namespace: the app,
Redis and the Postgres cluster with its data. The uploads (NFS on storage-01),
the index and the pg_dump are not touched.
EOF
  confirm 'delete hostr'

  step 'homelab: remove the old app'
  local wt
  wt=$(homelab_worktree)
  git -C "$wt" rm -rq --ignore-unmatch applications/hostr.yaml kustomize/hostr
  homelab_push "$wt" 'hostr: remove the retired app'
  argo_refresh applications
  app_gone() { ! kubectl -n "$ARGO_NS" get application hostr >/dev/null 2>&1; }
  wait_for 'Argo CD to remove the hostr Application' 600 app_gone

  step 'Delete the hostr namespace'
  kubectl delete namespace hostr --wait=true
  echo
  echo 'Teardown done. Optional, by hand: drop the archive.hostr.co record and pull zone,'
  echo 'the SendGrid DNS records, and the hostr images in the registry.'
}

case "${1:-}" in
  preflight | cutover | merge | teardown) "$1" ;;
  *) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
