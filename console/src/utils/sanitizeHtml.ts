import DOMPurify from "dompurify";

type Purifier = {
  sanitize: (html: string, config?: Record<string, unknown>) => string;
};

let cached: Purifier | null | undefined;

function loadPurifier(): Purifier | null {
  if (cached !== undefined) return cached;
  const candidate = DOMPurify as unknown as Partial<Purifier> &
    ((window: Window) => Purifier);
  if (typeof candidate.sanitize === "function") {
    cached = candidate as Purifier;
    return cached;
  }
  if (typeof window !== "undefined" && typeof candidate === "function") {
    const created = (candidate as (w: Window) => Purifier)(window);
    if (created && typeof created.sanitize === "function") {
      cached = created;
      return cached;
    }
  }
  cached = null;
  return null;
}

// Sanitizes library-generated HTML (Pele SVG, KaTeX markup) before
// it reaches dangerouslySetInnerHTML. Fails closed: without a DOM
// purifier (SSR, exotic embed) the result is empty rather than raw.
export function sanitizeHtml(
  html: string,
  config?: Record<string, unknown>,
): string {
  const purifier = loadPurifier();
  if (!purifier) return "";
  return purifier.sanitize(html, config);
}

export function sanitizeSvg(svg: string): string {
  return sanitizeHtml(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
  });
}

export function sanitizeMathHtml(html: string): string {
  return sanitizeHtml(html, {
    USE_PROFILES: { html: true, mathMl: true, svg: true },
  });
}
