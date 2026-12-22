// Port of app/crons/heartbeat.py run_heartbeat_once. The agent
// stream (workspace.stream_query) and channel send_event are
// injected seams; until the runtime lands they fail explicitly
// when a run actually starts. Skip paths (no file, empty file,
// outside active hours) return without touching the seams.
import { randomUUID } from "node:crypto";
import {
  inActiveHours,
  readHeartbeatQueryText,
  extractMessagePreview,
  type HeartbeatConfigValues,
} from "./heartbeat.ts";
import {
  appendTraceFromSessionDelta,
  readSessionMessages,
  type InboxTraceStore,
  type SessionStateRunnerLike,
} from "./trace-store.ts";
import {
  CronRunTimeout,
  drainWithTimeout,
  pythonRepr,
} from "./execution-support.ts";
import type { CronSendEventArgs } from "./executor.ts";

export const HEARTBEAT_TARGET_LAST = "last";
export const HEARTBEAT_TARGET_INBOX = "inbox";
const HEARTBEAT_SOURCE_ID = "_heartbeat";
const DEFAULT_CHANNEL = "console";

export interface LastDispatchLike {
  channel: string;
  user_id: string;
  session_id: string;
}

export interface HeartbeatInboxEvent {
  agentId: string | null;
  sourceType: "heartbeat";
  sourceId: string;
  eventType: string;
  status: "success" | "error";
  severity: "info" | "error";
  title: string;
  body: string;
  payload: Record<string, unknown>;
}

export interface HeartbeatRunnerDeps {
  agentId: string | null;
  workspaceDir: string;
  timezone: string;
  heartbeatConfig: () => HeartbeatConfigValues & {
    timeoutSeconds: number;
    activeHours: { start: string; end: string } | null;
  };
  streamQuery?: (req: Record<string, unknown>) => AsyncIterable<unknown>;
  channelSender?: {
    sendEvent(args: CronSendEventArgs): Promise<void>;
  } | null;
  traceStore: InboxTraceStore;
  sessionRunner?: SessionStateRunnerLike;
  lastDispatch?: () => LastDispatchLike | null;
  onInboxEvent?: (event: HeartbeatInboxEvent) => void | Promise<void>;
}

function lastPreviewFromDelta(
  delta: Array<Record<string, unknown>>,
): string | null {
  for (let i = delta.length - 1; i >= 0; i--) {
    const preview = extractMessagePreview(delta[i]!);
    if (preview) return preview;
  }
  return null;
}

export async function runHeartbeatOnce(
  deps: HeartbeatRunnerDeps,
): Promise<void> {
  const hb = deps.heartbeatConfig();
  if (!inActiveHours(hb.activeHours, deps.timezone)) {
    console.debug("heartbeat skipped: outside active hours");
    return;
  }
  const timeoutSeconds = hb.timeoutSeconds;
  const queryText = readHeartbeatQueryText(deps.workspaceDir);
  if (queryText === null) {
    console.debug("heartbeat skipped: no query file");
    return;
  }
  const req: Record<string, unknown> = {
    input: [
      {
        role: "user",
        content: [{ type: "text", text: queryText }],
      },
    ],
    session_id: "main",
    user_id: "main",
    channel: DEFAULT_CHANNEL,
    request_context: { source: "heartbeat" },
  };
  const lastDispatch = deps.lastDispatch?.() ?? null;
  const runner = deps.sessionRunner ?? {};
  const queryFile = `${deps.workspaceDir}/HEARTBEAT.md`;

  const run = async (dispatch: LastDispatchLike | null): Promise<void> => {
    const streamQuery = deps.streamQuery;
    if (!streamQuery) {
      throw new Error(
        "streamQuery is not available: the agent runtime is not wired",
      );
    }
    const stream = streamQuery(req);
    const forwarding = (async function* (): AsyncGenerator<unknown> {
      for await (const event of stream) {
        yield event;
        if (dispatch) {
          const sendEvent = deps.channelSender?.sendEvent;
          if (!sendEvent) throw new Error("channel sendEvent is not available");
          await sendEvent.call(deps.channelSender, {
            channel: dispatch.channel,
            userId: dispatch.user_id,
            sessionId: dispatch.session_id,
            event,
            meta: {},
          });
        }
      }
    })();
    await drainWithTimeout({
      iterator: forwarding[Symbol.asyncIterator](),
      timeoutSeconds,
    });
  };

  const target = (hb.target ?? "").trim().toLowerCase();
  if (target === HEARTBEAT_TARGET_LAST && lastDispatch) {
    const ld = lastDispatch;
    if (ld.channel && (ld.user_id || ld.session_id)) {
      try {
        await run(ld);
      } catch (exc) {
        if (exc instanceof CronRunTimeout) {
          console.warn(`heartbeat run timed out after ${timeoutSeconds}s`);
          return;
        }
        throw exc;
      }
      return;
    }
  }

  if (target === HEARTBEAT_TARGET_INBOX) {
    const runId = randomUUID();
    const baselineMessages = await readSessionMessages({
      runner,
      sessionId: "main",
      userId: "main",
      channel: DEFAULT_CHANNEL,
    });
    const baselineCount = baselineMessages.length;
    await deps.traceStore.createTrace(runId, {
      source: "heartbeat",
      task_type: "agent",
      target,
      query_file: queryFile,
      agent_id: deps.agentId,
      session_id: "main",
      user_id: "main",
      channel: DEFAULT_CHANNEL,
    });
    const appendDelta = () =>
      appendTraceFromSessionDelta({
        store: deps.traceStore,
        runId,
        runner,
        sessionId: "main",
        userId: "main",
        channel: DEFAULT_CHANNEL,
        baselineCount,
      });
    const emitInbox = async (event: HeartbeatInboxEvent) => {
      await deps.onInboxEvent?.(event);
    };
    try {
      await run(null);
    } catch (exc) {
      if (exc instanceof CronRunTimeout) {
        console.warn(`heartbeat run timed out after ${timeoutSeconds}s`);
        const delta = await appendDelta();
        void delta;
        await deps.traceStore.finalizeTrace(
          runId,
          "timeout",
          `timed out after ${timeoutSeconds}s`,
        );
        await emitInbox({
          agentId: deps.agentId,
          sourceType: "heartbeat",
          sourceId: HEARTBEAT_SOURCE_ID,
          eventType: "heartbeat_timeout",
          status: "error",
          severity: "error",
          title: "Heartbeat timed out",
          body: `Heartbeat run timed out after ${timeoutSeconds}s.`,
          payload: { run_id: runId, target, query_file: queryFile },
        });
        return;
      }
      console.warn(`heartbeat run failed (inbox target): ${pythonRepr(exc)}`);
      await appendDelta();
      await deps.traceStore.finalizeTrace(runId, "error", pythonRepr(exc));
      await emitInbox({
        agentId: deps.agentId,
        sourceType: "heartbeat",
        sourceId: HEARTBEAT_SOURCE_ID,
        eventType: "heartbeat_error",
        status: "error",
        severity: "error",
        title: "Heartbeat execution failed",
        body: pythonRepr(exc),
        payload: { run_id: runId, target, query_file: queryFile },
      });
      throw exc;
    }
    const delta = await appendDelta();
    await deps.traceStore.finalizeTrace(runId, "success");
    const body =
      lastPreviewFromDelta(delta) ?? "Heartbeat task finished successfully.";
    await emitInbox({
      agentId: deps.agentId,
      sourceType: "heartbeat",
      sourceId: HEARTBEAT_SOURCE_ID,
      eventType: "heartbeat_result",
      status: "success",
      severity: "info",
      title: "Heartbeat result",
      body,
      payload: { run_id: runId, target, query_file: queryFile },
    });
    return;
  }

  try {
    await run(null);
  } catch (exc) {
    if (exc instanceof CronRunTimeout) {
      console.warn(`heartbeat run timed out after ${timeoutSeconds}s`);
      return;
    }
    throw exc;
  }
}
