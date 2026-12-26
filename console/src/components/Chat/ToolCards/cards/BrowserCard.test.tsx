// @vitest-environment jsdom
/** Contract tests for the single BrowserCard presentation. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ToolCallContent } from "../shared/types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}[${JSON.stringify(options)}]` : key,
  }),
}));

vi.mock("../shared", () => ({
  ToolCardShell: ({
    title,
    children,
    content,
  }: {
    title?: string;
    children?: React.ReactNode;
    content?: { status?: string };
  }) => (
    <div data-testid="unified-shell" data-status={content?.status}>
      <span data-testid="card-title">{title}</span>
      {children}
    </div>
  ),
  DefaultBlock: ({
    title,
    content,
    language,
  }: {
    title?: string;
    content?: string;
    language?: string;
  }) => (
    <pre data-testid={`block-${title}`} data-language={language}>
      {content}
    </pre>
  ),
}));

vi.mock("../shared/utils", () => ({
  stringifyResult: (result: unknown) => {
    if (typeof result === "string") return result;
    return result == null ? "" : JSON.stringify(result);
  },
}));

import BrowserCard, { isTeachingBrowserError } from "./BrowserCard";

const NO_PARAMS = undefined as unknown as Record<string, unknown>;

const createContent = (
  overrides: Partial<ToolCallContent> = {},
): ToolCallContent => ({
  type: "tool_call",
  id: "browser-1",
  name: "browser",
  status: "done",
  params: {},
  ...overrides,
});

describe("isTeachingBrowserError", () => {
  it("reads a retryable outcome as guidance", () => {
    expect(isTeachingBrowserError("[RETRYABLE] the selector moved")).toBe(true);
  });

  it("reads an ask-human outcome as guidance", () => {
    expect(isTeachingBrowserError("[ASK_HUMAN] needs credentials")).toBe(true);
  });

  it("ignores whitespace in front of the marker", () => {
    expect(isTeachingBrowserError("   [RETRYABLE] the selector moved")).toBe(
      true,
    );
  });

  it("does not read a plain failure as guidance", () => {
    expect(isTeachingBrowserError("[FAILED] page crashed")).toBe(false);
  });

  it("does not read an unmarked sentence as guidance", () => {
    expect(isTeachingBrowserError("retryable selector")).toBe(false);
  });

  it("does not read an empty result as guidance", () => {
    expect(isTeachingBrowserError("")).toBe(false);
  });
});

describe("BrowserCard", () => {
  it("renders a call without params", () => {
    render(<BrowserCard content={createContent({ params: NO_PARAMS })} />);

    expect(screen.getByTestId("unified-shell")).toBeInTheDocument();
  });

  it("titles the unified card with the browser tool name", () => {
    render(<BrowserCard content={createContent()} />);

    expect(screen.getByTestId("card-title").textContent).toBe(
      'tool.execute[{"tool":"browser"}]',
    );
  });

  it("shows the code the tool ran as a JavaScript block", () => {
    const code = "await page.click('#go')";
    render(<BrowserCard content={createContent({ params: { code } })} />);

    const block = screen.getByTestId("block-Code");
    expect(block.textContent).toBe(code);
    expect(block.getAttribute("data-language")).toBe("javascript");
  });

  it("omits the code block when the code param is not text", () => {
    render(<BrowserCard content={createContent({ params: { code: 42 } })} />);

    expect(screen.queryByTestId("block-Code")).toBeNull();
  });

  it("omits the code block when no code was sent", () => {
    render(<BrowserCard content={createContent()} />);

    expect(screen.queryByTestId("block-Code")).toBeNull();
  });

  it("shows the tool output as a text block", () => {
    render(
      <BrowserCard
        content={createContent({ result: "page title: QwenPaw" })}
      />,
    );

    const block = screen.getByTestId("block-Output");
    expect(block.textContent).toBe("page title: QwenPaw");
    expect(block.getAttribute("data-language")).toBe("text");
  });

  it("omits the output block when the tool returned nothing", () => {
    render(<BrowserCard content={createContent({ result: undefined })} />);

    expect(screen.queryByTestId("block-Output")).toBeNull();
  });

  it("paints a retryable failure as a completed call", () => {
    render(
      <BrowserCard
        content={createContent({
          status: "error",
          result: "[RETRYABLE] the selector moved",
        })}
      />,
    );

    expect(
      screen.getByTestId("unified-shell").getAttribute("data-status"),
    ).toBe("done");
  });

  it("paints an ask-human failure as a completed call", () => {
    render(
      <BrowserCard
        content={createContent({
          status: "error",
          result: "[ASK_HUMAN] needs credentials",
        })}
      />,
    );

    expect(
      screen.getByTestId("unified-shell").getAttribute("data-status"),
    ).toBe("done");
  });

  it("accepts whitespace in front of the teaching marker", () => {
    render(
      <BrowserCard
        content={createContent({
          status: "error",
          result: "  [RETRYABLE] the selector moved",
        })}
      />,
    );

    expect(
      screen.getByTestId("unified-shell").getAttribute("data-status"),
    ).toBe("done");
  });

  it("keeps a genuine failure as an error", () => {
    render(
      <BrowserCard
        content={createContent({ status: "error", result: "page crashed" })}
      />,
    );

    expect(
      screen.getByTestId("unified-shell").getAttribute("data-status"),
    ).toBe("error");
  });

  it("leaves a running call alone even when its partial output looks retryable", () => {
    render(
      <BrowserCard
        content={createContent({
          status: "calling",
          result: "[RETRYABLE] still working",
        })}
      />,
    );

    expect(
      screen.getByTestId("unified-shell").getAttribute("data-status"),
    ).toBe("calling");
  });
});
