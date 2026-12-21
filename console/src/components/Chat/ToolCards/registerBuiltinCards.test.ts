import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  adaptRegistryForV1: vi.fn(),
  registry: { alpha: {}, beta: {} },
}));

vi.mock("./cards", () => ({ BUILTIN_CARD_REGISTRY: h.registry }));

vi.mock("./adapters/v1Adapter", () => ({
  adaptRegistryForV1: h.adaptRegistryForV1,
}));

async function freshImport() {
  vi.resetModules();
  return import("./registerBuiltinCards");
}

beforeEach(() => {
  vi.clearAllMocks();
  h.adaptRegistryForV1.mockReturnValue({ alpha: "A", beta: "B" });
});

describe("getBuiltinToolRenderConfig", () => {
  it("adapts the builtin registry", async () => {
    const { getBuiltinToolRenderConfig } = await freshImport();
    expect(getBuiltinToolRenderConfig()).toEqual({ alpha: "A", beta: "B" });
    expect(h.adaptRegistryForV1).toHaveBeenCalledWith(h.registry);
  });

  it("computes once and returns the cached object", async () => {
    const { getBuiltinToolRenderConfig } = await freshImport();
    const first = getBuiltinToolRenderConfig();
    expect(getBuiltinToolRenderConfig()).toBe(first);
    expect(h.adaptRegistryForV1).toHaveBeenCalledTimes(1);
  });

  it("handles an empty adapted registry", async () => {
    h.adaptRegistryForV1.mockReturnValue({});
    const { getBuiltinToolRenderConfig } = await freshImport();
    expect(getBuiltinToolRenderConfig()).toEqual({});
  });
});
