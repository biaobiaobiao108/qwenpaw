// Ports of hooks/session/session_hook.py SessionLoadHook and
// SessionSaveHook. Python persists agent state in legacy session
// files through DatabaseSession; that store is not ported yet, so
// the load side reads the transcript runtime snapshot and the save
// side writes through the recorder turn-commit pending state (the
// Python save_turn_session_state path), falling back to an injected
// saver seam when recording is not ready. Cron context archive /
// restore and turn-usage attach hooks stay behind seams.
import {
  TRANSCRIPT_RECORDING_READY_KEY,
  TRANSCRIPT_TURN_ID_CONTEXT_KEY,
  TURN_COMMIT_KEY,
} from "../chats/transcript-recorder.ts";
import type { TranscriptCatalog } from "../chats/transcript-catalog.ts";
import {
  prepareConsoleRegeneration,
  repairInvalidHistoryImages,
  stampConsoleTurn,
} from "./console-turn-state.ts";
import {
  HookBase,
  continueResult,
  type HookContext,
  type HookResult,
} from "./hooks.ts";
import { Phase } from "./phases.ts";
import { SESSION_SAVE_SUCCEEDED_KEY } from "./session-signals.ts";

export interface SessionStateLoadArgs {
  sessionId: string;
  userId: string;
  channel: string;
}

export interface SessionStateSaveArgs extends SessionStateLoadArgs {
  state: Record<string, unknown>;
}

export type SessionStateLoader = (
  args: SessionStateLoadArgs,
) => Promise<Record<string, unknown> | null>;
export type SessionStateSaver = (args: SessionStateSaveArgs) => Promise<void>;

export function isEphemeralRequest(ctx: HookContext): boolean {
  const context = (ctx.request as { request_context?: unknown })
    .request_context;
  if (typeof context !== "object" || context === null) return false;
  const value = (context as Record<string, unknown>)["acp_ephemeral"];
  return (
    value === true ||
    (typeof value === "string" &&
      ["1", "true", "yes"].includes(value.toLowerCase()))
  );
}

function requestIdentity(ctx: HookContext): SessionStateLoadArgs {
  const request = ctx.request as {
    user_id?: string;
    channel?: string;
  };
  return {
    sessionId: ctx.session_id,
    userId: request.user_id || ctx.session_id,
    channel: request.channel || "",
  };
}

export function transcriptSessionStateLoader(
  catalog: TranscriptCatalog,
): SessionStateLoader {
  return async ({ sessionId, userId, channel }) => {
    const snapshot = catalog.readRuntimeState({
      session_id: sessionId,
      user_id: userId,
      channel,
    });
    return snapshot ? snapshot.state : null;
  };
}

export interface SessionLoadHookDeps {
  loader: SessionStateLoader;
}

export class SessionLoadHook extends HookBase {
  private readonly loader: SessionStateLoader;
  constructor(deps: SessionLoadHookDeps) {
    super({ phase: Phase.PreAgentBuild, name: "session_load", priority: 10 });
    this.loader = deps.loader;
  }

  override async run(ctx: HookContext): Promise<HookResult> {
    if (isEphemeralRequest(ctx)) return continueResult();
    const identity = requestIdentity(ctx);
    const data = await this.loader(identity);
    if (data && Object.keys(data).length > 0) {
      ctx.session_state = data;
      const modeState = data["mode_state"];
      if (typeof modeState === "object" && modeState !== null) {
        ctx.mode_state = {
          ...(modeState as Record<string, Record<string, unknown>>),
          ...ctx.mode_state,
        };
      }
    }
    if (ctx.session_state) {
      prepareConsoleRegeneration(
        ctx.session_state as { state?: Record<string, unknown> | null },
        ctx.request as {
          channel?: string | null;
          request_context?: Record<string, unknown> | null;
        },
      );
      if ((ctx.request as { channel?: string }).channel === "console") {
        await repairInvalidHistoryImages(
          ctx.session_state as {
            state?: Record<string, unknown> | null;
          },
        );
      }
    }
    return continueResult();
  }
}

export interface SessionSaveHookDeps {
  saver?: SessionStateSaver;
  beforeSave?: (ctx: HookContext) => void;
}

export class SessionSaveHook extends HookBase {
  private readonly saver: SessionStateSaver | null;
  private readonly beforeSave: ((ctx: HookContext) => void) | null;
  constructor(deps: SessionSaveHookDeps = {}) {
    super({ phase: Phase.PostResponse, name: "session_save", priority: 90 });
    this.saver = deps.saver ?? null;
    this.beforeSave = deps.beforeSave ?? null;
  }

  override async run(ctx: HookContext): Promise<HookResult> {
    ctx.extras[SESSION_SAVE_SUCCEEDED_KEY] = false;
    if (isEphemeralRequest(ctx)) return continueResult();
    const agent = ctx.agent as {
      stateDict?: () => Record<string, unknown>;
    } | null;
    if (!agent?.stateDict) return continueResult();
    this.beforeSave?.(ctx);
    const data = agent.stateDict() as {
      state?: Record<string, unknown> | null;
    } & Record<string, unknown>;
    stampConsoleTurn(
      data,
      ctx.request as {
        channel?: string | null;
        input?: Array<{ metadata?: Record<string, unknown> | null }> | null;
      },
      "completed",
    );
    data["mode_state"] = ctx.mode_state;
    const requestContext = ((
      ctx.request as { request_context?: Record<string, unknown> | null }
    ).request_context ?? {}) as Record<string, unknown>;
    const turnId = requestContext[TRANSCRIPT_TURN_ID_CONTEXT_KEY];
    const recordingReady = requestContext[TRANSCRIPT_RECORDING_READY_KEY];
    if (turnId && recordingReady && TURN_COMMIT_KEY in requestContext) {
      const pending = requestContext[TURN_COMMIT_KEY] as Record<
        string,
        unknown
      >;
      pending["runtime"] = { state: data };
      ctx.extras[SESSION_SAVE_SUCCEEDED_KEY] = false;
      return continueResult();
    }
    if (this.saver) {
      await this.saver({
        ...requestIdentity(ctx),
        state: data as Record<string, unknown>,
      });
      ctx.extras[SESSION_SAVE_SUCCEEDED_KEY] = true;
    } else {
      console.warn(
        `session_save: no saver wired and recording not ready (session=${ctx.session_id}); state not persisted`,
      );
    }
    return continueResult();
  }
}
