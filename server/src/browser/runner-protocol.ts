// Wire protocol between the browser host worker (owns Chromium) and
// the cell runner subprocess (executes model-written JavaScript).
// The runner holds only RPC stubs of the Browser SDK; every SDK call
// crosses this channel to the host, which validates and executes it
// against the real engine. Model code therefore runs in a separate
// OS process (spawned under bwrap with no network) instead of inside
// the worker that owns Chromium and host-side credentials.

export interface RpcErrorPayload {
  message: string;
  category?: string;
  reason?: string;
  detail?: string;
  cause?: string | null;
  example?: string;
  suggestedAction?: string;
}

export interface BrowserErrorFields {
  category: string;
  reason: string;
  detail: string;
  cause: string | null;
  example: string;
  suggestedAction: string;
}

export interface RunnerErrorPayload {
  name: string;
  message: string;
  hadBrowser: boolean;
  parse?: boolean;
  browserError?: BrowserErrorFields;
}

export type HostMessage =
  | { kind: "exec"; id: number; code: string }
  | { kind: "rpc_result"; id: number; ok: true; value: unknown }
  | { kind: "rpc_result"; id: number; ok: false; error: RpcErrorPayload };

export type RunnerMessage =
  | { kind: "rpc"; id: number; op: string; payload: unknown }
  | {
      kind: "exec_done";
      id: number;
      value?: unknown;
      valueText?: string;
      stdout: string;
      error?: RunnerErrorPayload;
    };

// Direct global identifiers denied to model cells via the scope
// proxy. Defense in depth only: the runner subprocess is the actual
// confinement boundary (dynamic import / constructor escapes stay
// inside the runner's bwrap jail).
export const BLOCKED_SCOPE_NAMES = new Set([
  "process",
  "require",
  "module",
  "exports",
  "Buffer",
  "Bun",
  "globalThis",
  "__dirname",
  "__filename",
]);

export type LocatorScope =
  | { kind: "page"; pageId: string }
  | { kind: "frame"; pageId: string; selector: string };

export interface LocatorStepSpec {
  method: string;
  args: unknown[];
}
