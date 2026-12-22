// Port of remote_access/proxy.py. Divergence: Python urllib
// getproxies() also reads macOS/Windows system proxy settings;
// TS reads environment variables only (http_proxy/https_proxy/
// all_proxy/ws_proxy/wss_proxy/socks_proxy + no_proxy), matching
// httpx trust_env behavior on Linux.

const WS_PROXY_PRIORITY: Record<string, string[]> = {
  wss: ["wss", "socks", "https", "all"],
  ws: ["ws", "socks", "https", "http", "all"],
};

interface ProxyEnv {
  [scheme: string]: string;
}

function envProxies(): ProxyEnv {
  const env = process.env;
  const pick = (...names: string[]): string | undefined => {
    for (const name of names) {
      const v = env[name] ?? env[name.toUpperCase()];
      if (v) return v;
    }
    return undefined;
  };
  const out: ProxyEnv = {};
  const map: Array<[string, string[]]> = [
    ["http", ["http_proxy"]],
    ["https", ["https_proxy"]],
    ["ws", ["ws_proxy"]],
    ["wss", ["wss_proxy"]],
    ["socks", ["socks_proxy", "all_proxy"]],
    ["all", ["all_proxy"]],
    ["no", ["no_proxy"]],
  ];
  for (const [scheme, names] of map) {
    const v = pick(...names);
    if (v) out[scheme] = v;
  }
  return out;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }
  // IPv4 loopback 127.0.0.0/8 and ::1.
  if (normalized === "::1") return true;
  const m = normalized.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const parts = m.slice(1).map(Number);
    if (parts.every((p) => p >= 0 && p <= 255)) {
      return parts[0] === 127;
    }
  }
  return false;
}

function bypasses(origin: URL, rules: string): boolean {
  const host = origin.hostname || "";
  const port =
    origin.port ||
    (["https", "wss"].includes(origin.protocol.replace(":", ""))
      ? "443"
      : "80");
  const scheme = origin.protocol.replace(":", "");
  if (scheme in WS_PROXY_PRIORITY && isLoopbackHost(host)) {
    return true;
  }
  for (const rawEntry of rules.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry === "*") return true;
    const sep = entry.lastIndexOf("://");
    let entryScheme = "";
    let authority = entry;
    if (sep >= 0) {
      entryScheme = entry.slice(0, sep);
      authority = entry.slice(sep + 3);
    }
    if (entryScheme && entryScheme !== scheme && entryScheme !== "all") {
      continue;
    }
    // Unbracketed IPv6 literal has no port; bracketed may have one.
    if (authority.split(":").length > 2 && !authority.startsWith("[")) {
      authority = `[${authority}]`;
    }
    let rule: URL;
    try {
      rule = new URL(`http://${authority}`);
    } catch {
      continue;
    }
    if (rule.port && rule.port !== port) continue;
    const name = rule.hostname || "";
    if (name.includes(":")) {
      if (host.includes(":") && name === host) return true;
    } else {
      const wildcard = name.startsWith("*");
      const suffix = wildcard ? name.slice(1) : name;
      if (name === "*" || host === suffix) return true;
      if (
        (wildcard || !entryScheme) &&
        host.endsWith(`.${suffix.replace(/^\./, "")}`)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function proxyForUrl(url: string): string | null {
  // Resolve a Platform or Relay proxy without changing the environment.
  let origin: URL;
  try {
    origin = new URL(url);
  } catch {
    return null;
  }
  const proxies = envProxies();
  if (bypasses(origin, proxies["no"] ?? "")) return null;
  const scheme = origin.protocol.replace(":", "");
  const schemes = WS_PROXY_PRIORITY[scheme] ?? [scheme, "all"];
  for (const candidate of schemes) {
    let proxy = proxies[candidate];
    if (!proxy) continue;
    if (candidate === "socks") {
      proxy = proxy.replace(/^http:\/\//, "");
    }
    if (proxy.includes("://")) return proxy;
    const protocol = candidate === "socks" ? "socks5h" : "http";
    return `${protocol}://${proxy}`;
  }
  return null;
}
