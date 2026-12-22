import { ChatsStore } from "../chats/store.ts";
import {
  PermissionError,
  requiresPortabilityReview,
  type CronManager,
} from "../crons/manager.ts";
import { normalizeJob, type CronJobSpec } from "../crons/models.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";

export interface CronRouteDeps {
  workingDir?: string;
  cronManagerFor?: (
    agentId: string,
    workspaceDir: string,
  ) => CronManager | null;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function errMsg(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}

function isNotFoundMsg(msg: string): boolean {
  return msg.startsWith("not_found:") || msg.startsWith("Job not found:");
}

async function resolveManager(
  req: Request,
  deps: CronRouteDeps,
): Promise<
  { mgr: CronManager; agentId: string; workspaceDir: string } | Response
> {
  const workingDir = deps.workingDir ?? "";
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  const workspaceDir = resolved.profile.workspace_dir;
  const mgr = deps.cronManagerFor?.(resolved.agentId, workspaceDir) ?? null;
  if (!mgr) return detail("CronManager not initialized", 500);
  return { mgr, agentId: resolved.agentId, workspaceDir };
}

export async function handleCronRoute(
  req: Request,
  deps: CronRouteDeps,
  pathname: string,
): Promise<Response | null> {
  if (!pathname.startsWith("/api/cron/") || !deps.workingDir) return null;
  const method = req.method;
  const rest = pathname.slice("/api/cron/".length);
  const segments = rest
    .split("/")
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));
  const url = new URL(req.url);
  if (segments[0] === "dispatch-targets" && method === "GET") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    const channelParam = url.searchParams.get("channel");
    const keyword = (url.searchParams.get("keyword") ?? "")
      .trim()
      .toLowerCase();
    const limitRaw = url.searchParams.get("limit");
    let limit = 500;
    if (limitRaw !== null) {
      limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1 || limit > 2000) {
        return detail("limit must be an integer between 1 and 2000", 422);
      }
    }
    const chats = new ChatsStore(resolved.workspaceDir).load().chats;
    const deduped = new Map<
      string,
      { channel: string; user_id: string; session_id: string }
    >();
    for (const chat of chats) {
      if (channelParam && chat.channel !== channelParam) continue;
      const item = {
        channel: chat.channel,
        user_id: chat.user_id,
        session_id: chat.session_id,
      };
      if (keyword) {
        const haystack =
          `${item.channel} ${item.user_id} ${item.session_id}`.toLowerCase();
        if (!haystack.includes(keyword)) continue;
      }
      const key = JSON.stringify([item.channel, item.user_id, item.session_id]);
      if (!deduped.has(key)) deduped.set(key, item);
      if (deduped.size >= limit) break;
    }
    const items = [...deduped.values()];
    const channels = [...new Set(items.map((i) => i.channel))].sort();
    if (!channels.includes("console")) channels.unshift("console");
    return json({ channels, items });
  }
  if (segments[0] !== "jobs") return null;
  const jobId = segments[1];
  const action = segments[2];
  if (jobId === undefined) {
    if (method === "GET") {
      const resolved = await resolveManager(req, deps);
      if (resolved instanceof Response) return resolved;
      return json(resolved.mgr.listJobs());
    }
    if (method === "POST") {
      const resolved = await resolveManager(req, deps);
      if (resolved instanceof Response) return resolved;
      const body = await readJsonBody(req);
      let spec: CronJobSpec;
      try {
        spec = normalizeJob(body);
      } catch (exc) {
        return detail(errMsg(exc), 422);
      }
      spec = { ...spec, id: crypto.randomUUID() };
      try {
        const created = resolved.mgr.createOrReplaceJob(spec);
        return json(created);
      } catch (exc) {
        if (exc instanceof PermissionError) return detail(errMsg(exc), 409);
        return detail(errMsg(exc), 422);
      }
    }
    return null;
  }
  if (action === undefined && method === "GET") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    const job = resolved.mgr.getJob(jobId);
    if (!job) return detail("job not found", 404);
    return json({ spec: job, state: resolved.mgr.getState(jobId) });
  }
  if (action === undefined && method === "PUT") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    const body = await readJsonBody(req);
    let spec: CronJobSpec;
    try {
      spec = normalizeJob(body);
    } catch (exc) {
      return detail(errMsg(exc), 422);
    }
    if (spec.id === null) spec = { ...spec, id: jobId };
    else if (spec.id !== jobId) return detail("job_id mismatch", 400);
    try {
      const updated = resolved.mgr.createOrReplaceJob(spec);
      return json(updated);
    } catch (exc) {
      if (exc instanceof PermissionError) return detail(errMsg(exc), 409);
      return detail(errMsg(exc), 422);
    }
  }
  if (action === undefined && method === "DELETE") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    if (!resolved.mgr.deleteJob(jobId)) return detail("job not found", 404);
    return json({ deleted: true });
  }
  if (action === "pause" && method === "POST") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    try {
      resolved.mgr.pauseJob(jobId);
      return json({ paused: true });
    } catch (exc) {
      if (isNotFoundMsg(errMsg(exc))) return detail("job not found", 404);
      return detail(errMsg(exc), 400);
    }
  }
  if (action === "resume" && method === "POST") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    try {
      resolved.mgr.resumeJob(jobId);
      return json({ resumed: true });
    } catch (exc) {
      if (isNotFoundMsg(errMsg(exc))) return detail("job not found", 404);
      return detail(errMsg(exc), 400);
    }
  }
  if (action === "promote" && method === "POST") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    try {
      const promoted = resolved.mgr.promoteImportedJob(jobId, "cron-api");
      return json(promoted);
    } catch (exc) {
      const msg = errMsg(exc);
      if (isNotFoundMsg(msg)) return detail("job not found", 404);
      if (
        exc instanceof PermissionError ||
        msg.includes("does not require promotion")
      ) {
        return detail(msg, 409);
      }
      return detail(msg, 400);
    }
  }
  if (action === "run" && method === "POST") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    const job = resolved.mgr.getJob(jobId);
    if (!job) return detail("job not found", 404);
    if (requiresPortabilityReview(job)) {
      return detail(
        `Imported cron job requires explicit promotion before execution or enablement: ${job.id}`,
        409,
      );
    }
    if (!resolved.mgr.hasRunner()) {
      return detail("Cron executor is not available yet", 501);
    }
    try {
      await resolved.mgr.runJob(jobId);
      return json({ started: true });
    } catch (exc) {
      const msg = errMsg(exc);
      if (isNotFoundMsg(msg)) return detail("job not found", 404);
      if (exc instanceof PermissionError) return detail(msg, 409);
      return detail(msg, 500);
    }
  }
  if (action === "state" && method === "GET") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    if (!resolved.mgr.getJob(jobId)) return detail("job not found", 404);
    return json(resolved.mgr.getState(jobId));
  }
  if (action === "history" && method === "GET") {
    const resolved = await resolveManager(req, deps);
    if (resolved instanceof Response) return resolved;
    if (!resolved.mgr.getJob(jobId)) return detail("job not found", 404);
    return json(resolved.mgr.getHistory(jobId));
  }
  return null;
}
