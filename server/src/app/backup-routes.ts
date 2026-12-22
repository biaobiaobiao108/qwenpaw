// Port of app/routers/backup.py. Fixed segments (jobs, delete,
// import, stream) are matched before the /{backup_id} routes.
// Signature material never leaves the server: list/detail/import
// conflict payloads strip the HMAC and keep the trust marker.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { BackupManager } from "../backup/manager.ts";
import {
  BackupConflictError,
  BackupOperationConflict,
  BackupRequestError,
  BackupValidationError,
  normalizeCreateRequest,
  normalizeRestoreRequest,
  serializeMeta,
  type BackupMeta,
  type BackupTrustMode,
} from "../backup/models.ts";
import {
  BackupNotFoundError,
  executeRestore,
  type RestoreHooks,
} from "../backup/orchestration.ts";
import {
  backupContainsGlobalConfig,
  resolvePreserveFlag,
} from "../backup/restore.ts";
import {
  deleteBackups,
  exportBackup,
  getBackup,
  importBackup,
  listBackups,
} from "../backup/storage.ts";
import { jsonResponse as json, readJsonBody } from "./feature-routes.ts";
export interface BackupRouteDeps {
  workingDir?: string;
  backupManager?: BackupManager | null;
  restoreHooks?: RestoreHooks;
}
const UPLOAD_TMP_MAX_AGE_SECONDS = 3600;
const UPLOAD_SUFFIXES = [
  ".upload_tmp",
  ".upload_tmp.trust",
  ".upload_tmp.trust_legacy",
  ".upload_tmp.trust_foreign",
  ".tmp",
];
function detail(message: unknown, status: number): Response {
  return json({ detail: message }, status);
}
function errMsg(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}
function stripSignature(meta: BackupMeta): Record<string, unknown> {
  const updated: BackupMeta = {
    ...meta,
    signature: null,
    accepted_via_trust:
      meta.signature === null ? null : meta.accepted_via_trust,
  };
  return serializeMeta(updated);
}
function validationDetail(exc: BackupValidationError): Record<string, unknown> {
  return { code: exc.code, message: exc.message, ...(exc.details ?? {}) };
}
function cleanupStaleUploads(backupDir: string): void {
  if (!existsSync(backupDir)) return;
  const cutoff = Date.now() / 1000 - UPLOAD_TMP_MAX_AGE_SECONDS;
  for (const name of readdirSync(backupDir)) {
    if (!UPLOAD_SUFFIXES.some((suffix) => name.endsWith(suffix))) continue;
    const path = join(backupDir, name);
    try {
      if (statSync(path).mtimeMs / 1000 < cutoff) unlinkSync(path);
    } catch {
      void 0;
    }
  }
}
function uploadSuffixForTrustMode(mode: BackupTrustMode | null): string {
  if (mode === "legacy") return ".upload_tmp.trust_legacy";
  if (mode === "foreign") return ".upload_tmp.trust_foreign";
  return ".upload_tmp";
}
function parsePendingToken(
  backupDir: string,
  token: string,
): { tmpPath: string; trustMode: BackupTrustMode | null } | Response {
  const resolvedDir = join(backupDir);
  const tmpPath = join(backupDir, token);
  const normalizedDir = resolvedDir.endsWith("/")
    ? resolvedDir
    : resolvedDir + "/";
  if (!tmpPath.startsWith(normalizedDir) || basename(token) !== token) {
    return detail("Invalid or expired pending_token", 400);
  }
  let trustMode: BackupTrustMode | null = null;
  if (token.endsWith(".upload_tmp.trust_legacy")) trustMode = "legacy";
  else if (token.endsWith(".upload_tmp.trust_foreign")) trustMode = "foreign";
  else if (!token.endsWith(".upload_tmp")) {
    return detail("Invalid or expired pending_token", 400);
  }
  if (!existsSync(tmpPath))
    return detail("Invalid or expired pending_token", 400);
  return { tmpPath, trustMode };
}
function legacyEvent(
  snapshot: Awaited<ReturnType<BackupManager["getJob"]>>,
): Record<string, unknown> | null {
  if (!snapshot) return null;
  if (snapshot.status === "completed") {
    return {
      type: "done",
      meta: snapshot.result ? serializeMeta(snapshot.result) : null,
      percent: 100,
    };
  }
  if (snapshot.status === "failed" || snapshot.status === "cancelled") {
    return { type: "error", message: snapshot.error ?? "Backup cancelled" };
  }
  if (snapshot.phase === "finalizing") {
    return { type: "saving", percent: snapshot.percent };
  }
  if (snapshot.current_agent) {
    return {
      type: "agent",
      agent_id: snapshot.current_agent,
      index: snapshot.agent_index,
      total: snapshot.total_agents,
      percent: snapshot.percent,
    };
  }
  return { type: "start", total_agents: snapshot.total_agents, percent: 0 };
}
function sseResponse(
  manager: BackupManager,
  jobId: string,
  legacy: boolean,
): Response {
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      const send = (text: string): boolean => {
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          return false;
        }
      };
      let closed = false;
      const finish = (): void => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe?.();
        try {
          controller.close();
        } catch {
          void 0;
        }
      };
      unsubscribe = manager.subscribe(jobId, (snapshot) => {
        const payload = legacy ? legacyEvent(snapshot) : snapshot;
        if (payload === null) return;
        if (!send(`data: ${JSON.stringify(payload)}\n\n`)) {
          finish();
          return;
        }
        if (["completed", "failed", "cancelled"].includes(snapshot.status))
          finish();
      });
      heartbeat = setInterval(() => {
        if (!send(": heartbeat\n\n")) finish();
      }, 15_000);
      heartbeat.unref?.();
      const current = manager.getJob(jobId);
      if (
        current &&
        ["completed", "failed", "cancelled"].includes(current.status)
      ) {
        finish();
      }
    },
    cancel() {
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe?.();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
export async function handleBackupRoute(
  req: Request,
  deps: BackupRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const prefix = "/api/backups";
  if (pathname !== prefix && !pathname.startsWith(prefix + "/")) return null;
  if (!deps.workingDir) return null;
  const manager = deps.backupManager ?? null;
  const method = req.method;
  const rest = pathname.slice(prefix.length);
  const segments = rest
    .split("/")
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));
  const managerOr503 = (): BackupManager | Response => {
    if (!manager) return detail("Backup manager is not available", 503);
    return manager;
  };
  if (segments[0] === "jobs") {
    if (segments.length === 1 && method === "POST") {
      const mgr = managerOr503();
      if (mgr instanceof Response) return mgr;
      let request;
      try {
        request = normalizeCreateRequest(await readJsonBody(req));
      } catch (exc) {
        return detail(errMsg(exc), 422);
      }
      try {
        return json(mgr.startJob(request), 202);
      } catch (exc) {
        if (exc instanceof BackupOperationConflict)
          return detail(errMsg(exc), 409);
        throw exc;
      }
    }
    if (segments.length === 2 && segments[1] === "active" && method === "GET") {
      const mgr = managerOr503();
      if (mgr instanceof Response) return mgr;
      return json(mgr.getActiveJob());
    }
    const jobId = segments[1];
    if (jobId === undefined) return null;
    if (segments.length === 2 && method === "GET") {
      const mgr = managerOr503();
      if (mgr instanceof Response) return mgr;
      const snapshot = mgr.getJob(jobId);
      if (!snapshot) return detail("Backup job not found", 404);
      return json(snapshot);
    }
    if (segments.length === 3 && segments[2] === "events" && method === "GET") {
      const mgr = managerOr503();
      if (mgr instanceof Response) return mgr;
      if (!mgr.getJob(jobId)) return detail("Backup job not found", 404);
      return sseResponse(mgr, jobId, false);
    }
    if (
      segments.length === 3 &&
      segments[2] === "cancel" &&
      method === "POST"
    ) {
      const mgr = managerOr503();
      if (mgr instanceof Response) return mgr;
      const snapshot = mgr.cancelJob(jobId);
      if (!snapshot) return detail("Backup job not found", 404);
      return json(snapshot);
    }
    return null;
  }
  if (segments.length === 1 && segments[0] === "stream" && method === "POST") {
    const mgr = managerOr503();
    if (mgr instanceof Response) return mgr;
    let request;
    try {
      request = normalizeCreateRequest(await readJsonBody(req));
    } catch (exc) {
      return detail(errMsg(exc), 422);
    }
    try {
      const snapshot = mgr.startJob(request);
      return sseResponse(mgr, snapshot.job_id, true);
    } catch (exc) {
      if (exc instanceof BackupOperationConflict)
        return detail(errMsg(exc), 409);
      throw exc;
    }
  }
  if (segments.length === 0 && method === "GET") {
    const mgr = managerOr503();
    if (mgr instanceof Response) return mgr;
    const metas = await listBackups(mgr.backupDir);
    return json(metas.map(stripSignature));
  }
  if (segments.length === 1 && segments[0] === "delete" && method === "POST") {
    const mgr = managerOr503();
    if (mgr instanceof Response) return mgr;
    const body = await readJsonBody(req);
    if (!Array.isArray(body.ids)) return detail("ids must be a list", 422);
    const ids = body.ids.filter((id): id is string => typeof id === "string");
    return json(await deleteBackups(mgr.backupDir, ids));
  }
  if (segments.length === 1 && segments[0] === "import" && method === "POST") {
    const mgr = managerOr503();
    if (mgr instanceof Response) return mgr;
    cleanupStaleUploads(mgr.backupDir);
    mkdirSync(mgr.backupDir, { recursive: true });
    let form: Awaited<ReturnType<Request["formData"]>>;
    try {
      form = await req.formData();
    } catch {
      return detail("file is required", 400);
    }
    const pendingTokenRaw = form.get("pending_token");
    const pendingToken =
      typeof pendingTokenRaw === "string" && pendingTokenRaw
        ? pendingTokenRaw
        : null;
    const trustRaw = form.get("trust_mode");
    const trustMode: BackupTrustMode | null =
      trustRaw === "legacy" || trustRaw === "foreign" ? trustRaw : null;
    if (pendingToken) {
      const parsed = parsePendingToken(mgr.backupDir, pendingToken);
      if (parsed instanceof Response) return parsed;
      try {
        const meta = await importBackup({
          backupDir: mgr.backupDir,
          tmpPath: parsed.tmpPath,
          overwrite: true,
          trustMode: parsed.trustMode,
        });
        return json(stripSignature(meta));
      } catch (exc) {
        if (exc instanceof BackupValidationError)
          return detail(validationDetail(exc), 400);
        if (exc instanceof Error) return detail(exc.message, 400);
        throw exc;
      } finally {
        try {
          unlinkSync(parsed.tmpPath);
        } catch {
          void 0;
        }
      }
    }
    const fileEntry = form.get("file");
    if (!(fileEntry instanceof File)) return detail("file is required", 400);
    const contentType = fileEntry.type;
    if (
      contentType &&
      ![
        "application/zip",
        "application/x-zip-compressed",
        "application/octet-stream",
      ].includes(contentType)
    ) {
      return detail(
        `Expected a zip file, got content-type: ${contentType}`,
        400,
      );
    }
    const suffix = uploadSuffixForTrustMode(trustMode);
    const tmpName = `tmp${crypto.randomUUID().replaceAll("-", "")}${suffix}`;
    const tmpPath = join(mgr.backupDir, tmpName);
    const bytes = new Uint8Array(await fileEntry.arrayBuffer());
    writeFileSync(tmpPath, bytes);
    try {
      const meta = await importBackup({
        backupDir: mgr.backupDir,
        tmpPath,
        trustMode,
      });
      try {
        unlinkSync(tmpPath);
      } catch {
        void 0;
      }
      return json(stripSignature(meta));
    } catch (exc) {
      if (exc instanceof BackupConflictError) {
        return json(
          {
            detail: "backup_conflict",
            existing: stripSignature(exc.existingMeta),
            pending_token: tmpName,
          },
          409,
        );
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        void 0;
      }
      if (exc instanceof BackupValidationError)
        return detail(validationDetail(exc), 400);
      if (exc instanceof Error) return detail(exc.message, 400);
      throw exc;
    }
  }
  const backupId = segments[0];
  if (backupId === undefined) return null;
  if (segments.length === 1 && method === "GET") {
    const mgr = managerOr503();
    if (mgr instanceof Response) return mgr;
    const found = await getBackup(mgr.backupDir, backupId);
    if (!found) return detail("Backup not found", 404);
    return json({
      ...stripSignature(found),
      workspace_stats: found.workspace_stats,
    });
  }
  if (segments.length === 2 && segments[1] === "export" && method === "GET") {
    const mgr = managerOr503();
    if (mgr instanceof Response) return mgr;
    try {
      const { zipPath } = await exportBackup(mgr.backupDir, backupId);
      const data = readFileSync(zipPath);
      return new Response(data, {
        headers: {
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="${backupId}.zip"`,
        },
      });
    } catch (exc) {
      if (exc instanceof Error && exc.message.startsWith("Backup not found")) {
        return detail("Backup not found", 404);
      }
      throw exc;
    }
  }
  if (segments.length === 2 && segments[1] === "restore" && method === "POST") {
    const mgr = managerOr503();
    if (mgr instanceof Response) return mgr;
    let restoreReq;
    try {
      restoreReq = normalizeRestoreRequest(await readJsonBody(req));
    } catch (exc) {
      return detail(errMsg(exc), 422);
    }
    const restoreDeps = mgr.restoreDeps();
    try {
      const meta = await mgr.withRestore(() =>
        executeRestore({
          deps: restoreDeps,
          backupId,
          req: restoreReq,
          ...(deps.restoreHooks ? { hooks: deps.restoreHooks } : {}),
        }),
      );
      const archiveHasConfig = await backupContainsGlobalConfig(
        restoreDeps,
        backupId,
      );
      const preserved =
        restoreReq.include_global_config &&
        archiveHasConfig &&
        resolvePreserveFlag(restoreReq, meta)
          ? ["security", "mcp"]
          : [];
      return json({ ok: true, preserved_local_keys: preserved });
    } catch (exc) {
      if (exc instanceof BackupOperationConflict)
        return detail(errMsg(exc), 409);
      if (exc instanceof BackupNotFoundError)
        return detail("Backup not found", 404);
      if (exc instanceof BackupValidationError)
        return detail(validationDetail(exc), 400);
      if (exc instanceof BackupRequestError) return detail(errMsg(exc), 400);
      if (exc instanceof Error && exc.message.startsWith("Backup not found")) {
        return detail("Backup not found", 404);
      }
      return detail(errMsg(exc), 500);
    }
  }
  return null;
}
