// Port of the remaining routers/console.py endpoints:
// POST /api/console/upload, GET /api/console/push-messages,
// GET /api/console/debug/backend-logs. Chat, task and inbox
// endpoints live in their own route modules.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { declaredUploadTooLarge, uploadMaxSizeMb } from "../config/settings.ts";
import { resolveAgent } from "./feature-routes.ts";
import {
  consolePushStore,
  type ConsolePushStore,
} from "./console-push-store.ts";
import type { NotificationStore } from "./notification-store.ts";
import {
  getApprovalService,
  type ApprovalService,
  type PendingApproval,
} from "./approvals/service.ts";
import { approvalDisplayFields } from "./approvals/display.ts";

export interface ConsoleMiscRouteDeps {
  workingDir?: string | undefined;
  approvalService?: ApprovalService | null | undefined;
  notificationStore?: NotificationStore | null | undefined;
  consolePushStore?: ConsolePushStore | undefined;
  mediaDirFor?: ((agentId: string, workspaceDir: string) => string) | undefined;
}

const MAX_DEBUG_LOG_LINES = 1000;
const LOG_BASENAME = "qwenpaw.log";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Python `_safe_filename`: basename, [^word.-] to _, max 200 chars. */
export function safeFilename(name: string): string {
  const base = name ? name.split(/[\\/]/).pop() || "file" : "file";
  const cleaned = base.replace(/[^\p{L}\p{N}_.-]/gu, "_").slice(0, 200);
  return cleaned || "file";
}

const IMAGE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tiff",
]);
const IMAGE_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/tiff",
]);

/** Magic-byte image sniff. Divergence: Python verifies by decoding
 * with PIL; TS checks the file signature only. */
export function sniffImage(data: Uint8Array): boolean {
  const starts = (bytes: number[]): boolean =>
    data.length >= bytes.length && bytes.every((b, i) => data[i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return true;
  if (starts([0xff, 0xd8, 0xff])) return true;
  if (
    data.length >= 6 &&
    new TextDecoder().decode(data.slice(0, 6)).match(/^GIF8[79]a$/) !== null
  )
    return true;
  if (
    data.length >= 12 &&
    new TextDecoder().decode(data.slice(0, 4)) === "RIFF" &&
    new TextDecoder().decode(data.slice(8, 12)) === "WEBP"
  )
    return true;
  if (starts([0x42, 0x4d])) return true;
  if (starts([0x49, 0x49, 0x2a, 0x00]) || starts([0x4d, 0x4d, 0x00, 0x2a]))
    return true;
  return false;
}

function serializeApproval(p: PendingApproval): Record<string, unknown> {
  const toolCall = asRecord(asRecord(p.extra["tool_call"])["input"]);
  return {
    request_id: p.request_id,
    session_id: p.session_id,
    root_session_id: p.root_session_id,
    owner_agent_id: p.owner_agent_id,
    agent_id: p.agent_id,
    tool_name: p.tool_name,
    ...approvalDisplayFields(p),
    severity: p.severity,
    findings_count: p.findings_count,
    findings_summary: p.result_summary,
    tool_params: toolCall,
    source_type: p.extra["source_type"] ?? "tool_guard",
    driver: p.extra["driver"] ?? null,
    reasoning: p.extra["reasoning"] ?? "",
    created_at: p.created_at,
    timeout_seconds: p.timeout_seconds,
  };
}

function tailTextFile(path: string, lines: number): string {
  const maxBytes = 512 * 1024;
  let data: Buffer;
  try {
    const size = statSync(path).size;
    if (size === 0) return "";
    const buf = readFileSync(path);
    data = size <= maxBytes ? buf : buf.subarray(buf.length - maxBytes);
  } catch {
    return "";
  }
  const text = data.toString("utf8");
  const parts = text.split(/\r\n|\r|\n/);
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.slice(-lines).join("\n");
}

export async function handleConsoleMiscRoute(
  req: Request,
  deps: ConsoleMiscRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const method = req.method;
  const url = new URL(req.url);
  const pushStore = deps.consolePushStore ?? consolePushStore;

  if (pathname === "/api/console/push-messages" && method === "GET") {
    const sessionId = url.searchParams.get("session_id");
    const messages = sessionId
      ? pushStore.take(sessionId)
      : pushStore.getRecent();
    const svc = deps.approvalService ?? getApprovalService();
    let pending: PendingApproval[];
    try {
      pending = svc.listPending();
    } catch {
      pending = [];
    }
    return json({
      messages,
      pending_approvals: pending.map(serializeApproval),
      notification_events: deps.notificationStore?.snapshot() ?? [],
    });
  }

  if (pathname === "/api/console/debug/backend-logs" && method === "GET") {
    const workingDir = deps.workingDir;
    if (!workingDir) return null;
    const rawLines = Number.parseInt(
      url.searchParams.get("lines") ?? "200",
      10,
    );
    const lines = Number.isFinite(rawLines)
      ? Math.min(MAX_DEBUG_LOG_LINES, Math.max(20, rawLines))
      : 200;
    const logPath = resolve(join(workingDir, LOG_BASENAME));
    const exists = ((): boolean => {
      try {
        return existsSync(logPath) && statSync(logPath).isFile();
      } catch {
        return false;
      }
    })();
    if (!exists) {
      return json({
        path: logPath,
        exists: false,
        lines,
        updated_at: null,
        size: 0,
        content: "",
      });
    }
    const st = statSync(logPath);
    return json({
      path: logPath,
      exists: true,
      lines,
      updated_at: st.mtimeMs / 1000,
      size: st.size,
      content: tailTextFile(logPath, lines),
    });
  }

  if (pathname === "/api/console/upload" && method === "POST") {
    const workingDir = deps.workingDir;
    if (!workingDir) return null;
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const workspaceDir = resolved.profile.workspace_dir;
    const mediaDir = deps.mediaDirFor
      ? deps.mediaDirFor(resolved.agentId, workspaceDir)
      : join(workspaceDir, "media");
    mkdirSync(mediaDir, { recursive: true });
    let file: File | null = null;
    try {
      if (declaredUploadTooLarge(req, uploadMaxSizeMb())) {
        return detail(
          `File too large. Maximum is ${uploadMaxSizeMb()} MB.`,
          413,
        );
      }
      const form = await req.formData();
      const entry = form.get("file");
      if (entry instanceof File) file = entry;
    } catch {
      file = null;
    }
    if (!file) return detail("Missing file", 422);
    const data = new Uint8Array(await file.arrayBuffer());
    const limitMb = uploadMaxSizeMb();
    if (limitMb !== null && data.length > limitMb * 1024 * 1024) {
      return detail(
        `File too large (${Math.floor(data.length / (1024 * 1024))} MB). Maximum is ${limitMb} MB.`,
        400,
      );
    }
    const safeName = safeFilename(file.name || "file");
    const dot = safeName.lastIndexOf(".");
    const suffix = dot >= 0 ? safeName.slice(dot).toLowerCase() : "";
    const contentType = (file.type || "").toLowerCase();
    if (IMAGE_CONTENT_TYPES.has(contentType) || IMAGE_EXTS.has(suffix)) {
      if (!sniffImage(data)) {
        return detail(
          "The image is damaged or unsupported. Please upload it again.",
          400,
        );
      }
    }
    const storedName = `${crypto.randomUUID().replace(/-/g, "")}_${safeName}`;
    const path = resolve(join(mediaDir, storedName));
    writeFileSync(path, data);
    return json({
      url: path,
      file_name: safeName,
      size: data.length,
    });
  }

  return null;
}
