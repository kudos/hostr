#!/usr/bin/env bash
# Run rclone against RustFS as the remote `rfs:`, with the root credentials
# read from the cluster at call time, so nothing is stored locally:
#
#   tools/rfs.sh lsl rfs:hostr
#   tools/rfs.sh sync static rfs:hostr
#
# objects.cremin.cloud is only reachable over the VPN. (rclone rather than mc:
# nixpkgs marks minio-client insecure now that it's unmaintained.)
set -euo pipefail

key=$(kubectl -n rustfs get secret rustfs-secrets -o jsonpath='{.data.RUSTFS_SECRET_KEY}' | base64 -d)
[[ -n "$key" ]] || { echo 'Could not read rustfs-secrets' >&2; exit 1; }
export RCLONE_CONFIG_RFS_TYPE=s3
export RCLONE_CONFIG_RFS_PROVIDER=Other
export RCLONE_CONFIG_RFS_ENDPOINT=https://objects.cremin.cloud
export RCLONE_CONFIG_RFS_REGION=ie-1
export RCLONE_CONFIG_RFS_FORCE_PATH_STYLE=true
export RCLONE_CONFIG_RFS_NO_CHECK_BUCKET=true
export RCLONE_CONFIG_RFS_ACCESS_KEY_ID=root
export RCLONE_CONFIG_RFS_SECRET_ACCESS_KEY="$key"
export RCLONE_CONFIG=/dev/null

if command -v rclone >/dev/null; then
  exec rclone "$@"
fi
exec nix shell nixpkgs#rclone -c rclone "$@"
