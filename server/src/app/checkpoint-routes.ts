// Port of app/routers/checkpoints.py. All CheckpointError failures
// map to 400 like the Python router; request-shape validation maps
// to 422. The workspace service comes from an injected factory
// keyed by agent because the TS runtime has no live workspace
// registry yet.
import { ChatsStore } from "../chats/store.ts";
import { CheckpointError } from "../checkpoints/models.ts";
import { sessionKey } from "../checkpoints/policy.ts";
import type { CheckpointService } from "../checkpoints/service.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
export interface CheckpointRouteDeps {
  workingDir?: string;
  checkpointServiceFor?: (
    agentId: string,
    workspaceDir: string,
  ) => CheckpointService;
}
function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}
function errMsg(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}
async function resolveService(
  req: Request,
  deps: CheckpointRouteDeps,
): Promise<{ service: CheckpointService; workspaceDir: string } | Response> {
  const workingDir = deps.workingDir ?? "";
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  if (!deps.checkpointServiceFor) {
    return detail("Checkpoint service is not available", 400);
  }
  try {
    const service = deps.checkpointServiceFor(
      resolved.agentId,
      resolved.profile.workspace_dir,
    );
    return { service, workspaceDir: resolved.profile.workspace_dir };
  } catch (exc) {
    if (exc instanceof CheckpointError) return detail(errMsg(exc), 400);
    throw exc;
  }
}
function optionalNonNegativeInt(
  body: Record<string, unknown>,
  key: string,
): number | null | Response {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return detail(`${key} must be a non-negative integer`, 422);
  }
  return value;
}
export async function handleCheckpointRoute(
  req: Request,
  deps: CheckpointRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const prefix = "/api/workspace/checkpoints";
  if (pathname !== prefix && !pathname.startsWith(prefix + "/")) return null;
  if (!deps.workingDir) return null;
  const method = req.method;
  const rest = pathname.slice(prefix.length);
  try {
    if (rest === "/status" && method === "GET") {
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      const entries = await resolved.service.graphEntries(1);
      const [autoEnabled] = await resolved.service.autoSettings();
      return json({
        auto_enabled: autoEnabled,
        has_checkpoints: entries.length > 0,
        workspace_dir: resolved.service.workspaceDir,
      });
    }
    if (rest === "/auto" && method === "PATCH") {
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      const body = await readJsonBody(req);
      if (typeof body.enabled !== "boolean") {
        return detail("enabled must be a boolean", 422);
      }
      const [autoEnabled] = await resolved.service.setAutoEnabled(body.enabled);
      return json({ auto_enabled: autoEnabled });
    }
    if (rest === "/graph" && method === "GET") {
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      const url = new URL(req.url);
      const limitRaw = url.searchParams.get("limit");
      let limit = 500;
      if (limitRaw !== null) {
        limit = Number(limitRaw);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
          return detail("limit must be an integer between 1 and 1000", 422);
        }
      }
      const entries = await resolved.service.graphEntries(limit);
      const chats = new ChatsStore(resolved.workspaceDir).load().chats;
      const sessions = chats
        .filter((chat) => chat.session_id)
        .map((chat) => ({
          chat_id: chat.id,
          session_key: sessionKey({
            channel: chat.channel,
            user_id: chat.user_id,
            session_id: chat.session_id,
          }),
          session_id: chat.session_id,
          user_id: chat.user_id,
          channel: chat.channel,
          title: chat.name || "",
          archived: chat.archived,
        }));
      const titles = new Map(
        sessions.map((item) => [
          JSON.stringify([item.channel, item.user_id, item.session_id]),
          item.title,
        ]),
      );
      const chatIds = new Map(
        sessions.map((item) => [
          JSON.stringify([item.channel, item.user_id, item.session_id]),
          item.chat_id,
        ]),
      );
      const nodes = entries.map((entry) => {
        const identityKey = JSON.stringify([
          entry.channel,
          entry.user_id,
          entry.session_id,
        ]);
        return {
          ...entry,
          sha: entry.commit.slice(0, 12),
          session_title: titles.get(identityKey) ?? "",
          chat_id: chatIds.get(identityKey) ?? "",
        };
      });
      return json({
        nodes,
        sessions,
        summary: {
          total: nodes.length,
          auto: nodes.filter((node) => node.kind === "auto").length,
          snapshots: nodes.filter((node) => node.kind === "snap").length,
          safety: nodes.filter((node) => node.kind === "pre-restore").length,
          heads: nodes.filter((node) => node.is_head).length,
        },
        truncated: nodes.length === limit,
      });
    }
    if (rest === "/snapshot" && method === "POST") {
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      const body = await readJsonBody(req);
      const sessionId = body.session_id;
      if (typeof sessionId !== "string" || sessionId.length < 1) {
        return detail("session_id is required", 422);
      }
      const name = typeof body.name === "string" ? body.name : "";
      if (name.length > 200) {
        return detail("name must be at most 200 characters", 422);
      }
      const result = await resolved.service.makeSnapshotResult({
        kind: "snap",
        session_id: sessionId,
        user_id: typeof body.user_id === "string" ? body.user_id : "",
        channel: typeof body.channel === "string" ? body.channel : "console",
        name: name || null,
        message: name,
      });
      return json(result);
    }
    if (rest === "/restore/preview" || rest === "/restore") {
      const isApply = rest === "/restore";
      if (method !== "POST") return null;
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      const body = await readJsonBody(req);
      const commit = body.commit;
      if (typeof commit !== "string" || commit.length < 7) {
        return detail("commit must be at least 7 characters", 422);
      }
      const sessionId = body.session_id;
      if (typeof sessionId !== "string" || sessionId.length < 1) {
        return detail("session_id is required", 422);
      }
      const includeMemory = body.include_memory === true;
      const includeFiles = body.include_files === true;
      const files = Array.isArray(body.files)
        ? body.files.filter((f): f is string => typeof f === "string")
        : null;
      if (isApply && includeFiles && (!files || files.length === 0)) {
        return detail("Select at least one file before restoring files.", 400);
      }
      const base = {
        target: commit,
        session_id: sessionId,
        user_id: typeof body.user_id === "string" ? body.user_id : "",
        channel: typeof body.channel === "string" ? body.channel : "console",
        dry_run: !isApply,
      };
      let result: Awaited<ReturnType<CheckpointService["restore"]>>;
      if (includeFiles) {
        result = await resolved.service.restoreWithFiles({
          ...base,
          include_memory: includeMemory,
          selected_files: !isApply ? null : files,
        });
      } else if (includeMemory) {
        result = await resolved.service.restoreWithMemory(base);
      } else {
        result = await resolved.service.restore(base);
      }
      return json(result);
    }
    if (rest === "/gc/preview" || rest === "/gc") {
      const isApply = rest === "/gc";
      if (method !== "POST") return null;
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      const body = await readJsonBody(req);
      const keepCount = optionalNonNegativeInt(body, "keep_count");
      if (keepCount instanceof Response) return keepCount;
      const keepDays = optionalNonNegativeInt(body, "keep_days");
      if (keepDays instanceof Response) return keepDays;
      const preDays = optionalNonNegativeInt(body, "pre_restore_days");
      if (preDays instanceof Response) return preDays;
      const result = await resolved.service.gc({
        session_id: "console",
        user_id: "console",
        channel: "console",
        compact: body.compact === true,
        allSessions: true,
        dryRun: !isApply,
        keepCount,
        keepDays,
        preRestoreDays: preDays,
      });
      return json(result);
    }
    if (rest === "/gc/settings" && method === "GET") {
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      return json(await resolved.service.gcSettings());
    }
    if (rest === "/gc/settings" && method === "PATCH") {
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      const body = await readJsonBody(req);
      const specs: Array<[string, number, number]> = [
        ["gc_keep_count", 0, 1_000_000],
        ["gc_keep_days", 0, 36_500],
        ["pre_restore_retention_days", 0, 36_500],
      ];
      for (const [key, min, max] of specs) {
        const value = body[key];
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < min ||
          value > max
        ) {
          return detail(
            `${key} must be an integer between ${min} and ${max}`,
            422,
          );
        }
      }
      const values = {
        gc_keep_count: body.gc_keep_count as number,
        gc_keep_days: body.gc_keep_days as number,
        pre_restore_retention_days: body.pre_restore_retention_days as number,
      };
      return json(await resolved.service.setGcSettings(values));
    }
    if (rest === "" && method === "DELETE") {
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      await resolved.service.reset();
      const [autoEnabled] = await resolved.service.autoSettings();
      return json({ reset: true, auto_enabled: autoEnabled });
    }
    return null;
  } catch (exc) {
    if (exc instanceof CheckpointError) return detail(errMsg(exc), 400);
    if (
      exc instanceof Error &&
      exc.message.startsWith("Unsupported checkpoint kind")
    ) {
      return detail(errMsg(exc), 400);
    }
    throw exc;
  }
}
