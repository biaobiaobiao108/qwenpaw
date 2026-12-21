import React, { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantMarkdown } from "./AssistantMarkdown";

vi.mock("@agentscope-ai/design", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ConfigProvider: Object.assign(() => null, {
    ConfigContext: React.createContext({
      getPrefixCls: (name: string) => name,
    }),
  }),
}));

vi.mock("../../contexts/FontSizeContext", () => ({
  useEffectiveFontSize: () => 14,
}));
vi.mock("../../components/RenderableCodeBlock/RenderableCodeBlock", () => ({
  RenderableCodeBlock: ({ children }: { children: React.ReactNode }) => (
    <code>{children}</code>
  ),
}));

afterEach(() => {
  cleanup();
});

describe("segmented Markdown rendering", () => {
  it("preserves completed DOM while appending a mixed Markdown tail", () => {
    const prefix = Array.from(
      { length: 100 },
      (_, index) =>
        `## Section ${index}\n\n${"A paragraph with **emphasis**. ".repeat(
          20,
        )}\n\n`,
    ).join("");
    const content =
      prefix +
      "| Name | Value |\n| --- | --- |\n| Item | 1 |\n\n```text\ncode example\n```\n\nTail";
    const view = render(
      <AssistantMarkdown messageId="large" content={content} cursor={false} />,
    );
    const heading = screen.getByRole("heading", { name: "Section 0" });
    expect(view.container.querySelector("table")).toHaveTextContent("Item");
    expect(view.container.querySelector("code")).toHaveTextContent(
      "code example",
    );
    view.rerender(
      <AssistantMarkdown
        messageId="large"
        content={content + " continues"}
        cursor={false}
      />,
    );
    expect(screen.getByRole("heading", { name: "Section 0" })).toBe(heading);
    expect(view.container.textContent).toContain("Tail continues");
  });
});
