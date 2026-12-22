// Port of agents/tools/migration_compatibility.py. Python's
// portability adaptation context was removed, so _context() always
// raises and every tool returns the same JSON error payload; the
// port preserves that behavior and registry shape exactly.
import type { Tool } from "../../agentscope/toolkit.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";

function invokeRemovedContext(): string {
  return JSON.stringify({
    ok: false,
    error: "RuntimeError: portability adaptation was removed",
  });
}

async function migrationCompatInspectTool(): Promise<string> {
  return invokeRemovedContext();
}

async function migrationCompatReadFileTool(): Promise<string> {
  return invokeRemovedContext();
}

async function migrationCompatWriteFileTool(): Promise<string> {
  return invokeRemovedContext();
}

async function migrationCompatUpdateTool(): Promise<string> {
  return invokeRemovedContext();
}

async function migrationCompatFinalizeTool(): Promise<string> {
  return invokeRemovedContext();
}

const str = { type: "string" };

export const migrationCompatInspectToolDef: Tool = {
  name: "migration_compat_inspect",
  description: "Inspect one staged asset and current QwenPaw capabilities.",
  parameters: {
    type: "object",
    properties: { asset_key: str },
    required: ["asset_key"],
  },
  execute: migrationCompatInspectTool,
};

export const migrationCompatReadFileToolDef: Tool = {
  name: "migration_compat_read_file",
  description: "Read one staged asset file; paginate until has_more=false.",
  parameters: {
    type: "object",
    properties: {
      asset_key: str,
      relative_path: str,
      start_line: { type: "integer" },
      end_line: { type: "integer" },
    },
    required: ["asset_key", "relative_path"],
  },
  execute: migrationCompatReadFileTool,
};

export const migrationCompatWriteFileToolDef: Tool = {
  name: "migration_compat_write_file",
  description: "Create or overwrite one text file inside a repair asset.",
  parameters: {
    type: "object",
    properties: { asset_key: str, relative_path: str, content: str },
    required: ["asset_key", "relative_path", "content"],
  },
  execute: migrationCompatWriteFileTool,
};

export const migrationCompatUpdateToolDef: Tool = {
  name: "migration_compat_update",
  description: "Update one allowlisted MCP or scheduled-task field.",
  parameters: {
    type: "object",
    properties: { asset_key: str, field: str, value_json: str },
    required: ["asset_key", "field", "value_json"],
  },
  execute: migrationCompatUpdateTool,
};

export const migrationCompatFinalizeToolDef: Tool = {
  name: "migration_compat_finalize",
  description:
    "Run the final native test and promote the fully repaired asset on pass.",
  parameters: {
    type: "object",
    properties: { asset_key: str, reason: str },
    required: ["asset_key", "reason"],
  },
  execute: migrationCompatFinalizeTool,
};

export const migrationCompatTools: Tool[] = [
  migrationCompatInspectToolDef,
  migrationCompatReadFileToolDef,
  migrationCompatWriteFileToolDef,
  migrationCompatUpdateToolDef,
  migrationCompatFinalizeToolDef,
];

const COMMON = {
  module: "server/src/agents/tools/migration-compatibility.ts",
  tool_type: "internal",
  default_policy: "allow",
  display_to_user: false,
  enabled_by_default: false,
  async_execution: true,
  metadata: { self_authorizing_request_opt_in: true },
};

defineToolDescriptor(migrationCompatInspectTool, {
  ...COMMON,
  name: "migration_compat_inspect",
  description: "Inspect one staged asset and current QwenPaw capabilities.",
});

defineToolDescriptor(migrationCompatReadFileTool, {
  ...COMMON,
  name: "migration_compat_read_file",
  description: "Read one staged asset file; paginate until has_more=false.",
});

defineToolDescriptor(migrationCompatWriteFileTool, {
  ...COMMON,
  name: "migration_compat_write_file",
  description: "Create or overwrite one text file inside a repair asset.",
});

defineToolDescriptor(migrationCompatUpdateTool, {
  ...COMMON,
  name: "migration_compat_update",
  description: "Update one allowlisted MCP or scheduled-task field.",
});

defineToolDescriptor(migrationCompatFinalizeTool, {
  ...COMMON,
  name: "migration_compat_finalize",
  description:
    "Run the final native test and promote the fully repaired asset on pass.",
});
