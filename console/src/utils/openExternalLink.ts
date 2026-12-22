/* eslint-disable no-restricted-syntax -- popup/blob handling lives here by design */
/**
 * External link opener for browser and the legacy pywebview shell.
 */
import { getPyWebViewApi } from "./pywebview";

const URL_WITH_SCHEME_RE = /^[a-z][a-z\d+\-.]*:/i;
const HTTP_PROTOCOLS = new Set(["http:", "https:"]);
const SUPPORTED_EXTERNAL_PROTOCOLS = new Set([
  "http:",
  "https:",
  "mailto:",
  "tel:",
]);
type ExternalLinkRuntime = "pywebview" | "browser";

function hasHttpUrlPrefix(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Resolve absolute and app-relative URLs while ignoring empty or hash-only links. */
export function resolveExternalUrl(url: string): string | null {
  const trimmedUrl = url.trim();
  if (!trimmedUrl || trimmedUrl.startsWith("#")) {
    return null;
  }

  try {
    if (URL_WITH_SCHEME_RE.test(trimmedUrl)) {
      return trimmedUrl;
    }
    return new URL(trimmedUrl, window.location.origin).toString();
  } catch {
    return null;
  }
}

function protocolOf(url: string): string {
  return new URL(url).protocol;
}

/** Return true when a resolved URL is HTTP(S), the legacy desktop bridge's scope. */
export function isHttpExternalUrl(url: string): boolean {
  try {
    return hasHttpUrlPrefix(url) && HTTP_PROTOCOLS.has(protocolOf(url));
  } catch {
    return false;
  }
}

function isSupportedExternalUrl(url: string): boolean {
  try {
    const protocol = protocolOf(url);
    if (HTTP_PROTOCOLS.has(protocol)) {
      return hasHttpUrlPrefix(url);
    }
    return SUPPORTED_EXTERNAL_PROTOCOLS.has(protocol);
  } catch {
    return false;
  }
}

/** Resolve an input URL only if its protocol is safe to hand to external openers. */
export function resolveSupportedExternalUrl(url: string): string | null {
  const resolvedUrl = resolveExternalUrl(url);
  if (!resolvedUrl || !isSupportedExternalUrl(resolvedUrl)) {
    return null;
  }

  return resolvedUrl;
}

// The legacy pywebview bridge has its own opener; otherwise use the browser.
/** No desktop shell is bundled; kept for callers that probe the runtime. */
export function isDesktopTauriRuntime(): boolean {
  return false;
}

/** Choose which runtime should handle a validated external URL. */
function detectExternalLinkRuntime(fullUrl: string): ExternalLinkRuntime {
  const pywebviewApi = getPyWebViewApi();
  if (pywebviewApi?.open_external_link && isHttpExternalUrl(fullUrl)) {
    return "pywebview";
  }

  return "browser";
}

/**
 * Open a supported external URL in the OS/browser-appropriate target.
 * Desktop bridge failures are logged asynchronously because clicks are
 * fire-and-forget from the UI's perspective.
 */
export function openExternalLink(
  url: string,
  target: string = "_blank",
  features: string = "noopener,noreferrer",
): void {
  if (!url) return;

  const fullUrl = resolveSupportedExternalUrl(url);
  if (!fullUrl) {
    return;
  }

  const runtime = detectExternalLinkRuntime(fullUrl);

  switch (runtime) {
    case "pywebview": {
      getPyWebViewApi()?.open_external_link?.(fullUrl);
      return;
    }
    case "browser":
      window.open(fullUrl, target, features);
  }
}

/** Reserve a browser popup before an authorization request completes. */
export function reserveExternalPopup(
  target: string,
  features: string,
  blockedMessage: string = "popup_blocked",
): Window | null {
  if (getPyWebViewApi()?.open_external_link) {
    return null;
  }

  const popup = window.open("about:blank", target, features);
  if (!popup) throw new Error(blockedMessage);
  popup.opener = null;
  return popup;
}

/** Open an HTTP(S) authorization URL in a reserved popup or native browser. */
export async function openExternalAuthorization(
  url: string,
  popup: Window | null,
): Promise<void> {
  const fullUrl = resolveSupportedExternalUrl(url);
  if (!fullUrl || !isHttpExternalUrl(fullUrl)) {
    throw new Error("invalid_authorization_url");
  }

  if (popup) {
    if (popup.closed) throw new Error("popup_blocked");
    popup.location.replace(fullUrl);
    return;
  }

  await openExternalLinkChecked(fullUrl);
}

/** Await desktop handoff so authorization UIs can report native opener failures. */
export async function openExternalLinkChecked(url: string): Promise<void> {
  const fullUrl = resolveSupportedExternalUrl(url);
  if (!fullUrl) throw new Error("external_open_failed");
  try {
    switch (detectExternalLinkRuntime(fullUrl)) {
      case "pywebview":
        await getPyWebViewApi()?.open_external_link?.(fullUrl);
        return;
      case "browser":
        window.open(fullUrl, "_blank", "noopener,noreferrer");
    }
  } catch {
    throw new Error("external_open_failed");
  }
}
