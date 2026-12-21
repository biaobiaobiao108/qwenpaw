// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The vite.config.ts aliases @tauri-apps/api/core and @tauri-apps/plugin-dialog
// to src/test/tauri-mock.ts, which exports vi.fn() instances we can control directly.
import { invoke, isTauri, save } from "../test/tauri-mock";

import { downloadFileFromUrl } from "./downloadFileFromUrl";
import {
  openExternalAuthorization,
  openExternalLink,
  reserveExternalPopup,
} from "./openExternalLink";

describe("openExternalLink", () => {
  const windowOpen = vi.fn();
  const fetchMock = vi.fn();

  beforeEach(() => {
    invoke.mockReset();
    isTauri.mockReturnValue(false);
    invoke.mockResolvedValue(undefined);
    save.mockReset();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:download"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    windowOpen.mockReset();
    vi.spyOn(window, "open").mockImplementation(windowOpen);
    delete (window as any).pywebview;
    delete (window as any).__TAURI_INTERNALS__;
    localStorage.clear();
    (globalThis as any).VITE_API_BASE_URL = "";
    (globalThis as any).TOKEN = "";
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });


  it("opens platform authorization through pywebview without a popup", async () => {
    const openExternal = vi.fn();
    window.pywebview = {
      api: { open_external_link: openExternal },
    } as typeof window.pywebview;

    const popup = reserveExternalPopup(
      "qwenpaw-platform",
      "popup,width=760,height=760",
    );
    await openExternalAuthorization(
      "https://platform.agentscope.io/cli/login",
      popup,
    );

    expect(popup).toBeNull();
    expect(openExternal).toHaveBeenCalledWith(
      "https://platform.agentscope.io/cli/login",
    );
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("reserves a browser popup before opening platform authorization", async () => {
    const popup = {
      opener: {},
      closed: false,
      location: { replace: vi.fn() },
    } as unknown as Window;
    windowOpen.mockReturnValue(popup);

    const reserved = reserveExternalPopup(
      "qwenpaw-platform",
      "popup,width=760,height=760",
    );
    await openExternalAuthorization(
      "https://platform.agentscope.io/cli/login",
      reserved,
    );

    expect(windowOpen).toHaveBeenCalledWith(
      "about:blank",
      "qwenpaw-platform",
      "popup,width=760,height=760",
    );
    expect(popup.opener).toBeNull();
    expect(popup.location.replace).toHaveBeenCalledWith(
      "https://platform.agentscope.io/cli/login",
    );
  });

  it("rejects non-HTTP authorization URLs", async () => {
    await expect(
      openExternalAuthorization("javascript:alert(1)", null),
    ).rejects.toThrow("invalid_authorization_url");
    expect(invoke).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("reports browser popup blocking before starting authorization", () => {
    expect(() =>
      reserveExternalPopup("qwenpaw-platform", "popup,width=760,height=760"),
    ).toThrow("popup_blocked");
  });

  it("uses the pywebview bridge for the legacy desktop app", () => {
    const openExternal = vi.fn();
    (window as any).pywebview = {
      api: {
        open_external_link: openExternal,
      },
    };
    isTauri.mockReturnValue(true);

    openExternalLink("https://github.com/agentscope-ai/QwenPaw");

    expect(openExternal).toHaveBeenCalledWith(
      "https://github.com/agentscope-ai/QwenPaw",
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("does not send non-HTTP links to the legacy pywebview bridge", () => {
    const openExternal = vi.fn();
    (window as any).pywebview = {
      api: {
        open_external_link: openExternal,
      },
    };

    openExternalLink("mailto:support@example.com");

    expect(openExternal).not.toHaveBeenCalled();
    expect(windowOpen).toHaveBeenCalledWith(
      "mailto:support@example.com",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("ignores unsafe or fragment-only links", () => {
    openExternalLink("javascript:alert(1)");
    openExternalLink("#");

    expect(invoke).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("rejects ambiguous HTTP links without slashes before opening", () => {
    isTauri.mockReturnValue(true);

    openExternalLink("http:example.com");

    expect(invoke).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();
  });





  it("falls back to window.open in the web console", () => {
    openExternalLink("https://qwenpaw.agentscope.io/docs/intro?lang=en");

    expect(windowOpen).toHaveBeenCalledWith(
      "https://qwenpaw.agentscope.io/docs/intro?lang=en",
      "_blank",
      "noopener,noreferrer",
    );
  });


  it("uses window.open for backend-hosted browser consoles", () => {
    window.history.replaceState(null, "", "/console/inbox");

    openExternalLink("https://github.com/agentscope-ai/QwenPaw");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(windowOpen).toHaveBeenCalledWith(
      "https://github.com/agentscope-ai/QwenPaw",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("does not add auth query parameters to generic external links", () => {
    localStorage.setItem("qwenpaw_auth_token", "tok");

    openExternalLink("https://evil.example/api/foo");

    expect(windowOpen).toHaveBeenCalledWith(
      "https://evil.example/api/foo",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("resolves relative links before opening them", () => {
    openExternalLink("/docs/faq");

    expect(windowOpen).toHaveBeenCalledWith(
      "http://localhost:3000/docs/faq",
      "_blank",
      "noopener,noreferrer",
    );
  });


  it("uses the pywebview save bridge for legacy desktop downloads", async () => {
    const saveFile = vi.fn().mockResolvedValue(true);
    (window as any).pywebview = {
      api: {
        save_file: saveFile,
      },
    };

    await expect(
      downloadFileFromUrl(
        "/api/backups/abc/export",
        "Backup 2026-05-22 14:13.zip",
        {
          headers: { Authorization: "Bearer tok" },
          errorMessage: "Export failed",
        },
      ),
    ).resolves.toBeUndefined();

    expect(saveFile).toHaveBeenCalledWith(
      "http://localhost:3000/api/backups/abc/export",
      "Backup 2026-05-22 14_13.zip",
      { Authorization: "Bearer tok" },
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps legacy pywebview downloads backward-compatible without headers", async () => {
    const saveFile = vi.fn().mockResolvedValue(true);
    (window as any).pywebview = {
      api: {
        save_file: saveFile,
      },
    };

    await expect(
      downloadFileFromUrl("/api/backups/abc/export", "backup.zip"),
    ).resolves.toBeUndefined();

    expect(saveFile).toHaveBeenCalledWith(
      "http://localhost:3000/api/backups/abc/export",
      "backup.zip",
    );
  });




  it("does not add auth query parameters to external API-shaped downloads", async () => {
    localStorage.setItem("qwenpaw_auth_token", "tok");
    fetchMock.mockResolvedValue(new Response("zip"));

    await expect(
      downloadFileFromUrl("https://evil.example/api/export", "backup.zip", {
        headers: { "X-Agent-Id": "agent-a" },
      }),
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledWith("https://evil.example/api/export", {
      headers: { "X-Agent-Id": "agent-a" },
    });
  });

  it("rejects non-HTTP URLs before selecting a download runtime", async () => {
    isTauri.mockReturnValue(true);
    save.mockResolvedValue("C:\\Downloads\\mail.zip");

    await expect(
      downloadFileFromUrl("mailto:support@example.com", "mail.zip"),
    ).rejects.toThrow("Download URL is invalid");

    expect(save).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith(
      "download_backend_file",
      expect.anything(),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects ambiguous HTTP downloads without slashes", async () => {
    await expect(
      downloadFileFromUrl("http:example.com/export.zip", "backup.zip"),
    ).rejects.toThrow("Download URL is invalid");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith(
      "download_backend_file",
      expect.anything(),
    );
  });

});
