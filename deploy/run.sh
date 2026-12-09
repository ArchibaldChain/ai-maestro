#!/bin/sh
# Launcher for the systemd user service: waits (bounded) for the Tailscale address, then starts the daemon with a
# rebuilt allow-list environment. Used as ExecStart by deploy/maestro-ai.service.in. Needs NODE_BIN (set by the unit).
set -eu
cd "$(dirname "$0")/.."
: "${NODE_BIN:?NODE_BIN not set}"

# The daemon binds the Tailscale address only if it exists at start, and never retries. After a Windows boot the
# Tailscale interface can come up a little after WSL does, so wait for a 100.64.0.0/10 address (default 90 s; 0 = no wait).
if [ -z "${MAESTRO_NO_TAILSCALE:-}" ]; then
  wait_s=${MAESTRO_START_WAIT_TAILSCALE_SEC:-90}
  i=0
  while [ "$i" -lt "$wait_s" ]; do
    ip -4 -o addr 2>/dev/null | grep -Eq 'inet 100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.' && break
    i=$((i + 1)); sleep 1
  done
  [ "$i" -ge "$wait_s" ] && [ "$wait_s" -gt 0 ] && echo "[maestro-ai] WARNING: no Tailscale address after ${wait_s}s; starting anyway (loopback only until restarted)" >&2
fi

# Allow-list: base variables + every MAESTRO_* variable (names are letters/digits/underscore, values single-line).
names=$(env | sed -n 's/^\(MAESTRO_[A-Za-z0-9_]*\)=.*/\1/p')
set --
for n in HOME PATH USER LOGNAME LANG SHELL TERM $names; do
  eval "if [ \"\${$n+x}\" ]; then set -- \"\$@\" \"$n=\${$n}\"; fi"
done
exec env -i "$@" "$NODE_BIN" src/main.ts
