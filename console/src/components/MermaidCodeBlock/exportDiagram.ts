// Export a rendered Pele diagram as a standalone PNG that matches the
// on-screen appearance: Pele colors are CSS variable references, so they
// are resolved to literal values from the live diagram container, and the
// container's surface background (plain color + top glow) is baked in.

export interface DiagramTheme {
  vars: Record<string, string>;
  surface: string;
  glow: string;
}

export interface RenderedDiagram {
  svg: string;
  width: number;
  height: number;
  theme: DiagramTheme;
}

const PELE_VARIABLES = [
  "--pele-bg",
  "--pele-fg",
  "--pele-muted",
  "--pele-line",
  "--pele-surface",
  "--pele-surface-alt",
  "--pele-border",
  "--pele-accent",
  "--pele-radius",
  "--pele-font-mono",
  "--pele-font",
] as const;

const FALLBACK_THEME: DiagramTheme = {
  vars: {},
  surface: "#fffaf6",
  glow: "rgba(243, 107, 33, 0.14)",
};

// Read the live --pele-*/--mermaid-* values from the diagram container so
// the export follows the current light/dark theme. A missing element or
// empty values (not defined in this context) fall back to the light theme.
export function readDiagramTheme(el: Element | null): DiagramTheme {
  if (!el) return { ...FALLBACK_THEME, vars: { ...FALLBACK_THEME.vars } };
  const style = getComputedStyle(el);
  const vars: Record<string, string> = {};
  for (const name of PELE_VARIABLES) {
    const value = style.getPropertyValue(name).trim();
    if (value) vars[name] = value;
  }
  const surface = style.getPropertyValue("--mermaid-surface").trim();
  const glow = style.getPropertyValue("--mermaid-accent-glow").trim();
  return {
    vars,
    surface: surface || FALLBACK_THEME.surface,
    glow: glow || FALLBACK_THEME.glow,
  };
}

function resolvePeleVars(svg: string, vars: Record<string, string>): string {
  return svg.replace(
    /var\(\s*(--pele-[\w-]+)\s*(?:,\s*([^)]*))?\)/g,
    (_match, name: string, fallback?: string) => {
      const value = vars[name];
      if (value) return value;
      return fallback?.trim() ?? _match;
    },
  );
}

// Split an rgba()/rgb() color into its color part and alpha so the glow
// can be expressed as an SVG gradient stop.
function splitColorAlpha(color: string): { color: string; alpha: number } {
  const rgba = color.trim().match(/^rgba?\(\s*([^)]+?)\s*\)$/i);
  if (!rgba) return { color: color.trim(), alpha: 1 };
  const parts = rgba[1].split(",").map((part) => part.trim());
  if (parts.length === 4) {
    return {
      color: `rgb(${parts[0]}, ${parts[1]}, ${parts[2]})`,
      alpha: Number.parseFloat(parts[3]) || 0,
    };
  }
  return { color: color.trim(), alpha: 1 };
}

export function buildExportSvg(
  diagram: RenderedDiagram,
  theme: DiagramTheme = diagram.theme,
): string {
  const resolved = resolvePeleVars(diagram.svg, theme.vars);
  const openEnd = resolved.indexOf(">");
  if (openEnd < 0) return resolved;
  const { color, alpha } = splitColorAlpha(theme.glow);
  const backdrop =
    `<defs><radialGradient id="qwenpaw-export-glow" cx="50%" cy="0%" r="55%">` +
    `<stop offset="0%" stop-color="${color}" stop-opacity="${alpha}"/>` +
    `<stop offset="100%" stop-color="${color}" stop-opacity="0"/>` +
    `</radialGradient></defs>` +
    `<rect x="0" y="0" width="100%" height="100%" fill="${theme.surface}"/>` +
    `<rect x="0" y="0" width="100%" height="100%" fill="url(#qwenpaw-export-glow)"/>`;
  return (
    resolved.slice(0, openEnd + 1) + backdrop + resolved.slice(openEnd + 1)
  );
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

// Rasterize the export SVG at 2x and download it as PNG. Returns false when
// rasterization is unavailable or fails, so callers can fall back to
// downloading the diagram source.
export async function downloadDiagramPng(
  diagram: RenderedDiagram,
  theme: DiagramTheme = diagram.theme,
  filename = "block.png",
  scale = 2,
): Promise<boolean> {
  try {
    const svg = buildExportSvg(diagram, theme);
    const svgUrl = URL.createObjectURL(
      new Blob([svg], { type: "image/svg+xml;charset=utf-8" }),
    );
    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("diagram image load failed"));
        img.src = svgUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(diagram.width * scale);
      canvas.height = Math.round(diagram.height * scale);
      const context = canvas.getContext("2d");
      if (!context) return false;
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/png"),
      );
      if (!blob) return false;
      saveBlob(blob, filename);
      return true;
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(svgUrl), 0);
    }
  } catch {
    return false;
  }
}
