import { execFile } from "node:child_process";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** True for an IPv4 address in Tailscale's CGNAT range 100.64.0.0/10. */
export function isTailscaleIPv4(ip: string): boolean {
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(ip);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

/** `tailscale ip -4` (1 s timeout), else an interface address in 100.64.0.0/10, else null. */
export async function detectTailscaleIP(): Promise<string | null> {
  const fromCli = await new Promise<string | null>((resolve) => {
    execFile("tailscale", ["ip", "-4"], { timeout: 1000 }, (err, stdout) => {
      if (err) return resolve(null);
      const ip = stdout.split(/\s+/).find(isTailscaleIPv4);
      resolve(ip ?? null);
    });
  });
  if (fromCli) return fromCli;
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === "IPv4" && isTailscaleIPv4(a.address)) return a.address;
  }
  return null;
}

/**
 * Short TCP connect probe. Under WSL2 mirrored networking a connect to a closed port can hang
 * instead of being refused, so this always resolves within timeoutMs (design §8.2).
 */
export function tcpProbe(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/** Load the bearer token, generating it (0600) on first run. */
export function loadOrCreateToken(tokenPath: string): { token: string; created: boolean } {
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(tokenPath)) {
    fs.chmodSync(tokenPath, 0o600);
    return { token: fs.readFileSync(tokenPath, "utf8").trim(), created: false };
  }
  const token = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(tokenPath, token + "\n", { mode: 0o600, flag: "wx" });
  return { token, created: true };
}

export function tokenEquals(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
