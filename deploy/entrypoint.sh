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
bun run /app/server/src/cli/main.ts init --defaults --accept-security

warn_if_auth_off_container_bind

exec bun run /app/server/src/cli/main.ts app --host 0.0.0.0 --port "${QWENPAW_PORT}"
