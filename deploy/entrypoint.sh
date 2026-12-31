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
  # Low-privilege child uids (shell=10002, fetch=10003) share the
  # workspace via ACLs; the secret dir is deliberately excluded.
  if command -v setfacl >/dev/null 2>&1; then
    work="${QWENPAW_WORKING_DIR:-/app/working}"
    setfacl -m u:qwenpaw-child:rwx,u:qwenpaw-fetch:rwx \
      -d -m u:qwenpaw-child:rwx,u:qwenpaw-fetch:rwx "$work" /app 2>/dev/null || true
    find "$work" -maxdepth 2 -type d -exec setfacl -m u:qwenpaw-child:rwx,u:qwenpaw-fetch:rwx \
      -d -m u:qwenpaw-child:rwx,u:qwenpaw-fetch:rwx {} + 2>/dev/null || true
  fi
  # Kernel egress rules for the fetch uid: every connection fcb
  # opens is judged by destination IP, covering redirects and
  # rebinding resolutions. Needs CAP_NET_ADMIN (compose cap_add);
  # without it the server refuses web fetch tools entirely.
  QWENPAW_EGRESS_FIREWALL=""
  add_egress_rule() {
    _table="$1"; shift
    "$_table" -C OUTPUT "$@" 2>/dev/null || "$_table" -A OUTPUT "$@"
  }
  install_egress_rules() {
    command -v iptables >/dev/null 2>&1 || return 1
    command -v ip6tables >/dev/null 2>&1 || return 1
    fetch_uid="$(id -u qwenpaw-fetch)"
    add_egress_rule iptables -m owner --uid-owner "$fetch_uid" -d 169.254.0.0/16 -j DROP || return 1
    if [ "${QWENPAW_WEB_ALLOW_LOOPBACK:-}" != "1" ]; then
      add_egress_rule iptables -m owner --uid-owner "$fetch_uid" -d 127.0.0.0/8 -j DROP || return 1
      add_egress_rule iptables -m owner --uid-owner "$fetch_uid" -d 0.0.0.0/8 -j DROP || return 1
    fi
    if [ "${QWENPAW_WEB_BLOCK_PRIVATE:-}" = "1" ]; then
      for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
        add_egress_rule iptables -m owner --uid-owner "$fetch_uid" -d "$net" -j DROP || return 1
      done
    fi
    add_egress_rule ip6tables -m owner --uid-owner "$fetch_uid" -d fe80::/10 -j DROP || return 1
    add_egress_rule ip6tables -m owner --uid-owner "$fetch_uid" -d 64:ff9b::/96 -j DROP || return 1
    add_egress_rule ip6tables -m owner --uid-owner "$fetch_uid" -d ::ffff:0:0/96 -j DROP || return 1
    if [ "${QWENPAW_WEB_ALLOW_LOOPBACK:-}" != "1" ]; then
      add_egress_rule ip6tables -m owner --uid-owner "$fetch_uid" -d ::1/128 -j DROP || return 1
    fi
    if [ "${QWENPAW_WEB_BLOCK_PRIVATE:-}" = "1" ]; then
      add_egress_rule ip6tables -m owner --uid-owner "$fetch_uid" -d fc00::/7 -j DROP || return 1
    fi
  }
  if install_egress_rules 2>/dev/null; then
    QWENPAW_EGRESS_FIREWALL=1
  else
    echo "WARN: egress firewall unavailable (needs CAP_NET_ADMIN); web fetch tools will refuse to run." >&2
  fi
  exec gosu qwenpaw env QWENPAW_DROPPED=1 "QWENPAW_EGRESS_FIREWALL=${QWENPAW_EGRESS_FIREWALL}" /entrypoint.sh
fi

# TS CLI init writes default config.json only when missing.
bun run /app/dist/server/cli.js init --defaults --accept-security

warn_if_auth_off_container_bind

# Default :: binds the IPv6 wildcard; on dual-stack hosts (bindv6only=0)
# it also accepts IPv4. Override with QWENPAW_HOST (e.g. 0.0.0.0 or ::1).
# The server mirrors its own output into qwenpaw.log (see server-log.ts),
# which the Debug page reads, so stdout goes straight to the container log.
bun /app/dist/server/cli.js app --host "${QWENPAW_HOST:-::}" --port "${QWENPAW_PORT}" &
SERVER_PID=$!
# Forward termination signals to the server: this shell is PID 1, and
# PID 1 without a handler ignores SIGTERM, so `docker stop` would
# otherwise SIGKILL the server after the grace period without its
# graceful-shutdown handler ever running.
forward_signal() {
  trap - TERM INT
  kill -TERM "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null
  exit "$1"
}
trap 'forward_signal 143' TERM
trap 'forward_signal 130' INT
EXIT_CODE=0
wait "$SERVER_PID" || EXIT_CODE=$?
trap - TERM INT
exit "$EXIT_CODE"
