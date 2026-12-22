import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MermaidCodeBlock } from "./MermaidCodeBlock";

const peleMocks = vi.hoisted(() => ({
  render: vi.fn(() => ({ svg: "<svg>diagram</svg>" })),
}));

vi.mock("pele", () => ({
  render: peleMocks.render,
}));

describe("MermaidCodeBlock", () => {
  beforeEach(() => {
    peleMocks.render.mockClear();
    peleMocks.render.mockReturnValue({ svg: "<svg>diagram</svg>" });
  });

  it("renders the chart through pele", async () => {
    const { container } = render(<MermaidCodeBlock chart="graph TD; A-->B" />);
    await waitFor(() =>
      expect(container.querySelector("svg")?.textContent).toBe("diagram"),
    );
    expect(peleMocks.render).toHaveBeenCalledWith("graph TD; A-->B");
  });

  it("shows an alert when pele rejects the diagram", async () => {
    peleMocks.render.mockImplementation(() => {
      throw new Error("unsupported diagram");
    });
    const { container } = render(<MermaidCodeBlock chart="bogus" />);
    await waitFor(() =>
      expect(container.querySelector('[role="alert"]')).not.toBeNull(),
    );
    expect(container.textContent).toContain("Unable to render diagram");
    expect(container.textContent).toContain("unsupported diagram");
  });
});
