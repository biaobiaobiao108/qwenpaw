import { describe, expect, it } from "vitest";
import { toolGroup } from "./toolPresentation";
import type { ToolInfo } from "../../../api/modules/tools";
const tool = { name: "read_file" } as ToolInfo;
describe("tool categories", () => {
  it("classifies builtins by their explicit catalog", () => {
    expect(toolGroup(tool)).toBe("files");
    expect(toolGroup({ name: "update_plan" } as ToolInfo)).toBe("planning");
    expect(toolGroup({ name: "recall_history" } as ToolInfo)).toBe("memory");
    expect(toolGroup({ name: "get_token_usage" } as ToolInfo)).toBe("budget");
    expect(toolGroup({ name: "run_tool_batch" } as ToolInfo)).toBe("execution");
    expect(toolGroup({ name: "wait_agent_tasks" } as ToolInfo)).toBe("agents");
  });
  it("does not infer plugin categories from a familiar tool name", () => {
    expect(toolGroup({ ...tool, source_plugin_id: "plugin" })).toBe("other");
  });
  it("uses the per-tool category and rejects unknown categories", () => {
    expect(
      toolGroup({ ...tool, source_plugin_id: "plugin", category: "web" }),
    ).toBe("web");
    expect(
      toolGroup({ ...tool, source_plugin_id: "plugin", category: "unknown" }),
    ).toBe("other");
  });
});
