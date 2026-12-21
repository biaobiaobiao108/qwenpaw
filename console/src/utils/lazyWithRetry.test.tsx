/**
 * lazyWithRetry / lazyImportWithRetry wrap React.lazy with chunk-load
 * recovery. Defects here break every page navigation on a flaky network.
 *
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { ChunkRecoverySuspense } from "../components/ChunkRecoverySuspense";

vi.mock("../pages/Settings/Debug", () => ({
  default: () => React.createElement("div", null, "base-debug-page"),
}));

import { lazyWithRetry, lazyImportWithRetry } from "./lazyWithRetry";
import { getFrontendBuildId } from "./chunkRecovery";

const Dummy = () => React.createElement("div", null, "loaded-page");

function renderLazy(Comp: React.ComponentType<unknown>) {
  return render(
    React.createElement(
      ChunkRecoverySuspense,
      { fallback: React.createElement("div", null, "loading...") },
      React.createElement(Comp),
    ),
  );
}

describe("lazyWithRetry", () => {
  beforeEach(() => {
  });

  it("loads the module through React.lazy", async () => {
    const factory = vi.fn(() => Promise.resolve({ default: Dummy }));
    const Comp = lazyWithRetry(factory);
    const { findByText } = renderLazy(Comp);
    await expect(findByText("loaded-page")).resolves.toBeTruthy();
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("falls back to the real module when the registry has nothing", async () => {
    const factory = () => Promise.resolve({ default: Dummy });
    const Comp = lazyWithRetry(factory, "Missing/Module");
    const { findByText } = renderLazy(Comp);
    await expect(findByText("loaded-page")).resolves.toBeTruthy();
  });
});

describe("lazyImportWithRetry", () => {
  beforeEach(() => {
  });

  it("throws a helpful error listing available keys for unknown paths", () => {
    expect(() => lazyImportWithRetry("../../pages/Nope/Missing")).toThrow(
      /No glob entry found/,
    );
  });

});

describe("reload allowance after a healthy page", () => {
  const reloadKey = "qwenpaw:chunk-reload-build";

  beforeEach(() => {
    sessionStorage.clear();
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("restores the allowance only after 60 seconds of committed content", async () => {
    const guard = JSON.stringify({
      build: getFrontendBuildId(),
      attempts: 2,
    });
    sessionStorage.setItem(reloadKey, guard);
    const Page = lazyWithRetry(() => Promise.resolve({ default: Dummy }));
    await act(async () => {
      renderLazy(Page);
    });
    expect(screen.getByText("loaded-page")).toBeVisible();
    await act(async () => {
      vi.advanceTimersByTime(59_999);
    });
    expect(sessionStorage.getItem(reloadKey)).toBe(guard);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(sessionStorage.getItem(reloadKey)).toBeNull();
  });
});
