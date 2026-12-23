import { describe, expect, test } from "bun:test";
import {
  ToolRegistry,
  defineToolDescriptor,
  getBuiltinToolFuncs,
  validateDefaultPolicy,
  validateToolType,
  collectedToolFuncs,
  type ToolDescriptor,
} from "./tool-registry.ts";

function desc(
  name: string,
  over: Partial<ToolDescriptor> = {},
): ToolDescriptor {
  return {
    name,
    func: (() => undefined) as never,
    enabled_by_default: true,
    requires_modes: [],
    requires_skills: [],
    requires_features: [],
    requires_sandbox: [],
    async_execution: false,
    execution: {
      sideEffect: "external",
      concurrencySafe: false,
      safeRetry: false,
    },
    description: "",
    metadata: {},
    governance: {
      tool_type: "",
      target_param: "",
      pattern_param: "",
      policy_name: "",
      fail_without_sandbox: false,
      default_policy: "",
      policy_reason: "",
    },
    ui: { description: "", icon: "", display_to_user: true },
    owner_plugin_id: "",
    ...over,
  };
}

describe("ToolRegistry", () => {
  test("register, duplicate conflict naming owner, unregister identity", () => {
    const registry = new ToolRegistry();
    const mine = desc("read_file", { owner_plugin_id: "plugin-a" });
    registry.register(mine);
    expect(() => registry.register(desc("read_file"))).toThrow(
      "tool 'read_file' already registered by plugin 'plugin-a'",
    );
    expect(registry.has("read_file")).toBe(true);
    expect(registry.size).toBe(1);
    expect(registry.unregister("read_file", desc("read_file"))).toBe(false);
    expect(registry.unregister("read_file", mine)).toBe(true);
    expect(registry.unregister("read_file")).toBe(false);
    expect(() => registry.register({} as ToolDescriptor)).toThrow(TypeError);
  });

  test("filter gates: denied wins, allowed restricts, features subset", () => {
    const registry = new ToolRegistry();
    registry.registerMany([
      desc("plain"),
      desc("off-by-default", { enabled_by_default: false }),
      desc("needs-mode", { requires_modes: ["coding"] }),
      desc("needs-skill", { requires_skills: ["pdf"] }),
      desc("needs-two-features", { requires_features: ["a", "b"] }),
    ]);
    const names = (ds: ToolDescriptor[]) => ds.map((d) => d.name);
    expect(names(registry.filter())).toEqual(["plain"]);
    expect(
      names(registry.filter({ allowed: ["plain", "off-by-default"] })),
    ).toEqual(["plain", "off-by-default"]);
    expect(
      names(
        registry.filter({
          active_modes: ["coding"],
          active_skills: ["pdf"],
          enabled_features: ["a", "b"],
        }),
      ),
    ).toEqual(["plain", "needs-mode", "needs-skill", "needs-two-features"]);
    expect(
      names(
        registry.filter({
          active_modes: ["coding"],
          enabled_features: ["a"],
        }),
      ),
    ).toEqual(["plain", "needs-mode"]);
    expect(
      names(
        registry.filter({
          active_modes: ["coding"],
          denied: ["needs-mode"],
        }),
      ),
    ).toEqual(["plain"]);
    expect([...registry.defaultEnabledNames()].sort()).toEqual([
      "needs-mode",
      "needs-skill",
      "needs-two-features",
      "plain",
    ]);
  });

  test("defineToolDescriptor validates governance and collects", () => {
    const fn = () => 1;
    const descriptor = defineToolDescriptor(fn, {
      module: "server/src/agents/tools/demo.ts",
      tool_type: "file",
      default_policy: "ASK",
    });
    expect(descriptor.name).toBe("fn");
    expect(descriptor.governance.default_policy).toBe("ask");
    expect(getBuiltinToolFuncs()).toContain(fn);
    expect(collectedToolFuncs()).toContain(fn);
    const outsider = () => 2;
    defineToolDescriptor(outsider, { module: "elsewhere/x.ts" });
    expect(getBuiltinToolFuncs()).not.toContain(outsider);
    expect(() => validateToolType("bogus")).toThrow(
      "Invalid governance tool_type",
    );
    expect(() => validateDefaultPolicy("bog")).toThrow(
      "Invalid governance default_policy",
    );
  });
});
