// Port of security/tool_guard/engine.py orchestration. Default
// guardians are the four Python defaults (shared safety, file path,
// rule-based, shell evasion); each is constructed defensively like
// the Python static factory.
import { normalizePosixLineContinuations } from "../../utils/shell-normalization.ts";
import { ToolGuardResult, type GuardFinding } from "./models.ts";
import { FilePathToolGuardian } from "./guardians/file-guardian.ts";
import type { GuardianContext } from "./guardians/context.ts";
import {
  RuleBasedToolGuardian,
  SharedSafetyToolGuardian,
} from "./guardians/rule-guardian.ts";
import { ShellEvasionGuardian } from "./guardians/shell-evasion-guardian.ts";
import {
  resolveAutoDeniedRules,
  resolveDeniedTools,
  resolveGuardedTools,
  type ToolGuardConfigLike,
} from "./utils.ts";

export interface BaseToolGuardian {
  readonly name: string;
  readonly alwaysRun: boolean;
  guard(toolName: string, params: Record<string, unknown>): GuardFinding[];
  reload?: () => void;
}

const TRUE_STRINGS = new Set(["true", "1", "yes"]);

export function guardEnabled(
  cfg?: (ToolGuardConfigLike & { enabled?: boolean }) | null,
): boolean {
  const envVal = process.env["QWENPAW_TOOL_GUARD_ENABLED"];
  if (envVal !== undefined && envVal !== "") {
    return TRUE_STRINGS.has(envVal.toLowerCase());
  }
  if (cfg && typeof cfg.enabled === "boolean") return cfg.enabled;
  return true;
}

export interface ToolGuardEngineOptions {
  guardians?: BaseToolGuardian[];
  enabled?: boolean;
  config?: ToolGuardConfigLike | null;
  guardianContext?: GuardianContext | null;
}

export function defaultGuardians(
  ctx?: GuardianContext | null,
): BaseToolGuardian[] {
  const guardians: BaseToolGuardian[] = [];
  const c = ctx ?? null;
  const makers: Array<() => BaseToolGuardian> = [
    () => new SharedSafetyToolGuardian(c),
    () => new FilePathToolGuardian({ ctx: c }),
    () => new RuleBasedToolGuardian({ ctx: c }),
    () => new ShellEvasionGuardian(c),
  ];
  for (const make of makers) {
    try {
      guardians.push(make());
    } catch (exc) {
      console.warn(
        `Failed to initialise tool guardian: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
  return guardians;
}

export class ToolGuardEngine {
  private _enabled: boolean;
  private readonly guardians: BaseToolGuardian[];
  private guardedTools: Set<string> | null;
  private deniedTools: Set<string>;
  private autoDeniedRules: Set<string>;
  private readonly config: ToolGuardConfigLike | null;

  constructor(opts: ToolGuardEngineOptions = {}) {
    this.config = opts.config ?? null;
    this._enabled =
      opts.enabled !== undefined ? opts.enabled : guardEnabled(this.config);
    this.guardians =
      opts.guardians !== undefined
        ? [...opts.guardians]
        : defaultGuardians(opts.guardianContext ?? null);
    this.guardedTools = resolveGuardedTools(undefined, this.config);
    this.deniedTools = resolveDeniedTools(undefined, this.config);
    this.autoDeniedRules = resolveAutoDeniedRules(undefined, this.config);
  }

  registerGuardian(guardian: BaseToolGuardian): void {
    this.guardians.push(guardian);
  }

  unregisterGuardian(name: string): boolean {
    const before = this.guardians.length;
    const kept = this.guardians.filter((g) => g.name !== name);
    this.guardians.length = 0;
    this.guardians.push(...kept);
    return this.guardians.length < before;
  }

  get guardianNames(): string[] {
    return this.guardians.map((g) => g.name);
  }

  get enabled(): boolean {
    return this._enabled;
  }
  set enabled(value: boolean) {
    this._enabled = value;
  }

  get guardedToolsSet(): Set<string> | null {
    return this.guardedTools;
  }
  get deniedToolsSet(): Set<string> {
    return this.deniedTools;
  }
  get autoDeniedRulesSet(): Set<string> {
    return this.autoDeniedRules;
  }

  reloadToolSets(cfg?: ToolGuardConfigLike | null): void {
    const source = cfg ?? this.config;
    this.guardedTools = resolveGuardedTools(undefined, source);
    this.deniedTools = resolveDeniedTools(undefined, source);
    this.autoDeniedRules = resolveAutoDeniedRules(undefined, source);
  }

  reloadRules(cfg?: ToolGuardConfigLike | null): void {
    for (const g of this.guardians) g.reload?.();
    this.reloadToolSets(cfg);
  }

  isDenied(toolName: string): boolean {
    return this.deniedTools.has(toolName);
  }

  shouldAutoDenyResult(result: ToolGuardResult | null): boolean {
    if (
      result === null ||
      result.findings.length === 0 ||
      this.autoDeniedRules.size === 0
    ) {
      return false;
    }
    return result.findings.some((f) => this.autoDeniedRules.has(f.rule_id));
  }

  isGuarded(toolName: string): boolean {
    if (this.guardedTools === null) return true;
    return this.guardedTools.has(toolName);
  }

  guard(
    toolName: string,
    params: Record<string, unknown>,
    opts: { onlyAlwaysRun?: boolean } = {},
  ): ToolGuardResult | null {
    if (!this._enabled) return null;
    const t0 = performance.now() / 1000;
    const result = new ToolGuardResult({ tool_name: toolName, params });
    let guardianParams = params;
    if (toolName === "execute_shell_command") {
      const command = params["command"];
      if (typeof command === "string") {
        const normalized = normalizePosixLineContinuations(command);
        if (normalized !== command) {
          guardianParams = { ...params, command: normalized };
        }
      }
    }
    const guardians = opts.onlyAlwaysRun
      ? this.guardians.filter((g) => g.alwaysRun)
      : this.guardians;
    for (const guardian of guardians) {
      try {
        const findings = guardian.guard(toolName, guardianParams);
        result.findings.push(...findings);
        result.guardians_used.push(guardian.name);
      } catch (exc) {
        const message = exc instanceof Error ? exc.message : String(exc);
        console.warn(
          `Tool guardian '${guardian.name}' failed on tool '${toolName}': ${message}`,
        );
        result.guardians_failed.push({ name: guardian.name, error: message });
      }
    }
    result.guard_duration_seconds = performance.now() / 1000 - t0;
    return result;
  }
}

let engineInstance: ToolGuardEngine | null = null;

export function getGuardEngine(ctx?: GuardianContext | null): ToolGuardEngine {
  if (engineInstance === null)
    engineInstance = new ToolGuardEngine({ guardianContext: ctx ?? null });
  return engineInstance;
}

export function setGuardEngineForTest(engine: ToolGuardEngine | null): void {
  engineInstance = engine;
}
