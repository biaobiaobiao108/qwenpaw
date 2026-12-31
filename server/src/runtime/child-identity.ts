import { readFileSync } from "node:fs";

// Low-privilege child identities. When the server process holds
// CAP_KILL/CAP_SETUID/CAP_SETGID (file capabilities on the bun
// binary in the container image, or simply running as root), shell
// and fetch children spawn under different uids than the server.
// The kernel then enforces the boundary that static text analysis
// cannot: a child cannot signal the server regardless of how the
// target pid is produced, and the server (CAP_KILL) can still
// reclaim its children. Without those capabilities this resolves
// to null and callers fall back to same-uid spawns plus the static
// shell guard.
export interface ChildIdentity {
  uid: number;
  gid: number;
}

const CAP_KILL = 5n;
const CAP_SETGID = 6n;
const CAP_SETUID = 7n;

export function parseCapEff(statusText: string): bigint | undefined {
  const match = /^CapEff:\s*([0-9a-fA-F]+)\s*$/m.exec(statusText);
  if (!match) return undefined;
  try {
    return BigInt(`0x${match[1] as string}`);
  } catch {
    return undefined;
  }
}

export function hasChildCapabilities(capEff: bigint | undefined): boolean {
  if (capEff === undefined) return false;
  const required = (1n << CAP_KILL) | (1n << CAP_SETGID) | (1n << CAP_SETUID);
  return (capEff & required) === required;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return fallback;
  return Number.parseInt(raw.trim(), 10);
}

const identityCache = new Map<string, ChildIdentity | null>();

export function resolveChildIdentity(
  kind: "shell" | "fetch",
): ChildIdentity | null {
  const cached = identityCache.get(kind);
  if (cached !== undefined) return cached;
  let identity: ChildIdentity | null = null;
  const getuid = (process as { getuid?: () => number }).getuid;
  if (typeof getuid === "function") {
    let capEff: bigint | undefined;
    try {
      capEff = parseCapEff(readFileSync("/proc/self/status", "utf8"));
    } catch {
      capEff = undefined;
    }
    if (hasChildCapabilities(capEff)) {
      const uid =
        kind === "shell"
          ? envInt("QWENPAW_CHILD_UID", 10002)
          : envInt("QWENPAW_FETCH_UID", 10003);
      const gid =
        kind === "shell"
          ? envInt("QWENPAW_CHILD_GID", uid)
          : envInt("QWENPAW_FETCH_GID", uid);
      if (uid !== getuid()) identity = { uid, gid };
    }
  }
  identityCache.set(kind, identity);
  return identity;
}

// Set by the container entrypoint after it installs owner-match
// egress rules for the fetch uid. When active, the kernel judges
// every outbound connection by destination IP, so the app-layer
// DNS pre-check in web-fetch is redundant and skipped on the
// direct spawn path (sandboxed runs keep the pre-check).
export function egressFirewallActive(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env["QWENPAW_EGRESS_FIREWALL"] === "1";
}
