import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildExportSvg,
  downloadDiagramPng,
  readDiagramTheme,
  type DiagramTheme,
  type RenderedDiagram,
} from "./exportDiagram";

const DARK_THEME: DiagramTheme = {
  vars: {
    "--pele-bg": "#17120f",
    "--pele-fg": "#fff4ec",
  },
  surface: "#17120f",
  glow: "rgba(243, 107, 33, 0.18)",
};

function diagram(overrides: Partial<RenderedDiagram> = {}): RenderedDiagram {
  return {
    svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 160" width="64" height="160">' +
      '<rect fill="var(--pele-surface,#f3f3f3)"/>' +
      '<text fill="var(--pele-fg,#1f1f1f)">A</text></svg>',
    width: 64,
    height: 160,
    theme: DARK_THEME,
    ...overrides,
  };
}

describe("buildExportSvg", () => {
  it("resolves pele variables to the theme's literal values", () => {
    const svg = buildExportSvg(diagram());
    expect(svg).toContain('fill="#fff4ec"');
    expect(svg).not.toContain("var(--pele-fg");
  });

  it("falls back to pele's own defaults when a variable is missing", () => {
    const svg = buildExportSvg(diagram(), {
      vars: {},
      surface: "#17120f",
      glow: "rgba(243, 107, 33, 0.18)",
    });
    expect(svg).toContain('fill="#f3f3f3"');
    expect(svg).toContain('fill="#1f1f1f"');
    expect(svg).not.toContain("var(--pele-");
  });

  it("bakes in the surface background and glow before the diagram", () => {
    const svg = buildExportSvg(diagram());
    const backdropAt = svg.indexOf('fill="#17120f"');
    const gradientAt = svg.indexOf("qwenpaw-export-glow");
    const contentAt = svg.indexOf('fill="#fff4ec"');
    expect(backdropAt).toBeGreaterThan(-1);
    expect(gradientAt).toBeGreaterThan(-1);
    expect(contentAt).toBeGreaterThan(gradientAt);
    expect(svg).toContain('stop-color="rgb(243, 107, 33)"');
    expect(svg).toContain('stop-opacity="0.18"');
  });
});

describe("readDiagramTheme", () => {
  it("reads --pele-* and --mermaid-* values from the element", () => {
    const el = document.createElement("div");
    el.style.setProperty("--pele-bg", "#123456");
    el.style.setProperty("--pele-fg", "#abcdef");
    el.style.setProperty("--mermaid-surface", "#fedcba");
    el.style.setProperty("--mermaid-accent-glow", "rgba(1, 2, 3, 0.5)");
    // jsdom's getComputedStyle does not surface inline custom properties.
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      getPropertyValue: (name: string) => el.style.getPropertyValue(name),
    } as CSSStyleDeclaration);
    const theme = readDiagramTheme(el);
    expect(theme.vars["--pele-bg"]).toBe("#123456");
    expect(theme.vars["--pele-fg"]).toBe("#abcdef");
    expect(theme.surface).toBe("#fedcba");
    expect(theme.glow).toBe("rgba(1, 2, 3, 0.5)");
    vi.restoreAllMocks();
  });

  it("falls back to the light defaults without an element", () => {
    const theme = readDiagramTheme(null);
    expect(theme.surface).toBe("#fffaf6");
    expect(theme.vars).toEqual({});
  });
});

describe("downloadDiagramPng", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("rasterizes at 2x and downloads block.png", async () => {
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    const createObjectURL = vi
      .fn()
      .mockReturnValueOnce("blob:svg")
      .mockReturnValueOnce("blob:png");
    vi.stubGlobal("URL", {
      createObjectURL,
      revokeObjectURL: vi.fn(),
    });
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      (callback) => {
        callback(new Blob(["png"], { type: "image/png" }));
      },
    );

    const ok = await downloadDiagramPng(diagram());

    expect(ok).toBe(true);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(anchorClick).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledTimes(2);
  });

  it("returns false when the SVG image fails to load", async () => {
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:svg"),
      revokeObjectURL: vi.fn(),
    });
    class BrokenImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onerror?.());
      }
    }
    vi.stubGlobal("Image", BrokenImage);

    await expect(downloadDiagramPng(diagram())).resolves.toBe(false);
  });
});
