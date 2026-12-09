#!/bin/sh
# Install the maestro-ai systemd USER service. Idempotent; never starts the service.
#   deploy/install-user-service.sh
# Renders deploy/maestro-ai.service.in -> ~/.config/systemd/user/maestro-ai.service, creates ~/.config/maestro-ai/env
# (only if missing, so your edits survive), runs daemon-reload and enable. Start it yourself:
#   systemctl --user start maestro-ai
# Optional overrides (used for tests): MAESTRO_SERVICE_NAME (default maestro-ai), MAESTRO_ENV_FILE, NODE_BIN, NO_ENABLE=1.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
name=${MAESTRO_SERVICE_NAME:-maestro-ai}
cfgdir=${XDG_CONFIG_HOME:-$HOME/.config}
unit_dir=$cfgdir/systemd/user
env_file=${MAESTRO_ENV_FILE:-$cfgdir/maestro-ai/env}
node=${NODE_BIN:-$(command -v node || true)}
case "$node" in /*) ;; *) echo "error: node not found; set NODE_BIN=/absolute/path/to/node (Node >= 24)" >&2; exit 1 ;; esac
node=$(readlink -f "$node")
[ -x "$node" ] || { echo "error: $node is not executable" >&2; exit 1; }
"$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "error: $node is older than Node 24" >&2; exit 1; }
[ -f "$repo/src/main.ts" ] || { echo "error: $repo/src/main.ts missing" >&2; exit 1; }
for v in "$repo" "$node" "$env_file"; do
  case "$v" in *[[:space:]%\$\"\'\\]*) echo "error: path with whitespace or special characters is not supported: $v" >&2; exit 1 ;; esac
done
command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1 \
  || { echo "error: 'systemctl --user' does not work. Run once: sudo loginctl enable-linger $USER  (and make sure systemd=true in /etc/wsl.conf), then retry" >&2; exit 1; }

# PATH of the service: the node dir (also holds codex when installed by nvm), ~/.local/bin (claude), then system dirs.
svc_path="$(dirname "$node"):$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
lang=${LANG:-en_US.UTF-8}

mkdir -p "$unit_dir" "$(dirname "$env_file")"
chmod 700 "$(dirname "$env_file")"

if [ ! -e "$env_file" ]; then
  umask 077
  cat > "$env_file" <<ENV
# maestro-ai service settings (systemd EnvironmentFile: one NAME=value per line, no quotes needed, no \$expansion).
# NO SECRETS here. Never put ANTHROPIC_API_KEY / OPENAI_API_KEY in this file: the CLIs use their own logins, and
# deploy/run.sh passes only HOME, PATH, USER, LOGNAME, LANG, SHELL, TERM and MAESTRO_* to the daemon anyway.
# Changes apply on the next restart: systemctl --user restart maestro-ai

# Claude Bash sandbox (bubblewrap + socat) for worker sessions. Keep 1.
MAESTRO_CLAUDE_SANDBOX=1

# HTTPS for the Tailscale listener: certificate obtained with 'tailscale cert' (docs/https.md).
# Use your own machine name (tailscale status --json -> Self.DNSName); remove both lines to serve plain http.
MAESTRO_TLS_TAILSCALE=desktop-ac.tail715e82.ts.net
# WSL2 + Tailscale on Windows: wrapper around tailscale.exe that finds a working WSL interop socket from a service.
MAESTRO_TAILSCALE_BIN=$repo/deploy/tailscale-wsl.sh

# Seconds to wait at start for the Tailscale address (the daemon binds it only if it exists at start). 0 = do not wait.
#MAESTRO_START_WAIT_TAILSCALE_SEC=90

# Other optional settings (see src/config.ts):
#MAESTRO_PORT=7777
#MAESTRO_DATA_DIR=/home/$USER/.maestro-ai
#MAESTRO_MAX_RUNNING=6
#MAESTRO_IDLE_MINUTES=60
#MAESTRO_NO_TAILSCALE=1
ENV
  echo "created $env_file (0600)"
else
  chmod 600 "$env_file"
  echo "kept existing $env_file"
fi

sed -e "s|@REPO@|$repo|g" -e "s|@NODE@|$node|g" -e "s|@PATH@|$svc_path|g" -e "s|@LANG@|$lang|g" \
    -e "s|@ENVFILE@|$env_file|g" -e "s|@NAME@|$name|g" "$repo/deploy/maestro-ai.service.in" > "$unit_dir/$name.service.tmp"
mv "$unit_dir/$name.service.tmp" "$unit_dir/$name.service"
echo "wrote $unit_dir/$name.service"
command -v systemd-analyze >/dev/null && systemd-analyze --user verify "$unit_dir/$name.service" || true

systemctl --user daemon-reload
if [ -z "${NO_ENABLE:-}" ]; then
  systemctl --user enable "$name.service"
fi
cat <<MSG

Installed (not started). Next:
  systemctl --user start $name        # start it
  systemctl --user status $name
  journalctl --user -u $name -f
Linger (starts at WSL boot, survives logout): $(loginctl show-user "$USER" -p Linger 2>/dev/null || echo unknown)
MSG
