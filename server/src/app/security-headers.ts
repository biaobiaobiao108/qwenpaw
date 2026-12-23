// Baseline response headers applied to the console HTML document.
// The app shell has one inline boot script and inline styles, loads
// Monaco workers from blob:, and renders model/user media from
// https and data URLs; the policy mirrors that surface. JSON and
// asset responses only get the sniffing/frame/referrer baseline.
export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "SAMEORIGIN",
};

export const HTML_CSP =
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-inline'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: https:; " +
  "media-src 'self' data: blob: https:; " +
  "font-src 'self' data:; " +
  "connect-src 'self' ws: wss:; " +
  "worker-src 'self' blob:; " +
  "object-src 'none'; " +
  "base-uri 'self'; " +
  "frame-ancestors 'self'; " +
  "form-action 'self'";

export function withSecurityHeaders(
  res: Response,
  _pathname: string,
): Response {
  const isHtml = (res.headers.get("content-type") ?? "").includes("text/html");
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  if (isHtml && !headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", HTML_CSP);
  }
  if (
    !headers.has("Cross-Origin-Opener-Policy") &&
    (res.headers.get("content-type") ?? "").includes("text/html")
  ) {
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
