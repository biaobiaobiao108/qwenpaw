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

# TS CLI init writes default config.json only when missing.
bun run /app/dist/server/cli.js init --defaults --accept-security

warn_if_auth_off_container_bind

# Drop privileges: the server and every tool child process it spawns
# run as the unprivileged image user. The image defaults to that
# user; if an operator overrides with --user root, first fix
# ownership of the data volumes so a fresh named volume is
# writable, then re-exec through su-exec.
if [ "$(id -u)" = "0" ]; then
  for d in "${QWENPAW_WORKING_DIR:-/app/working}" "${QWENPAW_SECRET_DIR:-/app/working.secret}" "${QWENPAW_BACKUP_DIR:-/app/working.backups}"; do
    mkdir -p "$d"
    chown qwenpaw:qwenpaw "$d" 2>/dev/null || true
  done
  exec su-exec qwenpaw /entrypoint.sh
fi

# Default :: binds the IPv6 wildcard; on dual-stack hosts (bindv6only=0)
# it also accepts IPv4. Override with QWENPAW_HOST (e.g. 0.0.0.0 or ::1).
# Mirror server output into qwenpaw.log, which the Debug page reads;
# without this the page stays empty in the container. The offset tail
# replays only output produced after startup.
LOG_FILE="${QWENPAW_WORKING_DIR:-/app/working}/qwenpaw.log"
LOG_OFFSET=$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)
bun /app/dist/server/cli.js app --host "${QWENPAW_HOST:-::}" --port "${QWENPAW_PORT}" >> "$LOG_FILE" 2>&1 &
SERVER_PID=$!
tail -c "+$((LOG_OFFSET + 1))" -f "$LOG_FILE" &
TAIL_PID=$!
wait "$SERVER_PID"
EXIT_CODE=$?
kill "$TAIL_PID" 2>/dev/null || true
exit "$EXIT_CODE"
