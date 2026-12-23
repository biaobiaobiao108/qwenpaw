/**
 * openHtmlFile renders raw HTML previews across two shells:
 * pywebview (legacy desktop) and a sandboxed browser frame.
 * The workspace-backed flag decides whether native openers are used;
 * browser fallback must keep user HTML out of the console origin.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../api/authHeaders", () => ({
  buildAuthHeaders: () => ({ Authorization: "Bearer test" }),
}));

vi.mock("../api/modules/workspace", () => ({
  workspaceApi: {
    getHtmlFileUriUrl: vi.fn(
      (path: string, root: string) => `/api/html?path=${path}&root=${root}`,
    ),
  },
}));

const mockGetPyWebViewApi = vi.fn(() => undefined);
vi.mock("./pywebview", () => ({
  getPyWebViewApi: () => mockGetPyWebViewApi(),
}));

import { openHtmlFile } from "./openHtmlFile";
import { workspaceApi } from "../api/modules/workspace";

const baseOptions = {
  content: "<h1>hello</h1>",
  filePath: "report.html",
};

describe("openHtmlFile", () => {
  let openSpy: ReturnType<typeof vi.spyOn>;
  let createObjectURLSpy: ReturnType<typeof vi.spyOn>;
  let iframe: { tagName: string; srcdoc: string };
  let writeSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    createObjectURLSpy = vi.spyOn(URL, "createObjectURL");
    iframe = { tagName: "IFRAME", srcdoc: "" };
    writeSpy = vi.fn();
    const popup = {
      opener: window,
      document: {
        open: vi.fn(),
        write: writeSpy,
        close: vi.fn(),
        getElementById: () => iframe,
      },
    };
    openSpy = vi
      .spyOn(window, "open")
      .mockImplementation(() => popup as unknown as Window);
    mockGetPyWebViewApi.mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("opens user HTML only inside a sandboxed frame", () => {
    openHtmlFile({ ...baseOptions });
    expect(openSpy).toHaveBeenCalledWith("about:blank", "_blank");
    expect(writeSpy.mock.calls[0]?.[0]).toContain('sandbox="allow-scripts"');
    expect(iframe.srcdoc).toBe(baseOptions.content);
    expect(createObjectURLSpy).not.toHaveBeenCalled();
  });

  it("uses the sandboxed frame when workspace backed but no native shell", () => {
    openHtmlFile({ ...baseOptions, workspaceBacked: true });
    expect(iframe.srcdoc).toBe(baseOptions.content);
  });

  it("uses the pywebview bridge when workspace backed and available", async () => {
    const openWorkspaceHtml = vi.fn(() => Promise.resolve());
    mockGetPyWebViewApi.mockReturnValue({
      open_workspace_html: openWorkspaceHtml,
    } as any);
    openHtmlFile({ ...baseOptions, workspaceBacked: true, chatId: "chat-1" });
    expect(openWorkspaceHtml).toHaveBeenCalledWith(
      "/api/html?path=report.html&root=project",
      expect.objectContaining({
        Authorization: "Bearer test",
        "X-Chat-Id": "chat-1",
      }),
    );
    expect(createObjectURLSpy).not.toHaveBeenCalled();
  });

  it("passes the project dir header instead of chat id when there is no chat", async () => {
    const openWorkspaceHtml = vi.fn(() => Promise.resolve());
    mockGetPyWebViewApi.mockReturnValue({
      open_workspace_html: openWorkspaceHtml,
    } as any);
    openHtmlFile({
      ...baseOptions,
      workspaceBacked: true,
      projectDirOverride: "/data/proj",
    });
    const call = openWorkspaceHtml.mock.calls[0] as unknown[];
    const headers = call[1] as Record<string, string>;
    expect(headers["X-Session-Project-Dir"]).toBe("/data/proj");
    expect(headers).not.toHaveProperty("X-Chat-Id");
  });

  it("honors the workspace root option", () => {
    openHtmlFile({ ...baseOptions, root: "workspace" });
    expect(workspaceApi.getHtmlFileUriUrl).toHaveBeenCalledWith(
      "report.html",
      "workspace",
    );
  });

  it("does not crash when the native opener rejects", async () => {
    const openWorkspaceHtml = vi.fn(() => Promise.reject(new Error("nope")));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockGetPyWebViewApi.mockReturnValue({
      open_workspace_html: openWorkspaceHtml,
    } as any);
    openHtmlFile({ ...baseOptions, workspaceBacked: true });
    // Let the rejection settle
    await Promise.resolve();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
