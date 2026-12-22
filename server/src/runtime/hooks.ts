// Port of runtime/hooks.py: runtime-orchestration hooks executed
// by Runtime.run() around the fixed build/execute steps.
import {
  SESSION_SAVE_SUCCEEDED_KEY,
  TURN_COMMIT_KEY,
} from "./session-signals.ts";
import { occupancyConflict } from "./occupancy.ts";
import { Phase } from "./phases.ts";

export const HookAction = {
  Continue: "continue",
  ShortCircuit: "short_circuit",
  SkipAgent: "skip_agent",
} as const;
export type HookAction = (typeof HookAction)[keyof typeof HookAction];

export class HookCycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HookCycleError";
  }
}

export interface HookResult {
  action: HookAction;
  payload?: unknown;
}

export function continueResult(): HookResult {
  return { action: HookAction.Continue };
}

export interface ContextInjection {
  content: string;
  priority: number;
  source: string;
}

export interface HookRequestLike {
  request_context?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export class HookContext {
  readonly request: HookRequestLike;
  readonly session_id: string;
  readonly agent_id: string;
  readonly root_session_id: string;
  readonly root_agent_id: string;
  readonly workspace_dir: string | null;
  readonly workspace: unknown;
  readonly app_services: unknown;
  input_msgs: unknown[] = [];
  agent_config: unknown = null;
  session_state: Record<string, unknown> | null = null;
  agent: unknown = null;
  error: Error | null = null;
  context_injections: ContextInjection[] = [];
  mode_state: Record<string, Record<string, unknown>> = {};
  extras: Record<string, unknown> = {};

  constructor(args: {
    request: HookRequestLike;
    sessionId: string;
    agentId: string;
    rootSessionId: string;
    rootAgentId: string;
    workspaceDir?: string | null;
    workspace?: unknown;
    appServices?: unknown;
  }) {
    this.request = args.request;
    this.session_id = args.sessionId;
    this.agent_id = args.agentId;
    this.root_session_id = args.rootSessionId;
    this.root_agent_id = args.rootAgentId;
    this.workspace_dir = args.workspaceDir ?? null;
    this.workspace = args.workspace ?? null;
    this.app_services = args.appServices ?? null;
  }

  injectContext(
    content: string,
    opts: { priority?: number | undefined; source?: string } = {},
  ): void {
    this.context_injections.push({
      content,
      priority: opts.priority ?? 100,
      source: opts.source ?? "",
    });
  }
}

export class HookBase {
  readonly phase: Phase;
  readonly name: string;
  priority = 100;
  before: readonly string[] = [];
  after: readonly string[] = [];
  owner_plugin_id = "";

  constructor(args: {
    phase: Phase;
    name: string;
    priority?: number | undefined;
    before?: readonly string[] | undefined;
    after?: readonly string[] | undefined;
    ownerPluginId?: string | undefined;
  }) {
    this.phase = args.phase;
    this.name = args.name;
    if (args.priority !== undefined) this.priority = args.priority;
    if (args.before !== undefined) this.before = args.before;
    if (args.after !== undefined) this.after = args.after;
    if (args.ownerPluginId !== undefined)
      this.owner_plugin_id = args.ownerPluginId;
  }

  async run(_ctx: HookContext): Promise<HookResult> {
    void _ctx;
    return continueResult();
  }
}

const PHASE_VALUES = new Set<string>(Object.values(Phase));

export function topoSortHooks(hooks: HookBase[]): HookBase[] {
  const byName = new Map<string, HookBase>();
  const orderIndex = new Map<string, number>();
  hooks.forEach((h, i) => {
    byName.set(h.name, h);
    orderIndex.set(h.name, i);
  });
  const incoming = new Map<string, Set<string>>();
  const outgoing = new Map<string, Set<string>>();
  for (const h of hooks) {
    incoming.set(h.name, new Set());
    outgoing.set(h.name, new Set());
  }
  const addEdge = (u: string, v: string) => {
    const out = outgoing.get(u) as Set<string>;
    if (out.has(v)) return;
    out.add(v);
    (incoming.get(v) as Set<string>).add(u);
  };
  for (const h of hooks) {
    for (const nm of h.before) {
      if (!byName.has(nm)) {
        console.warn(
          `hook ${h.name} declares before=${nm} but ${nm} is not registered; ignoring`,
        );
        continue;
      }
      addEdge(h.name, nm);
    }
    for (const nm of h.after) {
      if (!byName.has(nm)) {
        console.warn(
          `hook ${h.name} declares after=${nm} but ${nm} is not registered; ignoring`,
        );
        continue;
      }
      addEdge(nm, h.name);
    }
  }
  const keyOf = (n: string): [number, number] => [
    (byName.get(n) as HookBase).priority,
    orderIndex.get(n) as number,
  ];
  const ready: string[] = [...incoming.entries()]
    .filter(([, deps]) => deps.size === 0)
    .map(([n]) => n)
    .sort((a, b) => {
      const [pa, oa] = keyOf(a);
      const [pb, ob] = keyOf(b);
      return pa - pb || oa - ob;
    });
  const result: HookBase[] = [];
  while (ready.length) {
    const n = ready.shift() as string;
    result.push(byName.get(n) as HookBase);
    for (const m of [...(outgoing.get(n) as Set<string>)].sort()) {
      const deps = incoming.get(m) as Set<string>;
      deps.delete(n);
      if (!deps.size) {
        const key = keyOf(m);
        let lo = 0;
        let hi = ready.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          const other = ready[mid] as string;
          const [po, oo] = keyOf(other);
          if (po < key[0] || (po === key[0] && oo <= key[1])) lo = mid + 1;
          else hi = mid;
        }
        ready.splice(lo, 0, m);
      }
    }
    (outgoing.get(n) as Set<string>).clear();
  }
  if (result.length !== hooks.length) {
    const done = new Set(result.map((h) => h.name));
    const unresolved = hooks
      .filter((h) => !done.has(h.name))
      .map((h) => h.name);
    throw new HookCycleError(
      `hook ordering cycle detected; unresolved: ${unresolved}`,
    );
  }
  return result;
}

export class HookRegistry {
  private byPhase = new Map<Phase, HookBase[]>();
  private sortedCache = new Map<Phase, HookBase[]>();

  register(hook: HookBase): void {
    if (!(hook instanceof HookBase)) {
      throw new TypeError("register() requires a HookBase instance");
    }
    if (!hook.name) throw new Error("hook.name must be a non-empty string");
    if (!PHASE_VALUES.has(hook.phase)) {
      throw new TypeError(
        `hook '${hook.name}' has invalid phase '${hook.phase}'`,
      );
    }
    const occupant = this.hookNamed(hook.name);
    if (occupant) {
      throw new Error(
        occupancyConflict("hook", hook.name, occupant.owner_plugin_id || ""),
      );
    }
    const list = this.byPhase.get(hook.phase) ?? [];
    list.push(hook);
    this.byPhase.set(hook.phase, list);
    this.sortedCache.delete(hook.phase);
  }

  private hookNamed(name: string): HookBase | null {
    for (const hooks of this.byPhase.values()) {
      for (const hook of hooks) if (hook.name === name) return hook;
    }
    return null;
  }

  unregister(name: string, expected?: HookBase | null): boolean {
    let found = false;
    for (const [phase, hooks] of [...this.byPhase.entries()]) {
      const kept = hooks.filter((hook) => {
        if (hook.name !== name) return true;
        if (expected !== undefined && expected !== null && hook !== expected)
          return true;
        found = true;
        return false;
      });
      if (kept.length !== hooks.length) {
        this.byPhase.set(phase, kept);
        this.sortedCache.delete(phase);
      }
    }
    return found;
  }

  hooksFor(phase: Phase): HookBase[] {
    const cached = this.sortedCache.get(phase);
    if (cached) return cached;
    const ordered = topoSortHooks(this.byPhase.get(phase) ?? []);
    this.sortedCache.set(phase, ordered);
    return ordered;
  }

  async run(
    phase: Phase,
    ctx: HookContext,
    opts: { remaining?: HookBase[] | null } = {},
  ): Promise<HookResult> {
    let finalAction: HookAction = HookAction.Continue;
    const remaining = opts.remaining ?? null;
    const ordered = remaining ?? this.hooksFor(phase);
    for (let index = 0; index < ordered.length; index++) {
      const hook = ordered[index] as HookBase;
      if (phase === Phase.PostResponse && remaining === null) {
        const requestContext = ctx.request.request_context ?? {};
        const pending = requestContext[TURN_COMMIT_KEY] as
          Record<string, unknown> | undefined;
        if (pending && "runtime" in pending) {
          const rest = ordered.slice(index);
          pending["post_response"] = async (saved: unknown) => {
            ctx.extras[SESSION_SAVE_SUCCEEDED_KEY] = saved;
            return this.run(phase, ctx, { remaining: rest });
          };
          return { action: finalAction };
        }
      }
      let result: HookResult;
      try {
        result = await hook.run(ctx);
      } catch (exc) {
        const owner = hook.owner_plugin_id || "";
        if (owner) {
          console.error(
            `Plugin '${owner}' runtime hook '${hook.name}' failed: ${exc instanceof Error ? exc.message : String(exc)}`,
            exc,
          );
          continue;
        }
        throw exc;
      }
      if (result.action === HookAction.ShortCircuit) return result;
      if (result.action === HookAction.SkipAgent)
        finalAction = HookAction.SkipAgent;
    }
    return { action: finalAction };
  }

  static merge(...registries: HookRegistry[]): HookRegistry {
    const merged = new HookRegistry();
    for (const r of registries) {
      for (const hooks of r.byPhase.values()) {
        for (const h of hooks) merged.register(h);
      }
    }
    return merged;
  }
}
