# HTTPS

Browsers only give a page the microphone, notifications and the clipboard API in a **secure context**: `https://`, or `localhost`. Plain `http://100.x.x.x:7777` is not one.

HTTPS is off by default. When a certificate is configured:

| Listener | Protocol |
|---|---|
| `127.0.0.1` | plain http, always (the CLI children and the MCP endpoint use it) |
| Tailscale address (100.x) | **https only**; `http://` on that address stops working |

If the certificate is configured but cannot be used, the daemon does not start. It never falls back to http.

## Option 1: your own certificate files

Any issuer (Let's Encrypt via certbot / lego, an internal CA, ...).

```sh
MAESTRO_TLS_CERT=/path/to/fullchain.pem \
MAESTRO_TLS_KEY=/path/to/privkey.pem \
npm start
```

- PEM, key without a passphrase. Set both or neither.
- The files are re-read every 10 s, so renewals apply without a restart (symlink swaps included). A new file that is broken or does not match is ignored with a warning and the old certificate stays.
- Sessions are denied access to the key file. Keep it outside your project directories and `chmod 600` it. If it is a symlink, the Claude Bash sandbox list holds the target as of daemon start.
- Open the daemon by a name the certificate covers, not by IP address.
- Links in Slack messages use the first non-wildcard DNS name of the certificate; set `MAESTRO_PUBLIC_URL` if that is not the right one.

## Option 2: let the daemon ask Tailscale

1. In the Tailscale admin console, under **DNS**, enable **MagicDNS** and **HTTPS Certificates**.
2. Find the full name of this machine: `tailscale status --json`, field `Self.DNSName` (`machine.tailnet-name.ts.net`).
3. Start the daemon:

```sh
MAESTRO_TLS_TAILSCALE=machine.tailnet-name.ts.net npm start
```

4. Open `https://machine.tailnet-name.ts.net:7777/#token=<token>`. This is a new origin for the browser, so log in with the token once more.

The machine and tailnet names are **published in public certificate transparency logs**. Rename the machine first if its name should not be public.

The daemon runs `tailscale cert --cert-file - --key-file - <name>` at startup and once a day, and stores the result in `<data dir>/tls/` (directory 0700, key 0600). If the command fails and an earlier certificate is there, that one is used and a warning is logged; if there is none, the daemon does not start.

| Variable | Meaning |
|---|---|
| `MAESTRO_TLS_TAILSCALE` | full `ts.net` name; cannot be combined with option 1 |
| `MAESTRO_TAILSCALE_BIN` | the `tailscale` program (default `tailscale` on `PATH`) |

**WSL2 with Tailscale on the Windows host** (mirrored networking):

```sh
MAESTRO_TLS_TAILSCALE=machine.tailnet-name.ts.net \
MAESTRO_TAILSCALE_BIN="/mnt/c/Program Files/Tailscale/tailscale.exe" \
npm start
```

The program prints the certificate and key to stdout, so it needs no access to the WSL filesystem. It does need WSL interop. Under a systemd user service use `deploy/tailscale-wsl.sh` as `MAESTRO_TAILSCALE_BIN` (docs/deploy.md).

On native Linux, `tailscale cert` needs permission to talk to `tailscaled` (for example `sudo tailscale set --operator=$USER`, once).

## Option 3: a reverse proxy

Leave the variables unset and put Caddy, nginx or similar **on the same machine** in front of `127.0.0.1:7777`:

```
maestro.example.com {
    reverse_proxy 127.0.0.1:7777
}
```

The session cookie is marked `Secure` when the proxy sends `X-Forwarded-Proto: https` (Caddy does by default). Do not let a proxy buffer `/api/stream` (server-sent events). Set `MAESTRO_PUBLIC_URL` so links point at the proxy. A proxy exposes the daemon to whoever can reach the proxy, and the token is then the only thing in the way.

## A server without Tailscale

The daemon listens only on loopback and the Tailscale address (design §8.2). On a machine without Tailscale, options 1 and 2 have nowhere to serve HTTPS (the daemon warns about this at startup): use option 3.
