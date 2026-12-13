# shellcheck shell=bash
# Helpers for scripts that change the homelab repo. Sourced, not run.
#
# Changes are made in a throwaway worktree on origin/main, so the local
# homelab checkout (and whatever is uncommitted in it) is never touched.

HOMELAB="${HOMELAB:-$HOME/Code/homelab}"
ARGO_NS=argocd

# homelab_worktree: create a worktree on a fresh origin/main and print its path.
homelab_worktree() {
  local dir
  dir=$(mktemp -d "${TMPDIR:-/tmp}/homelab.XXXXXX")
  git -C "$HOMELAB" fetch -q origin main
  git -C "$HOMELAB" worktree add -q --detach "$dir" origin/main
  printf '%s\n' "$dir"
}

# homelab_push <worktree> <message>: commit everything in the worktree, push it
# to main and remove the worktree. A no-op if nothing changed.
homelab_push() {
  local dir=$1 message=$2
  git -C "$dir" add -A
  if git -C "$dir" diff --cached --quiet; then
    echo "homelab: nothing to change"
  else
    git -C "$dir" commit -q -m "$message"
    git -C "$dir" push -q origin HEAD:main
    echo "homelab: pushed $(git -C "$dir" rev-parse --short HEAD) ($message)"
  fi
  git -C "$HOMELAB" worktree remove --force "$dir"
}

# argo_refresh <app>: ask Argo CD to re-read git now instead of on its poll.
argo_refresh() {
  kubectl -n "$ARGO_NS" annotate application "$1" \
    argocd.argoproj.io/refresh=normal --overwrite >/dev/null
}

# wait_for <description> <timeout seconds> <command…>: retry until it succeeds.
wait_for() {
  local what=$1 timeout=$2
  shift 2
  local deadline=$((SECONDS + timeout))
  printf 'Waiting for %s' "$what"
  until "$@" >/dev/null 2>&1; do
    if ((SECONDS >= deadline)); then
      printf '\nTimed out waiting for %s\n' "$what" >&2
      return 1
    fi
    printf .
    sleep 5
  done
  printf ' done\n'
}
