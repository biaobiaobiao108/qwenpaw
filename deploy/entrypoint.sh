#!/bin/sh
# Initialize config on first boot, warn when unauthenticated, then exec the
# Bun server as PID 1. Default port 8088; override with -e QWENPAW_PORT=3000.
set -e

export QWENPAW_PORT="${QWENPAW_PORT:-8088}"

is_auth_enabled() {
  if [ "${QWENPAW_AUTH_ENABLED+x}" ]; then
    flag="${QWENPAW_AUTH_ENABLED}"
  else
    flag="${COPAW_AUTH_ENABLED:-}"
  fi
  flag="$(printf '%s' "$flag" | tr '[:upper:]' '[:lower:]')"
  [ "$flag" = "true" ] || [ "$flag" = "1" ] || [ "$flag" = "yes" ]
}

warn_if_auth_off_container_bind() {
  if is_auth_enabled; then
    return
  fi

  cat >&2 <<'NOTICE'
============================================================
SECURITY NOTICE: QwenPaw is running in Docker without authentication.

QwenPaw cannot verify whether access to the service is limited to a trusted
network. Anyone who can reach the service may access QwenPaw APIs without login.

Recommended:
  - Restrict access to a trusted network or protected environment.
  - Enable authentication with QWENPAW_AUTH_ENABLED=true if untrusted users or
    processes may reach the service.
============================================================
NOTICE
}

# Drop privileges first: the server and every tool child process it
# spawns run as the unprivileged image user. The image defaults to
# that user; if an operator overrides with --user root, fix ownership
# of the data directories (and a config.json left behind by an older
# root boot), then re-exec through gosu. QWENPAW_DROPPED stops the
# re-exec from looping if the uid somehow stays 0. Init below then
# runs as qwenpaw, so files it creates are never root-owned.
if [ "$(id -u)" = "0" ] && [ -z "${QWENPAW_DROPPED:-}" ]; then
  for d in "${QWENPAW_WORKING_DIR:-/app/working}" "${QWENPAW_SECRET_DIR:-/app/working.secret}" "${QWENPAW_BACKUP_DIR:-/app/working.backups}"; do
    mkdir -p "$d"
    chown qwenpaw:qwenpaw "$d" 2>/dev/null || true
  done
  cfg="${QWENPAW_WORKING_DIR:-/app/working}/config.json"
  if [ -f "$cfg" ]; then
    chown qwenpaw:qwenpaw "$cfg" 2>/dev/null || true
  fi
  exec gosu qwenpaw env QWENPAW_DROPPED=1 /entrypoint.sh
fi

# TS CLI init writes default config.json only when missing.
bun run /app/dist/server/cli.js init --defaults --accept-security

warn_if_auth_off_container_bind

# Default :: binds the IPv6 wildcard; on dual-stack hosts (bindv6only=0)
# it also accepts IPv4. Override with QWENPAW_HOST (e.g. 0.0.0.0 or ::1).
# Mirror server output into qwenpaw.log, which the Debug page reads;
# without this the page stays empty in the container. The offset tail
# replays only output produced after startup.
LOG_FILE="${QWENPAW_WORKING_DIR:-/app/working}/qwenpaw.log"
LOG_OFFSET=$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)
bun /app/dist/server/cli.js app --host "${QWENPAW_HOST:-::}" --port "${QWENPAW_PORT}" >> "$LOG_FILE" 2>&1 &
SERVER_PID=$!
tail -c "+$((LOG_OFFSET + 1))" --sleep-interval=0.1 -f "$LOG_FILE" &
TAIL_PID=$!
# Forward termination signals to the server: this shell is PID 1, and
# PID 1 without a handler ignores SIGTERM, so `docker stop` would
# otherwise SIGKILL the server after the grace period without its
# graceful-shutdown handler ever running.
forward_signal() {
  trap - TERM INT
  kill -TERM "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null
  kill "$TAIL_PID" 2>/dev/null || true
  exit "$1"
}
trap 'forward_signal 143' TERM
trap 'forward_signal 130' INT
EXIT_CODE=0
wait "$SERVER_PID" || EXIT_CODE=$?
trap - TERM INT
kill "$TAIL_PID" 2>/dev/null || true
exit "$EXIT_CODE"
