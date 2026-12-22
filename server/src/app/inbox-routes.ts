// Port of the inbox endpoints in routers/console.py:
// GET /api/console/inbox/events, POST /api/console/inbox/read,
// DELETE /api/console/inbox/events/{id},
// GET /api/console/inbox/traces/{run_id}.
import type { InboxStore } from "./inbox-store.ts";
import type { InboxTraceStore } from "../crons/trace-store.ts";
import { jsonResponse as json, readJsonBody } from "./feature-routes.ts";

export interface InboxRouteDeps {
  inboxStore?: InboxStore | null | undefined;
  inboxTraceStore?: InboxTraceStore | null | undefined;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function boolParam(url: URL, name: string): boolean {
  const raw = url.searchParams.get(name);
  return raw === "true" || raw === "1";
}

export async function handleInboxRoute(
  req: Request,
  deps: InboxRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const method = req.method;
  const store = deps.inboxStore ?? null;

  const traceMatch = pathname.match(/^\/api\/console\/inbox\/traces\/(.+)$/);
  if (traceMatch && method === "GET") {
    const traceStore = deps.inboxTraceStore ?? null;
    if (!traceStore) return detail("trace not found", 404);
    const trace = await traceStore.getTrace(decodeURIComponent(traceMatch[1]!));
    if (trace === null) return detail("trace not found", 404);
    return json(trace);
  }

  if (pathname === "/api/console/inbox/events" && method === "GET") {
    if (!store) return detail("Inbox is not available", 503);
    const url = new URL(req.url);
    const limitRaw = Number(url.searchParams.get("limit") ?? "50");
    const offsetRaw = Number(url.searchParams.get("offset") ?? "0");
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 500)
      return detail("limit must be between 1 and 500", 422);
    if (!Number.isInteger(offsetRaw) || offsetRaw < 0)
      return detail("offset must be >= 0", 422);
    const selected = new Set(url.searchParams.getAll("source_types"));
    const sourceType = url.searchParams.get("source_type");
    if (sourceType) selected.add(sourceType);
    // The local store caps itself at 5000; fetch the cap before
    // pagination, mirroring the Python route.
    let [events] = await store.queryEvents({
      limit: 5000,
      sourceTypes: selected.size > 0 ? selected : null,
      status: url.searchParams.get("status"),
      agentId: url.searchParams.get("agent_id"),
      eventId: url.searchParams.get("event_id"),
    });
    if (boolParam(url, "exclude_acl_pending")) {
      events = events.filter((e) => {
        const payload = e.payload;
        return (
          payload === null ||
          typeof payload !== "object" ||
          (payload as Record<string, unknown>)["acl_status"] !== "pending"
        );
      });
    }
    events.sort(
      (a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0),
    );
    const unreadCount = events.filter((e) => !e.read).length;
    if (boolParam(url, "unread_only")) events = events.filter((e) => !e.read);
    return json({
      events: events.slice(offsetRaw, offsetRaw + limitRaw),
      total: events.length,
      unread_count: unreadCount,
    });
  }

  if (pathname === "/api/console/inbox/read" && method === "POST") {
    if (!store) return detail("Inbox is not available", 503);
    const body = await readJsonBody(req);
    const eventIds = Array.isArray(body.event_ids)
      ? body.event_ids.filter((v): v is string => typeof v === "string")
      : [];
    const all = body.all === true;
    const sourceTypes = new Set(
      Array.isArray(body.source_types)
        ? body.source_types.filter((v): v is string => typeof v === "string")
        : [],
    );
    const agentId =
      typeof body.agent_id === "string" && body.agent_id ? body.agent_id : null;
    let updated = 0;
    if (all) {
      if (sourceTypes.size === 0 && !agentId) {
        updated = await store.markAllRead();
      } else {
        const [events] = await store.queryEvents({
          limit: 5000,
          sourceTypes: sourceTypes.size > 0 ? sourceTypes : null,
          agentId,
          unreadOnly: true,
        });
        updated = await store.markRead(events.map((e) => e.id));
      }
    } else if (eventIds.length > 0) {
      updated = await store.markRead(eventIds);
    }
    return json({ updated });
  }

  const deleteMatch = pathname.match(
    /^\/api\/console\/inbox\/events\/([^/]+)$/,
  );
  if (deleteMatch && method === "DELETE") {
    if (!store) return detail("Inbox is not available", 503);
    const [deleted, runId, stillReferenced] = await store.deleteEvent(
      decodeURIComponent(deleteMatch[1]!),
    );
    if (!deleted) return detail("event not found", 404);
    let traceDeleted = false;
    if (runId && !stillReferenced && deps.inboxTraceStore)
      traceDeleted = await deps.inboxTraceStore.deleteTrace(runId);
    return json({ deleted: true, trace_deleted: traceDeleted, run_id: runId });
  }

  return null;
}
