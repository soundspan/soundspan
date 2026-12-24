#!/bin/sh
set -e
# Legacy /data volumes may be root-owned (created before this image ran as a
# non-root user; older images papered over that with chmod 777). When the
# container starts as root (plain docker/compose default), repair ownership
# and drop privileges to SOUNDSPAN_UID:SOUNDSPAN_GID (default 1000:1000, the
# ytmusic user) via setpriv (util-linux, present in python:*-slim). Under
# Kubernetes runAsUser/fsGroup the process starts non-root already and this is
# a no-op passthrough.

is_numeric_id() {
  case "$1" in
    "" | *[!0-9]*) return 1 ;;
  esac
}

if [ "$(id -u)" = "0" ]; then
  run_uid="${SOUNDSPAN_UID:-1000}"
  run_gid="${SOUNDSPAN_GID:-1000}"
  if ! is_numeric_id "$run_uid" || [ "$run_uid" -eq 0 ]; then
    echo "[ERROR] SOUNDSPAN_UID must be a numeric, non-root user ID." >&2
    exit 1
  fi
  if ! is_numeric_id "$run_gid"; then
    echo "[ERROR] SOUNDSPAN_GID must be a numeric group ID." >&2
    exit 1
  fi
  chown -R "$run_uid:$run_gid" /data
  exec setpriv --reuid="$run_uid" --regid="$run_gid" --clear-groups "$@"
fi
exec "$@"
