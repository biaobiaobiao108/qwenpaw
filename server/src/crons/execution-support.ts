// Shared helpers for the cron executor and heartbeat runner: Python
// session-id bounding, execution-model validation and timeout drain.
import { createHash } from "node:crypto";
import { resolveModelSlotOverride } from "../providers/model-selection.ts";

const SESSION_COMPONENT_MAX_LENGTH = 32;
const TRACE_META_MAX_LENGTH = 256;

export function pythonRepr(exc: unknown): string {
  if (exc instanceof Error) {
    const quoted = `'${exc.message.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
    return `${exc.name}(${quoted})`;
  }
  return String(exc);
}

export function safeSessionComponent(
  value: string | null | undefined,
  fallback: string,
): string {
  const raw = (value ?? "").trim();
  const normalized = raw
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[._-]+/, "")
    .replace(/[._-]+$/, "");
  if (
    normalized &&
    normalized === raw &&
    normalized.length <= SESSION_COMPONENT_MAX_LENGTH
  ) {
    return normalized;
  }
  const base = normalized || fallback;
  const digest = createHash("sha256")
    .update(raw, "utf8")
    .digest("hex")
    .slice(0, 10);
  const prefixLength = SESSION_COMPONENT_MAX_LENGTH - digest.length - 1;
  const prefix = base.slice(0, prefixLength).replace(/[._-]+$/, "") || fallback;
  return `${prefix}-${digest}`;
}

export function cronSessionId(args: {
  targetSessionId: string | null | undefined;
  jobId: string | null | undefined;
}): string {
  const target = safeSessionComponent(args.targetSessionId, "session");
  const job = safeSessionComponent(args.jobId, "job");
  return `cron:${target}:job:${job}`;
}

export function boundedTraceMeta(value: string | null | undefined): string {
  const raw = value ?? "";
  if (raw.length <= TRACE_META_MAX_LENGTH) return raw;
  const digest = createHash("sha256")
    .update(raw, "utf8")
    .digest("hex")
    .slice(0, 10);
  return `${raw.slice(0, TRACE_META_MAX_LENGTH - digest.length - 1)}-${digest}`;
}

export interface CronProviderRecordLike {
  models?: Array<{ id: string }> | undefined;
  extra_models?: Array<{ id: string }> | undefined;
  removed_model_ids?: string[] | undefined;
}

export type CronProviderLookup = (
  providerId: string,
) => CronProviderRecordLike | null;

export function validateExecutionModel(
  req: Record<string, unknown>,
  lookup: CronProviderLookup | undefined,
): void {
  const rawContext = req["request_context"];
  const context: Record<string, unknown> =
    rawContext !== null &&
    typeof rawContext === "object" &&
    !Array.isArray(rawContext)
      ? (rawContext as Record<string, unknown>)
      : {};
  let override: unknown;
  if (!Object.hasOwn(req, "model_slot_override")) {
    override = context["model_slot_override"];
  } else {
    override = req["model_slot_override"];
    // An explicit Default selection also clears a legacy nested override.
    delete context["model_slot_override"];
  }
  if (override === null || override === undefined) return;
  const slot = resolveModelSlotOverride(override);
  if (!slot || !slot.provider_id || !slot.model) {
    throw new Error("Invalid execution model selected for cron task");
  }
  const provider = lookup?.(slot.provider_id) ?? null;
  if (!provider) {
    throw new Error(
      `Cron execution model provider not found: ${slot.provider_id}`,
    );
  }
  const removed = new Set(provider.removed_model_ids ?? []);
  const known = [...(provider.models ?? []), ...(provider.extra_models ?? [])];
  if (!known.some((m) => m.id === slot.model && !removed.has(m.id))) {
    throw new Error(
      `Cron execution model not found: ${slot.provider_id}/${slot.model}`,
    );
  }
  req["model_slot_override"] = {
    provider_id: slot.provider_id,
    model: slot.model,
  };
}

export class CronExecutionTimeout extends Error {
  readonly runId: string;
  readonly timeoutSeconds: number;
  constructor(args: { runId: string; timeoutSeconds: number }) {
    super(`timed out after ${args.timeoutSeconds}s`);
    this.name = "CronExecutionTimeout";
    this.runId = args.runId;
    this.timeoutSeconds = args.timeoutSeconds;
  }
}

export class CronRunTimeout extends Error {
  constructor(timeoutSeconds: number) {
    super(`timed out after ${timeoutSeconds}s`);
    this.name = "TimeoutError";
  }
}

function abortError(): Error {
  const err = new Error("execution cancelled");
  err.name = "AbortError";
  return err;
}

export async function drainWithTimeout(args: {
  iterator: AsyncIterator<unknown>;
  timeoutSeconds: number;
  signal?: AbortSignal | undefined;
}): Promise<void> {
  const { iterator, timeoutSeconds } = args;
  const signal = args.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new CronRunTimeout(timeoutSeconds)),
      timeoutSeconds * 1000,
    );
  });
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortError());
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      })
    : null;
  const guards: Array<Promise<never>> = abortPromise
    ? [timeoutPromise, abortPromise]
    : [timeoutPromise];
  try {
    for (;;) {
      const result = await Promise.race([iterator.next(), ...guards]);
      if (result.done) return;
    }
  } catch (exc) {
    const ret = iterator.return?.();
    if (ret)
      void ret.then(
        () => undefined,
        () => undefined,
      );
    throw exc;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}
