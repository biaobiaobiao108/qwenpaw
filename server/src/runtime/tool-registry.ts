// Port of runtime/tool_registry.py (plus the two governance
// validators it calls). The Python module-prefix auto-collection
// becomes an explicit module tag on defineToolDescriptor; the
// builtin prefix const is the TS tools directory.
import { occupancyConflict } from "./occupancy.ts";
import type { ToolExecutionContract } from "../agentscope/toolkit.ts";

export const ALLOWED_TOOL_TYPES: ReadonlySet<string> = new Set([
  "file",
  "network",
  "shell",
  "internal",
]);
export const ALLOWED_DEFAULT_POLICIES: ReadonlySet<string> = new Set([
  "allow",
  "ask",
  "deny",
  "",
]);

export class GovernanceRegistrationConflict extends Error {}

export function validateToolType(toolType: string): string {
  if (!ALLOWED_TOOL_TYPES.has(toolType)) {
    throw new GovernanceRegistrationConflict(
      `Invalid governance tool_type '${toolType}'; expected one of ${JSON.stringify([...ALLOWED_TOOL_TYPES].sort())}`,
    );
  }
  return toolType;
}

export function validateDefaultPolicy(defaultPolicy: string): string {
  const normalized = (defaultPolicy || "").trim().toLowerCase();
  if (!ALLOWED_DEFAULT_POLICIES.has(normalized)) {
    const allowed = [...ALLOWED_DEFAULT_POLICIES]
      .filter((p) => p !== "")
      .sort();
    throw new GovernanceRegistrationConflict(
      `Invalid governance default_policy '${defaultPolicy}'; expected one of ${JSON.stringify(allowed)} or empty`,
    );
  }
  return normalized;
}

export interface ToolGovernanceSpec {
  tool_type: string;
  target_param: string;
  pattern_param: string;
  policy_name: string;
  fail_without_sandbox: boolean;
  default_policy: string;
  policy_reason: string;
}

export const DEFAULT_GOVERNANCE: ToolGovernanceSpec = {
  tool_type: "",
  target_param: "",
  pattern_param: "",
  policy_name: "",
  fail_without_sandbox: false,
  default_policy: "",
  policy_reason: "",
};

export interface ToolUISpec {
  description: string;
  icon: string;
  display_to_user: boolean;
}

export const DEFAULT_TOOL_UI: ToolUISpec = {
  description: "",
  icon: "",
  display_to_user: true,
};

export type ToolFunc = (...args: never[]) => unknown;

export interface ToolDescriptor<F extends ToolFunc = ToolFunc> {
  name: string;
  func: F;
  enabled_by_default: boolean;
  requires_modes: readonly string[];
  requires_skills: readonly string[];
  requires_features: readonly string[];
  requires_sandbox: readonly string[];
  async_execution: boolean;
  execution: ToolExecutionContract;
  description: string;
  metadata: Record<string, unknown>;
  governance: ToolGovernanceSpec;
  ui: ToolUISpec;
  owner_plugin_id: string;
}

export class ToolRegistry {
  private readonly descs = new Map<string, ToolDescriptor>();

  register(desc: ToolDescriptor): void {
    if (
      typeof desc !== "object" ||
      desc === null ||
      typeof (desc as ToolDescriptor).name !== "string"
    ) {
      throw new TypeError(
        `register() requires a ToolDescriptor, got ${typeof desc}`,
      );
    }
    if (this.descs.has(desc.name)) {
      const existing = this.descs.get(desc.name) as ToolDescriptor;
      throw new Error(
        occupancyConflict("tool", desc.name, existing.owner_plugin_id || ""),
      );
    }
    this.descs.set(desc.name, desc);
  }

  registerMany(descs: Iterable<ToolDescriptor>): void {
    for (const d of descs) this.register(d);
  }

  unregister(name: string, expected?: ToolDescriptor | null): boolean {
    const current = this.descs.get(name);
    if (!current) return false;
    if (expected !== undefined && expected !== null && current !== expected)
      return false;
    this.descs.delete(name);
    return true;
  }

  get(name: string): ToolDescriptor | null {
    return this.descs.get(name) ?? null;
  }

  names(): string[] {
    return [...this.descs.keys()].sort();
  }

  defaultEnabledNames(): Set<string> {
    const out = new Set<string>();
    for (const [name, desc] of this.descs) {
      if (desc.enabled_by_default) out.add(name);
    }
    return out;
  }

  has(name: unknown): boolean {
    return typeof name === "string" && this.descs.has(name);
  }

  get size(): number {
    return this.descs.size;
  }

  filter(
    args: {
      active_modes?: Iterable<string> | null;
      active_skills?: Iterable<string> | null;
      enabled_features?: Iterable<string> | null;
      allowed?: Iterable<string> | null;
      denied?: Iterable<string> | null;
    } = {},
  ): ToolDescriptor[] {
    const modes = new Set(args.active_modes ?? []);
    const skills = new Set(args.active_skills ?? []);
    const features = new Set(args.enabled_features ?? []);
    const allow = new Set(args.allowed ?? []);
    const deny = new Set(args.denied ?? []);
    const out: ToolDescriptor[] = [];
    for (const desc of this.descs.values()) {
      if (deny.has(desc.name)) continue;
      if (allow.size > 0 && !allow.has(desc.name)) continue;
      if (!desc.enabled_by_default && !allow.has(desc.name)) continue;
      if (
        desc.requires_modes.length > 0 &&
        !desc.requires_modes.some((m) => modes.has(m))
      ) {
        continue;
      }
      if (
        desc.requires_skills.length > 0 &&
        !desc.requires_skills.some((s) => skills.has(s))
      ) {
        continue;
      }
      if (
        desc.requires_features.length > 0 &&
        !desc.requires_features.every((f) => features.has(f))
      ) {
        continue;
      }
      out.push(desc);
    }
    return out;
  }
}

// Global auto-collection, mirroring @tool_descriptor.

interface CollectedTool {
  func: ToolFunc;
  module: string;
}

const collected: CollectedTool[] = [];
const collectedIds = new Set<ToolFunc>();

export const BUILTIN_TOOLS_MODULE_PREFIX = "server/src/agents/tools/";

export function getBuiltinToolFuncs(
  prefix: string = BUILTIN_TOOLS_MODULE_PREFIX,
): ToolFunc[] {
  return collected
    .filter((c) => c.module.startsWith(prefix))
    .map((c) => c.func);
}

export function collectedToolFuncs(): ToolFunc[] {
  return collected.map((c) => c.func);
}

export function descriptorOf(fn: ToolFunc): ToolDescriptor | undefined {
  return (fn as { _tool_descriptor?: ToolDescriptor })._tool_descriptor;
}

export function getBuiltinToolDescriptors(
  prefix: string = BUILTIN_TOOLS_MODULE_PREFIX,
): ToolDescriptor[] {
  const out: ToolDescriptor[] = [];
  for (const c of collected) {
    if (!c.module.startsWith(prefix)) continue;
    const desc = descriptorOf(c.func);
    if (desc) out.push(desc);
  }
  return out;
}

export interface ToolDescriptorOptions {
  name?: string;
  enabled_by_default?: boolean;
  requires_modes?: readonly string[];
  requires_skills?: readonly string[];
  requires_features?: readonly string[];
  requires_sandbox?: readonly string[];
  async_execution?: boolean;
  side_effect?: ToolExecutionContract["sideEffect"];
  concurrency_safe?: boolean;
  safe_retry?: boolean;
  description?: string;
  module?: string;
  tool_type?: string;
  target_param?: string;
  pattern_param?: string;
  policy_name?: string;
  fail_without_sandbox?: boolean;
  default_policy?: string;
  policy_reason?: string;
  ui_description?: string;
  ui_icon?: string;
  display_to_user?: boolean;
  metadata?: Record<string, unknown>;
}

export function defineToolDescriptor<F extends ToolFunc>(
  fn: F,
  opts: ToolDescriptorOptions = {},
): ToolDescriptor<F> {
  const resolvedToolType = opts.tool_type
    ? validateToolType(opts.tool_type)
    : "";
  const descriptor: ToolDescriptor<F> = {
    name: opts.name ?? fn.name,
    func: fn,
    enabled_by_default: opts.enabled_by_default ?? true,
    requires_modes: opts.requires_modes ?? [],
    requires_skills: opts.requires_skills ?? [],
    requires_features: opts.requires_features ?? [],
    requires_sandbox: opts.requires_sandbox ?? [],
    async_execution:
      opts.async_execution ?? fn.constructor.name === "AsyncFunction",
    execution: {
      sideEffect: opts.side_effect ?? "external",
      concurrencySafe: opts.concurrency_safe ?? false,
      safeRetry: opts.safe_retry ?? false,
    },
    description:
      opts.description ??
      ((fn as { __doc__?: string }).__doc__ ?? "").trim().split("\n")[0] ??
      "",
    metadata: { ...(opts.metadata ?? {}) },
    governance: {
      tool_type: resolvedToolType,
      target_param: opts.target_param ?? "",
      pattern_param: opts.pattern_param ?? "",
      policy_name: opts.policy_name ?? "",
      fail_without_sandbox: opts.fail_without_sandbox ?? false,
      default_policy: validateDefaultPolicy(opts.default_policy ?? ""),
      policy_reason: opts.policy_reason ?? "",
    },
    ui: {
      description: opts.ui_description ?? "",
      icon: opts.ui_icon ?? "",
      display_to_user: opts.display_to_user ?? true,
    },
    owner_plugin_id: "",
  };
  (fn as { _tool_descriptor?: ToolDescriptor<F> })._tool_descriptor =
    descriptor;
  if (!collectedIds.has(fn)) {
    collectedIds.add(fn);
    collected.push({ func: fn, module: opts.module ?? "" });
  }
  return descriptor;
}
