/** Fold discord.py-style proxy auth ("user:password") into the proxy
 * URL credentials; Bun fetch/WebSocket only accept a proxy URL. */
export function foldProxyAuth(
  proxy: string | null | undefined,
  auth: string | null | undefined,
): string | undefined {
  if (!proxy) return undefined;
  if (!auth) return proxy;
  const sep = auth.indexOf(":");
  const user = sep >= 0 ? auth.slice(0, sep) : auth;
  const password = sep >= 0 ? auth.slice(sep + 1) : "";
  try {
    const url = new URL(proxy);
    url.username = user;
    url.password = password;
    return url.toString();
  } catch {
    return proxy;
  }
}

/** Wrap a fetch so every call carries the Bun `proxy` init option. */
export function withProxyFetch(
  fetchFn: typeof fetch,
  proxyUrl: string | undefined,
): typeof fetch {
  if (!proxyUrl) return fetchFn;
  return ((url: string | URL | Request, init?: RequestInit) =>
    fetchFn(url, {
      ...(init ?? {}),
      proxy: proxyUrl,
    } as RequestInit)) as typeof fetch;
}
