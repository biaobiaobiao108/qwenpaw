// Port of app/routers/tool_calls.py under /api/tool-calls.
import type { ToolCallEntry } from "../tool-calls/entry.ts";
import type { ToolCoordinator } from "../tool-calls/coordinator.ts";
import { jsonResponse as json, readJsonBody } from "./feature-routes.ts";

export interface ToolCallsRouteDeps {
  coordinator?: ToolCoordinator | null | undefined;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function coordinatorOr503(
  deps: ToolCallsRouteDeps,
): ToolCoordinator | Response {
  if (!deps.coordinator) {
    return detail("ToolCoordinator not available", 503);
  }
  return deps.coordinator;
}

function getEntry(
  coordinator: ToolCoordinator,
  toolCallId: string,
  sessionId: string,
): ToolCallEntry | Response {
  const entry = coordinator.get(toolCallId);
  if (!entry) return detail("Tool call not found", 404);
  if (sessionId && entry.ctx.sessionId !== sessionId) {
    console.warn(
      `session_id mismatch: url=${sessionId.replace(/\r/g, "\\r").replace(/\n/g, "\\n")} backend=${entry.ctx.sessionId.replace(/\r/g, "\\r").replace(/\n/g, "\\n")} tc=${toolCallId.replace(/\r/g, "\\r").replace(/\n/g, "\\n")}`,
    );
    return detail("Tool call not found", 404);
  }
  return entry;
}

function remainingSnapshot(entry: ToolCallEntry): {
  offload_remaining: number | null;
  kill_remaining: number | null;
} {
  const now = performance.now();
  return {
    offload_remaining:
      entry.ctx.offloadDeadline !== null
        ? Math.max(0, (entry.ctx.offloadDeadline - now) / 1000)
        : null,
    kill_remaining:
      entry.ctx.killDeadline !== null
        ? Math.max(0, (entry.ctx.killDeadline - now) / 1000)
        : null,
  };
}

function entryToInfo(
  entry: ToolCallEntry,
  coordinator: ToolCoordinator,
): Record<string, unknown> {
  const now = performance.now();
  const ctx = entry.ctx;
  return {
    tool_call_id: ctx.toolCallId,
    tool_name: ctx.toolName,
    session_id: ctx.sessionId,
    agent_id: ctx.agentId,
    status: entry.status,
    started_at: ctx.startedAt / 1000,
    elapsed: (now - ctx.startedAt) / 1000,
    offload_remaining:
      ctx.offloadDeadline !== null
        ? Math.max(0, (ctx.offloadDeadline - now) / 1000)
        : null,
    kill_remaining:
      ctx.killDeadline !== null
        ? Math.max(0, (ctx.killDeadline - now) / 1000)
        : null,
    extra: ctx.extra,
    end_state: entry.endState,
    force_cancelled: entry.forceCancelled,
    max_internal_timeout_secs: coordinator.hooks.get(ctx.toolName)
      .maxInternalTimeoutSecs,
    offload_reason: ctx.offloadReason,
  };
}

export async function handleToolCallsRoute(
  req: Request,
  deps: ToolCallsRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const method = req.method;
  const listMatch = pathname.match(/^\/api\/tool-calls\/([^/]+)$/);
  const itemMatch = pathname.match(
    /^\/api\/tool-calls\/([^/]+)\/([^/]+)(?:\/(offload|cancel|extend-deadline|output|stream))?$/,
  );
  if (!listMatch && !itemMatch) return null;

  const coordinator = coordinatorOr503(deps);
  if (coordinator instanceof Response) return coordinator;

  if (listMatch && method === "GET" && !itemMatch) {
    const sessionId = decodeURIComponent(listMatch[1]!);
    const items = coordinator
      .listEntries(sessionId)
      .map((e) => entryToInfo(e, coordinator));
    return json({ items, total: items.length });
  }

  if (!itemMatch) return null;
  const sessionId = decodeURIComponent(itemMatch[1]!);
  const toolCallId = decodeURIComponent(itemMatch[2]!);
  const action = itemMatch[3] ?? "";
  const entryOr404 = getEntry(coordinator, toolCallId, sessionId);
  if (entryOr404 instanceof Response) return entryOr404;
  const entry = entryOr404;

  if (action === "" && method === "GET") {
    return json(entryToInfo(entry, coordinator));
  }

  if (action === "offload" && method === "POST") {
    const ok = await coordinator.requestOffload(toolCallId);
    if (!ok) {
      return detail(
        "Cannot offload (not running, or kill window too short; " +
          "extend timeout first)",
        409,
      );
    }
    return json({ status: "accepted", tool_call_id: toolCallId }, 202);
  }

  if (action === "cancel" && method === "POST") {
    const body = await readJsonBody(req);
    const force = body["force"] === true;
    const ok = await coordinator.cancel(toolCallId, { force });
    if (!ok) return detail("Cannot cancel", 409);
    return json({ status: "accepted", tool_call_id: toolCallId }, 202);
  }

  if (action === "extend-deadline" && method === "POST") {
    const body = await readJsonBody(req);
    const target =
      typeof body["target"] === "string" ? body["target"] : "offload";
    if (target !== "offload" && target !== "kill") {
      return detail("target must be offload or kill", 422);
    }
    const secondsRaw = body["seconds"];
    const seconds = typeof secondsRaw === "number" ? secondsRaw : null;
    if (seconds !== null && !(seconds > 0)) {
      return detail("seconds must be greater than 0", 422);
    }
    const noDeadline = body["no_deadline"] === true;
    const ok =
      target === "kill"
        ? await coordinator.extendKillDeadline(toolCallId, {
            seconds,
            noDeadline,
          })
        : await coordinator.extendOffloadDeadline(toolCallId, {
            seconds,
            noDeadline,
          });
    if (!ok) {
      return detail("Cannot extend deadline (capped or invalid)", 409);
    }
    return json(
      {
        status: "accepted",
        tool_call_id: toolCallId,
        ...remainingSnapshot(entry),
      },
      202,
    );
  }

  if (action === "output" && method === "GET") {
    return json({
      tool_call_id: toolCallId,
      is_closed: entry.stream.isClosed,
      final_state: entry.endState,
      content: entry.finalResponse.content,
    });
  }

  if (action === "stream" && method === "GET") {
    const stream = entry.stream;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const chunk of stream.subscribe()) {
            const data = { type: "chunk", data: chunk };
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(data)}\n\n`),
            );
          }
        } catch {
          // stream errors end the response
        }
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: "done" })}\n\n`),
        );
        controller.close();
      },
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      },
    });
  }

  return null;
}
