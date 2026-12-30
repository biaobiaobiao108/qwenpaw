// Shared navigation-target policy for the browser engine and the
// validation proxy. Loopback and LAN targets stay allowed (local dev
// servers); cloud metadata and link-local targets never do. The proxy
// is the authoritative enforcement point because it binds its DNS
// answer to the TCP connection it opens (no rebinding window); the
// engine-side check exists for early, readable errors.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { BrowserError } from "./errors.ts";

export const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata",
  "instance-data",
]);

export function isBlockedBrowserIp(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith("::ffff:")) ip = ip.slice("::ffff:".length);
  const family = isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split(".").map((part) => Number(part));
    if (a === 169 && b === 254) return true;
    if (ip === "100.100.100.200") return true;
    if (ip === "192.0.0.192") return true;
    if (ip === "0.0.0.0") return true;
    return false;
  }
  if (family === 6) {
    if (ip === "::" || ip === "fd00:ec2::254") return true;
    const first = Number.parseInt(ip.split(":")[0] ?? "", 16);
    return Number.isFinite(first) && (first & 0xffc0) === 0xfe80;
  }
  return false;
}

export function blockedTargetError(
  reason: string,
  detail: string,
): BrowserError {
  return new BrowserError({
    category: "FATAL",
    cause: "api_misuse",
    suggestedAction:
      "Open an http(s) page, or a file inside the workspace. Cloud metadata and link-local addresses are blocked.",
    reason,
    detail,
  });
}

export async function assertHostAllowed(hostname: string): Promise<void> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTNAMES.has(host)) {
    throw blockedTargetError(
      "blocked navigation target",
      `host ${host} is blocked`,
    );
  }
  if (isIP(host) !== 0) {
    if (isBlockedBrowserIp(host)) {
      throw blockedTargetError(
        "blocked navigation target",
        `address ${host} is blocked`,
      );
    }
    return;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return;
  try {
    const resolved = await lookup(host, { all: true, verbatim: true });
    for (const answer of resolved) {
      if (isBlockedBrowserIp(answer.address)) {
        throw blockedTargetError(
          "blocked navigation target",
          `${host} resolves to blocked address ${answer.address}`,
        );
      }
    }
  } catch (err) {
    if (err instanceof BrowserError) throw err;
    // DNS failure surfaces as the proxy's or Chromium's own error.
  }
}

export type ResolvedTarget =
  | { status: "ok"; ip: string }
  | { status: "blocked" }
  | { status: "unresolvable" };

// Resolve once and return the concrete address to connect to, so the
// caller validates and dials the same IP (no second resolution).
export async function resolveAllowedIp(
  hostname: string,
): Promise<ResolvedTarget> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTNAMES.has(host)) return { status: "blocked" };
  if (isIP(host) !== 0) {
    return isBlockedBrowserIp(host)
      ? { status: "blocked" }
      : { status: "ok", ip: host };
  }
  if (host === "localhost") return { status: "ok", ip: "127.0.0.1" };
  try {
    const resolved = await lookup(host, { all: true, verbatim: true });
    for (const answer of resolved) {
      if (!isBlockedBrowserIp(answer.address)) {
        return { status: "ok", ip: answer.address };
      }
    }
    return { status: "blocked" };
  } catch {
    return { status: "unresolvable" };
  }
}
