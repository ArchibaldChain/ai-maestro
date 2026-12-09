# Running as a service (systemd user service, WSL2)

The daemon can run as a **systemd user service**: it starts when the WSL distro starts, restarts after a crash, and does not depend on a terminal or a Claude Code session. Files: `deploy/maestro-ai.service.in` (unit template), `deploy/install-user-service.sh`, `deploy/run.sh` (launcher), `deploy/tailscale-wsl.sh` (Tailscale wrapper).

## Prerequisites (once)

1. `/etc/wsl.conf` has `[boot]` `systemd=true` (then `wsl --shutdown` from Windows once, if you just added it).
2. Linger, so the user manager runs without a login session: `loginctl enable-linger $USER` (worked without sudo here; if it asks for authentication, use `sudo loginctl enable-linger $USER`). Check: `loginctl show-user $USER -p Linger` says `Linger=yes`.
3. Node 24+, and the `claude` / `codex` CLIs logged in as that user. The CLIs use their own logins; **do not** put `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` anywhere for the service.

## Install

```sh
cd <repo>            # e.g. ~/projects/ai-orchestrator/maestro-ai
deploy/install-user-service.sh
```

The script is idempotent. It writes `~/.config/systemd/user/maestro-ai.service` (absolute node path and repo path; re-run it after moving the repo or changing the node version), creates `~/.config/maestro-ai/env` **only if it is missing** (0600, your edits survive), runs `daemon-reload` and `enable`. It does **not** start the service.

```sh
systemctl --user start maestro-ai
```

## Day to day

```sh
systemctl --user status maestro-ai
systemctl --user restart maestro-ai
systemctl --user stop maestro-ai
journalctl --user -u maestro-ai -f              # live log
journalctl --user -u maestro-ai --since today
journalctl --user -u maestro-ai -g WARNING      # warnings (e.g. certificate renewal)
```

The daemon prints a token once when it creates the token file; it is in `journalctl` of that first start and in `~/.maestro-ai/token`.

**Update:** `git pull`, then `systemctl --user restart maestro-ai` (no build step; a schema migration runs at start and backs up the database first). Stopping takes the sessions down cleanly (SIGTERM, up to 45 s, then SIGKILL); running sessions become dormant and wake on the next message.

## Settings: `~/.config/maestro-ai/env`

systemd `EnvironmentFile`: one `NAME=value` per line. Created with `MAESTRO_CLAUDE_SANDBOX=1`, `MAESTRO_TLS_TAILSCALE=<name>.ts.net`, `MAESTRO_TAILSCALE_BIN=<repo>/deploy/tailscale-wsl.sh` and commented examples. No secrets. Edit, then `systemctl --user restart maestro-ai`. Everything else the daemon reads is in `src/config.ts`.

The process environment is **rebuilt from an allow-list** by `deploy/run.sh` (`env -i` with `HOME PATH USER LOGNAME LANG SHELL TERM` and every `MAESTRO_*`). Whatever else the systemd user manager holds (for example variables added with `systemctl --user set-environment` or `import-environment`) never reaches the daemon or the CLIs. Verified with a deliberately poisoned manager environment (see change-log 四十九).

`PATH` of the service is the node directory (codex lives next to node under nvm), `~/.local/bin` (claude), then the system directories; it is written into the unit at install time.

## What the unit does and does not do

- `Restart=on-failure`, `RestartSec=15`, `StartLimitIntervalSec=0`: a crash (including `kill -9`) restarts it after 15 s, forever; a crash loop is paced, not abandoned. `systemctl --user stop` stays stopped. Note that a startup failure that is not transient (for example the port is taken, or HTTPS is configured but there is no certificate) also loops every 15 s; look in the journal.
- `KillMode=control-group`: on stop **and after a crash** every process of the service (CLI children, bubblewrap, socat) is killed, so none are orphaned. Sessions that were running when the daemon crashed resume on their next message like after any restart.
- No systemd sandboxing (`NoNewPrivileges`, `PrivateTmp`, `ProtectHome`, ...) on purpose: the Claude Bash sandbox needs bubblewrap (user namespaces), and the CLIs need the real home and temp directories.

## HTTPS renewal and WSL interop

`MAESTRO_TAILSCALE_BIN` points at `deploy/tailscale-wsl.sh`, which runs the Windows `tailscale.exe`. A service has no `WSL_INTEROP` variable. Measured: `tailscale.exe version` and `status` work from a systemd user service even without it (WSL's `/init` falls back to `/run/WSL/1_interop`); the wrapper additionally selects a live `/run/WSL/*_interop` socket when the variable is unset or stale. `tailscale cert` itself was not run from the service (it changes state at Tailscale); it uses the same call path.

If renewal fails, the daemon logs a `WARNING: certificate renewal failed, keeping the current one ...` line and keeps serving the certificate in `~/.maestro-ai/tls/` (valid until 2027-03-07 at the time of writing). It retries daily. Nothing else is affected. (The line goes to the journal at normal priority, with the word WARNING in the text.)

The daemon binds the Tailscale address only if it exists when it starts. After a Windows boot the Tailscale interface can appear a little after WSL, so `run.sh` waits up to 90 s for it (`MAESTRO_START_WAIT_TAILSCALE_SEC`, `0` disables), then starts anyway (loopback only, with a warning in the journal). If Tailscale on Windows restarts later while the service runs, restart the service to bind the new address.

## What happens when Windows reboots or WSL stops (read this)

A systemd service in WSL lives only while **the WSL distro is running**. WSL stops the distro a few seconds after the last WSL process or terminal closes (`vmIdleTimeout`), and it stops when Windows shuts down or reboots, when WSL updates, or after `wsl --shutdown`. Linger and `enable` do not change that: they only start the service *when* the distro starts. Consequences:

- Windows reboot / sleep-hibernate cycle / `wsl --shutdown`: the daemon stops (running sessions go dormant, nothing is lost), and it does **not** come back until something starts the distro again. After a reboot nothing runs until you log in to Windows and the distro is started.
- Closing all terminals while no `wsl.exe` process is running can let the distro idle out. A systemd service by itself does not count as a reason to stay up in every WSL version.

To keep the distro up and to start it after a Windows reboot, set this up **on the Windows side yourself** (this was not done for you and nothing here changes Windows settings):

1. Task Scheduler, **Create Task** (not Basic): trigger **At log on** (your user; or "At startup" with "Run whether user is logged on or not" if you want it before login); action: program `wsl.exe`, arguments `-d <your-distro-name> --exec sleep infinity` (distro name: `wsl -l -v`; for example `Ubuntu-22.04`); tick "Run whether user is logged on or not" or run it hidden so no window stays open; untick "Stop the task if it runs longer than"; on failure restart every minute.
2. The long-running `wsl.exe` keeps the distro (and with `systemd=true`, systemd and the lingering user manager) alive; the service starts as the distro boots.
3. Also in Windows: set power so the PC does not sleep (a sleeping PC is unreachable no matter what), and keep Tailscale for Windows set to start at login ("Run unattended" if you need it before login).

Check after a reboot: `wsl -l -v` shows the distro Running; then `systemctl --user status maestro-ai`.

## Not covered / known limits

- Tailscale address bound once at start (above).
- Logs are in the user journal; with `Storage=volatile` in journald they vanish at reboot. Check `journalctl --user --disk-usage` / `/var/log/journal` if you need history across reboots.
- This is a user service: it needs the lingering user manager. If `systemctl --user` fails with "Failed to connect to bus", linger is not on.
