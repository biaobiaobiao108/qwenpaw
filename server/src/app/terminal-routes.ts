import { existsSync, mkdirSync, statSync } from "node:fs";
import { isAuthEnabled, runtimeTokenMatches } from "./auth-store.ts";
import { extractBearerToken } from "./auth-routes.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import {
  normalizeDirEntries,
  ProjectDirUnavailableError,
  readChatMetaFromFile,
  resolveProjectDirForRequest,
} from "./project-dir.ts";
import { TerminalManager, type TerminalOwner } from "../services/terminal.ts";

export interface TerminalRouteDeps {
  workingDir?: string;
  terminalManager?: TerminalManager;
  authStore?: {
    verifyToken: (token: string) => string | null;
    hasRegisteredUsers: () => boolean;
  };
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface TerminalContext {
  manager: TerminalManager;
  owner: TerminalOwner;
  workspaceDir: string;
  agentProjectDirs: unknown;
}

async function terminalContext(
  req: Request,
  deps: TerminalRouteDeps,
  group: string,
): Promise<TerminalContext | Response> {
  if (!isAuthEnabled()) {
    return detail("Terminal requires QWENPAW_AUTH_ENABLED=true", 403);
  }
  const runtimeToken = process.env.QWENPAW_RUNTIME_INTERNAL_TOKEN ?? "";
  const trustedRuntime = runtimeTokenMatches(
    runtimeToken,
    req.headers.get("x-qwenpaw-runtime-token") ?? "",
  );
  let user: string;
  if (trustedRuntime) {
    user = "hub-runtime";
  } else {
    const bearer = extractBearerToken(req);
    const verified =
      bearer && deps.authStore?.hasRegisteredUsers()
        ? deps.authStore.verifyToken(bearer)
        : null;
    if (!verified) return detail("Terminal requires authentication", 401);
    user = verified;
  }
  const origin = req.headers.get("origin");
  if (origin && !trustedRuntime) {
    const configured = new Set(
      (process.env.QWENPAW_CORS_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const requestUrl = new URL(req.url);
    const ok =
      configured.has(origin) ||
      isSameOrigin(origin, requestUrl) ||
      isLocalConsole(origin, requestUrl);
    if (!ok) return detail("Cross-site terminal request rejected", 403);
  }
  const workingDir = deps.workingDir!;
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  const workspaceDir = resolved.profile.workspace_dir;
  const agentDirs = normalizeDirEntries(resolved.profile.project_dirs);
  const agentProjectDirs =
    agentDirs.length > 0
      ? agentDirs
      : typeof resolved.profile.project_dir === "string" &&
          resolved.profile.project_dir
        ? [resolved.profile.project_dir]
        : [];
  return {
    manager: deps.terminalManager ?? defaultManager,
    owner: [user, resolved.agentId, group],
    workspaceDir,
    agentProjectDirs,
  };
}

function isSameOrigin(origin: string, requestUrl: URL): boolean {
  try {
    return new URL(origin).origin === requestUrl.origin;
  } catch {
    return false;
  }
}

function isLocalConsole(origin: string, requestUrl: URL): boolean {
  try {
    const parsed = new URL(origin);
    const loopback = new Set(["localhost", "127.0.0.1", "::1"]);
    return (
      parsed.protocol === "http:" &&
      requestUrl.protocol === "http:" &&
      loopback.has(parsed.hostname) &&
      loopback.has(requestUrl.hostname)
    );
  } catch {
    return false;
  }
}

const defaultManager = new TerminalManager();

export async function handleTerminalRoute(
  req: Request,
  deps: TerminalRouteDeps,
  pathname: string,
): Promise<Response | null> {
  if (!deps.workingDir) return null;
  const method = req.method;
  if (pathname === "/api/terminals/status" && method === "GET") {
    if (!isAuthEnabled()) return json({ enabled: false });
    return json({ enabled: true });
  }
  const match = pathname.match(
    /^\/api\/terminals\/([^/]+)(?:\/([^/]+)(?:\/(output|input|resize))?)?$/,
  );
  if (!match) return null;
  const group = decodeURIComponent(match[1]!);
  if (!UUID_RE.test(group)) return detail("Terminal not found", 404);
  const ctx = await terminalContext(req, deps, group);
  if (ctx instanceof Response) return ctx;
  const terminalId = match[2];
  const sub = match[3];

  if (!terminalId && method === "GET") {
    return json(ctx.manager.list(ctx.owner));
  }
  if (!terminalId && method === "POST") {
    let cwd: string;
    let workspaceDir: string;
    try {
      const resolved = await resolveAgent(req, deps.workingDir!);
      if (resolved instanceof Response) return resolved;
      workspaceDir = resolved.profile.workspace_dir;
      const chatId = req.headers.get("x-chat-id");
      let chatMeta: unknown = null;
      if (chatId) {
        chatMeta = await readChatMetaFromFile(
          resolved.profile.workspace_dir,
          chatId,
        );
      }
      const pendingOverride = chatId
        ? null
        : req.headers.get("x-session-project-dir");
      const resolution = await resolveProjectDirForRequest({
        workspaceDir: resolved.profile.workspace_dir,
        agentProjectDirs: ctx.agentProjectDirs,
        chatMeta,
        pendingOverride,
      });
      cwd = resolution.primaryPath;
    } catch (exc) {
      if (exc instanceof ProjectDirUnavailableError) {
        return detail("Project directory is unavailable: " + exc.path, 400);
      }
      throw exc;
    }
    // The default workspace directory is created lazily on first
    // agent run; a fresh install has no directory yet. Create the
    // agent workspace itself (never an explicitly configured path).
    try {
      if (cwd === workspaceDir) {
        mkdirSync(cwd, { recursive: true });
      }
    } catch {
      // Fall through to the isDir check below for the error response.
    }
    let isDir: boolean;
    try {
      isDir = existsSync(cwd) && statSync(cwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) return detail("Project directory is unavailable", 400);
    try {
      return json(ctx.manager.create(ctx.owner, cwd));
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 409);
    }
  }
  if (!terminalId) return null;
  if (!UUID_RE.test(terminalId)) return detail("Terminal not found", 404);

  let session;
  try {
    session = ctx.manager.get(ctx.owner, terminalId);
  } catch {
    return detail("Terminal not found", 404);
  }

  if (sub === "output" && method === "GET") {
    const afterRaw = Number(new URL(req.url).searchParams.get("after") ?? "0");
    const after =
      Number.isFinite(afterRaw) && afterRaw >= 0 ? Math.trunc(afterRaw) : 0;
    return json(await session.output(after));
  }
  if (sub === "input" && method === "POST") {
    const body = await readJsonBody(req);
    const data = typeof body.data === "string" ? body.data : "";
    if (data.length < 1 || data.length > 16384) {
      return detail("data must be between 1 and 16384 characters", 422);
    }
    try {
      await session.write(data);
    } catch {
      return detail("Terminal has exited", 409);
    }
    return json({ ok: true });
  }
  if (sub === "resize" && method === "POST") {
    const body = await readJsonBody(req);
    const rows = body.rows;
    const cols = body.cols;
    if (
      typeof rows !== "number" ||
      typeof cols !== "number" ||
      !Number.isInteger(rows) ||
      !Number.isInteger(cols) ||
      rows < 2 ||
      rows > 500 ||
      cols < 2 ||
      cols > 500
    ) {
      return detail("rows and cols must be integers between 2 and 500", 422);
    }
    session.resize(rows, cols);
    return json({ ok: true });
  }
  if (!sub && method === "DELETE") {
    try {
      ctx.manager.close(ctx.owner, session.id);
    } catch {
      // Already gone, matching Python.
    }
    return json({ ok: true });
  }
  if (!sub && method === "PATCH") {
    const body = await readJsonBody(req);
    const title = typeof body.title === "string" ? body.title : "";
    if (title.length < 1 || title.length > 64) {
      return detail("title must be between 1 and 64 characters", 422);
    }
    if (!title.trim()) return detail("Terminal title must not be empty", 422);
    session.title = title.trim();
    return json(session.info());
  }
  return null;
}
