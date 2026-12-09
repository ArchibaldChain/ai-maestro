#!/bin/sh
# MAESTRO_TAILSCALE_BIN wrapper for WSL2: runs the Windows tailscale.exe from a systemd service.
# A service has no WSL_INTEROP variable. Usually binfmt interop still works without it (WSL's /init falls back to
# /run/WSL/1_interop), but if WSL_INTEROP is unset or points at a dead socket, pick a live /run/WSL/*_interop socket.
# Override the program with MAESTRO_TAILSCALE_EXE.
exe=${MAESTRO_TAILSCALE_EXE:-/mnt/c/Program Files/Tailscale/tailscale.exe}
if [ -z "${WSL_INTEROP:-}" ] || [ ! -S "$WSL_INTEROP" ]; then
  unset WSL_INTEROP
  for s in /run/WSL/*_interop; do
    [ -S "$s" ] || continue
    WSL_INTEROP=$s
    # a socket that accepts a connection is live (stale ones refuse)
    if command -v socat >/dev/null 2>&1 && ! socat -u /dev/null "UNIX-CONNECT:$s" 2>/dev/null; then unset WSL_INTEROP; continue; fi
    export WSL_INTEROP
    break
  done
fi
exec "$exe" "$@"
