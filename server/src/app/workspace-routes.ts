import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
} from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { AgentMdManager, FileNotFoundError_ } from "../agents/agent-md.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import {
  dirKey,
  normalizeDirEntries,
  ProjectDirUnavailableError,
  readChatMetaFromFile,
  resolveProjectDirsForRequest,
} from "./project-dir.ts";
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_PAGE_SIZE,
  FileNotFoundError,
  FileVersionConflict,
  assertRealPathInside,
  getFileMetadata,
  InvalidCursor,
  InvalidWorkspacePath,
  listDirectory,
  MAX_PAGE_SIZE,
  NotADirectoryError,
  readFileChunk,
  resolveWorkspacePath,
  saveTextFile,
  WorkspaceOffsetError,
} from "../services/workspace-files.ts";

export interface WorkspaceRouteDeps {
  workingDir?: string;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}
function detailObject(value: unknown, status: number): Response {
  return json({ detail: value }, status);
}

interface AgentContext {
  agentId: string;
  workspaceDir: string;
  agentProjectDirs: unknown;
  profile: Record<string, unknown>;
}

async function agentContext(
  req: Request,
  workingDir: string,
): Promise<AgentContext | Response> {
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  const agentDirs = normalizeDirEntries(resolved.profile.project_dirs);
  const agentProjectDirs =
    agentDirs.length > 0
      ? agentDirs
      : typeof resolved.profile.project_dir === "string" &&
          resolved.profile.project_dir
        ? [resolved.profile.project_dir]
        : [];
  return {
    agentId: resolved.agentId,
    workspaceDir: resolved.profile.workspace_dir,
    agentProjectDirs,
    profile: resolved.profile as unknown as Record<string, unknown>,
  };
}

async function resolveFilesRoot(
  req: Request,
  ctx: AgentContext,
  root: string,
): Promise<string | Response> {
  if (root === "workspace") return ctx.workspaceDir;
  const chatId = req.headers.get("x-chat-id");
  let chatMeta: unknown = null;
  if (chatId) {
    const meta = await readChatMetaFromFile(ctx.workspaceDir, chatId);
    if (meta === null) return detail("Chat not found", 404);
    chatMeta = meta;
  }
  const pendingOverride = chatId
    ? null
    : req.headers.get("x-session-project-dir");
  let resolution;
  try {
    resolution = await resolveProjectDirsForRequest({
      workspaceDir: ctx.workspaceDir,
      agentProjectDirs: ctx.agentProjectDirs,
      chatMeta,
      pendingOverride,
    });
  } catch (exc) {
    if (exc instanceof ProjectDirUnavailableError) {
      return detail("Project directory is unavailable: " + exc.path, 400);
    }
    throw exc;
  }
  if (root === "project") {
    return resolution.entries[0]?.path ?? resolution.workspaceDir;
  }
  if (root.startsWith("project:")) {
    const candidate = root.slice("project:".length).trim();
    if (!candidate) return detail("root path is empty", 400);
    const candidateKey = dirKey(candidate);
    for (const entry of resolution.entries) {
      if (entry.key && entry.key === candidateKey) return entry.path;
    }
    return detail("Not a bound project directory", 403);
  }
  return detail("root must be project, project:<path> or workspace", 400);
}

function agentProjectDir(ctx: AgentContext): string {
  const entries = normalizeDirEntries(ctx.agentProjectDirs);
  return entries[0]?.path ?? ctx.workspaceDir;
}

import { declaredUploadTooLarge, uploadMaxSizeMb } from "../config/settings.ts";

function safeJoin(root: string, userPath: string): string | null {
  const rootResolved = resolve(root);
  const target = resolve(rootResolved, userPath);
  if (target !== rootResolved && !target.startsWith(rootResolved + sep))
    return null;
  try {
    return assertRealPathInside(root, target);
  } catch {
    return null;
  }
}

function mdManager(ctx: AgentContext): AgentMdManager {
  const running = (ctx.profile.running ?? {}) as Record<string, unknown>;
  const reme = (running.reme_light_memory_config ?? {}) as Record<
    string,
    unknown
  >;
  const daily =
    typeof reme.daily_dir === "string" && reme.daily_dir
      ? reme.daily_dir
      : "memory";
  const digest =
    typeof reme.digest_dir === "string" && reme.digest_dir
      ? reme.digest_dir
      : "digest";
  return new AgentMdManager(ctx.workspaceDir, daily, digest);
}

function mdEditedAt(mtimeMs: number): string {
  return new Date(mtimeMs).toISOString().replace(/Z$/, "+00:00");
}

const SKIP_NAMES = new Set([
  ".git",
  "__pycache__",
  ".venv",
  "node_modules",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".hypothesis",
]);

function isSkippedName(name: string): boolean {
  return name.startsWith(".") || SKIP_NAMES.has(name);
}

function listAllFiles(root: string): Array<Record<string, unknown>> {
  const files: Array<Record<string, unknown>> = [];
  const walk = (dir: string) => {
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const dirs = dirents
      .filter((d) => d.isDirectory() && !isSkippedName(d.name))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    const fnames = dirents
      .filter((d) => d.isFile() && !isSkippedName(d.name))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const f of fnames) {
      const full = join(dir, f.name);
      try {
        const st = statSync(full);
        const rel = full
          .slice(resolve(root).length + 1)
          .split(sep)
          .join("/");
        files.push({
          filename: rel,
          path: rel,
          size: st.size,
          modified_time: mdEditedAt(st.mtimeMs),
        });
      } catch {
        continue;
      }
    }
    for (const d of dirs) walk(join(dir, d.name));
  };
  walk(root);
  return files;
}

const CODE_FILE_MAX_BYTES = 5 * 1024 * 1024;
const BINARY_FILE_MAX_BYTES = 50 * 1024 * 1024;
const WATCH_HEARTBEAT_MS = 30_000;
const WATCH_POLL_MS = 1_000;
interface FsNameRules {
  caseSensitive: boolean;
  normalizationSensitive: boolean;
}
function platformNameRules(): FsNameRules {
  return { caseSensitive: true, normalizationSensitive: true };
}
function aliasesByWrite(
  directory: string,
  first: string,
  second: string,
): boolean {
  const firstPath = join(directory, first);
  const fd = openSync(firstPath, "wx", 0o600);
  closeSync(fd);
  try {
    return existsSync(join(directory, second));
  } finally {
    try {
      unlinkSync(firstPath);
    } catch {
      void 0;
    }
  }
}
function probeNameRules(directory: string): FsNameRules {
  const token = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  try {
    const caseAliases = aliasesByWrite(
      directory,
      ".qwenpaw-case-" + token + "-a",
      ".QWENPAW-CASE-" + token.toUpperCase() + "-A",
    );
    const composed = ".qwenpaw-unicode-" + token + "-é";
    const decomposed = ".qwenpaw-unicode-" + token + "-é";
    const normalizationAliases = aliasesByWrite(
      directory,
      composed,
      decomposed,
    );
    return {
      caseSensitive: !caseAliases,
      normalizationSensitive: !normalizationAliases,
    };
  } catch {
    return platformNameRules();
  }
}
function uploadNameKey(filename: string, rules: FsNameRules): string {
  const comparable = rules.normalizationSensitive
    ? filename
    : filename.normalize("NFC");
  return rules.caseSensitive ? comparable : comparable.toLowerCase();
}
function reservePath(target: string): boolean {
  try {
    const fd = openSync(target, "wx", 0o600);
    closeSync(fd);
    return true;
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw exc;
  }
}
function shouldSkipWatch(rel: string): boolean {
  return rel
    .split(sep)
    .some((part) => part.startsWith(".") || SKIP_NAMES.has(part));
}
function watchStream(req: Request, watchDir: string): Response {
  const encoder = new TextEncoder();
  let watcher: ReturnType<typeof watch> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  const known = new Map<string, { mtimeMs: number; size: number }>();
  let scanned = false;
  const scan = (): Map<string, { mtimeMs: number; size: number }> => {
    const out = new Map<string, { mtimeMs: number; size: number }>();
    const walk = (dir: string) => {
      let dirents;
      try {
        dirents = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of dirents) {
        const full = join(dir, entry.name);
        const rel = full
          .slice(resolve(watchDir).length + 1)
          .split(sep)
          .join("/");
        if (shouldSkipWatch(rel)) continue;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          try {
            const st = statSync(full);
            out.set(rel, { mtimeMs: st.mtimeMs, size: st.size });
          } catch {
            void 0;
          }
        }
      }
    };
    walk(watchDir);
    return out;
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        if (pollTimer) clearInterval(pollTimer);
        try {
          watcher?.close();
        } catch {
          void 0;
        }
      };
      const enqueue = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };
      const emitDiff = () => {
        if (!scanned) {
          known.clear();
          for (const [k, v] of scan()) known.set(k, v);
          scanned = true;
          return;
        }
        const next = scan();
        const events: Array<{ change: string; path: string }> = [];
        for (const [rel, info] of next) {
          const prev = known.get(rel);
          if (!prev) events.push({ change: "added", path: rel });
          else if (prev.mtimeMs !== info.mtimeMs || prev.size !== info.size)
            events.push({ change: "modified", path: rel });
        }
        for (const rel of known.keys())
          if (!next.has(rel)) events.push({ change: "deleted", path: rel });
        known.clear();
        for (const [k, v] of next) known.set(k, v);
        if (events.length > 0)
          enqueue(
            "data: " + JSON.stringify({ type: "file_change", events }) + "\n\n",
          );
      };
      enqueue('data: {"type": "connected"}\n\n');
      known.clear();
      for (const [k, v] of scan()) known.set(k, v);
      scanned = true;
      try {
        watcher = watch(watchDir, { recursive: true }, () => emitDiff());
      } catch {
        watcher = null;
      }
      pollTimer = setInterval(() => emitDiff(), WATCH_POLL_MS);
      timer = setInterval(() => enqueue(": heartbeat\n\n"), WATCH_HEARTBEAT_MS);
      req.signal.addEventListener(
        "abort",
        () => {
          cleanup();
          try {
            controller.close();
          } catch {
            void 0;
          }
        },
        { once: true },
      );
    },
    cancel() {
      closed = true;
      if (timer) clearInterval(timer);
      if (pollTimer) clearInterval(pollTimer);
      try {
        watcher?.close();
      } catch {
        void 0;
      }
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
const MIME_MAP: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  pdf: "application/pdf",
  csv: "text/csv",
};

export async function handleWorkspaceRoute(
  req: Request,
  deps: WorkspaceRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const workingDir = deps.workingDir;
  if (!workingDir) return null;
  const method = req.method;
  const url = new URL(req.url);
  const prefix = "/api/workspace";
  if (!pathname.startsWith(prefix + "/")) return null;
  const rest = pathname.slice(prefix.length + 1);

  const mdMatch = rest.match(/^files\/(.+)$/);
  const memoryMatch = rest.match(/^memory\/(.+)$/);
  const codeMatch = rest.match(/^code-files\/(.+)$/);
  const binaryMatch = rest.match(/^binary-files\/(.+)$/);

  if (rest === "files" && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    try {
      return json(mdManager(ctx).listWorkingMds());
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
  }
  if (mdMatch && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const fileName = decodeURIComponent(mdMatch[1]!);
    try {
      return json({ content: mdManager(ctx).readWorkingMd(fileName) });
    } catch (exc) {
      // A brand-new workspace has no HEARTBEAT.md yet; the settings page
      // edits it as empty content instead of showing a load failure.
      if (exc instanceof FileNotFoundError_ && fileName === "HEARTBEAT.md") {
        return json({ content: "" });
      }
      if (exc instanceof FileNotFoundError_) return detail(exc.message, 404);
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
  }
  if (mdMatch && method === "PUT") {
    const body = await readJsonBody(req);
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    try {
      mdManager(ctx).writeWorkingMd(
        decodeURIComponent(mdMatch[1]!),
        String(body.content ?? ""),
      );
      return json({ written: true });
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
  }
  if (rest === "memory" && method === "GET") {
    const sectionRaw = url.searchParams.get("section");
    if (
      sectionRaw !== null &&
      sectionRaw !== "daily" &&
      sectionRaw !== "digest"
    ) {
      return detail("Invalid section", 422);
    }
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    try {
      return json(mdManager(ctx).listMemoryMds(sectionRaw));
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
  }
  if (memoryMatch && (method === "GET" || method === "PUT")) {
    const sectionRaw = url.searchParams.get("section");
    if (
      sectionRaw !== null &&
      sectionRaw !== "daily" &&
      sectionRaw !== "digest"
    ) {
      return detail("Invalid section", 422);
    }
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const target = decodeURIComponent(memoryMatch[1]!);
    try {
      if (method === "GET") {
        return json({
          content: mdManager(ctx).readMemoryMd(target, sectionRaw),
        });
      }
      const body = await readJsonBody(req);
      mdManager(ctx).writeMemoryMd(
        target,
        String(body.content ?? ""),
        sectionRaw,
      );
      return json({ written: true });
    } catch (exc) {
      if (exc instanceof FileNotFoundError_) return detail(exc.message, 404);
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
  }

  const rootParam = url.searchParams.get("root") ?? "project";

  if (rest === "tree" && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const root = await resolveFilesRoot(req, ctx, rootParam);
    if (root instanceof Response) return root;
    const limitRaw = Number(url.searchParams.get("limit") ?? DEFAULT_PAGE_SIZE);
    if (
      !Number.isInteger(limitRaw) ||
      limitRaw < 1 ||
      limitRaw > MAX_PAGE_SIZE
    ) {
      return detail("limit must be between 1 and 500", 422);
    }
    // A bound root that does not exist yet is an empty directory, not a
    // missing one: create it so a fresh workspace opens without a 404.
    // Missing subdirectories still 404 through listDirectory below.
    if (!existsSync(root)) {
      try {
        mkdirSync(root, { recursive: true });
      } catch {
        // Fall through: listDirectory reports the real error.
      }
    }
    try {
      return json(
        listDirectory(
          root,
          url.searchParams.get("path") ?? "",
          url.searchParams.get("cursor"),
          limitRaw,
        ),
      );
    } catch (exc) {
      if (exc instanceof InvalidCursor || exc instanceof InvalidWorkspacePath) {
        return detail(exc.message, 400);
      }
      if (exc instanceof NotADirectoryError || isEnoent(exc))
        return detail("Directory not found", 404);
      throw exc;
    }
  }
  if (rest === "file-metadata" && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const root = await resolveFilesRoot(req, ctx, rootParam);
    if (root instanceof Response) return root;
    try {
      return json(getFileMetadata(root, url.searchParams.get("path") ?? ""));
    } catch (exc) {
      if (exc instanceof InvalidWorkspacePath) return detail(exc.message, 400);
      if (exc instanceof FileNotFoundError || isEnoent(exc))
        return detail("File not found", 404);
      throw exc;
    }
  }
  if (rest === "file-content" && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const root = await resolveFilesRoot(req, ctx, rootParam);
    if (root instanceof Response) return root;
    const offsetRaw = Number(url.searchParams.get("offset") ?? "0");
    const limitRaw = Number(
      url.searchParams.get("limit") ?? DEFAULT_CHUNK_SIZE,
    );
    if (
      !Number.isInteger(offsetRaw) ||
      offsetRaw < 0 ||
      !Number.isInteger(limitRaw) ||
      limitRaw < 1
    ) {
      return detail("Invalid offset or limit", 422);
    }
    try {
      return json(
        readFileChunk(
          root,
          url.searchParams.get("path") ?? "",
          offsetRaw,
          limitRaw,
        ),
      );
    } catch (exc) {
      if (exc instanceof InvalidWorkspacePath) return detail(exc.message, 400);
      if (exc instanceof WorkspaceOffsetError) return detail(exc.message, 416);
      if (exc instanceof FileVersionConflict)
        return detail("File changed while it was being read", 409);
      if (exc instanceof FileNotFoundError || isEnoent(exc))
        return detail("File not found", 404);
      throw exc;
    }
  }
  if (rest === "file-content" && method === "PUT") {
    const body = await readJsonBody(req);
    if (typeof body.content !== "string")
      return detail("content must be a string", 422);
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const root = await resolveFilesRoot(req, ctx, rootParam);
    if (root instanceof Response) return root;
    try {
      return json(
        saveTextFile(
          root,
          url.searchParams.get("path") ?? "",
          body.content,
          req.headers.get("if-match"),
        ),
      );
    } catch (exc) {
      if (exc instanceof InvalidWorkspacePath) return detail(exc.message, 400);
      if (exc instanceof FileVersionConflict)
        return detail("File changed on disk", 409);
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
  }
  if (rest === "file-download" && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const root = await resolveFilesRoot(req, ctx, rootParam);
    if (root instanceof Response) return root;
    const apiPath = url.searchParams.get("path") ?? "";
    let target: string;
    try {
      target = resolveWorkspacePath(root, apiPath);
    } catch (exc) {
      if (exc instanceof InvalidWorkspacePath) return detail(exc.message, 400);
      throw exc;
    }
    let info;
    try {
      info = statSync(target, { bigint: true });
    } catch {
      return detail("File not found", 404);
    }
    if (!info.isFile()) return detail("File not found", 404);
    const filename = target.split(sep).pop()!.replace(/"/g, "");
    const mime = Bun.file(target).type || "application/octet-stream";
    const quoted = encodeURIComponent(filename);
    const disposition =
      quoted === filename
        ? 'attachment; filename="' + filename + '"'
        : "attachment; filename*=utf-8''" + quoted;
    return new Response(Bun.file(target), {
      headers: {
        "content-type": mime,
        "accept-ranges": "bytes",
        "content-disposition": disposition,
        "content-length": String(info.size),
        etag: 'W/"' + info.mtimeNs.toString() + "-" + String(info.size) + '"',
      },
    });
  }

  if (rest === "code-files" && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    return json(listAllFiles(agentProjectDir(ctx)));
  }
  if (binaryMatch && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const filePath = decodeURIComponent(binaryMatch[1]!);
    const target = safeJoin(agentProjectDir(ctx), filePath);
    if (!target) return detail("Path traversal not allowed", 400);
    const ext = extname(target).slice(1).toLowerCase();
    const mime = MIME_MAP[ext];
    if (!mime)
      return detail("Preview not supported for ." + ext + " files", 415);
    let size: number;
    try {
      size = statSync(target).size;
    } catch (exc) {
      if (isEnoent(exc)) return detail("File not found", 404);
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
    if (size > BINARY_FILE_MAX_BYTES) {
      return detail(
        "File too large for preview (" +
          Math.floor(size / 1048576) +
          " MB > 50 MB limit)",
        413,
      );
    }
    return new Response(Bun.file(target), {
      headers: { "content-type": mime, "content-length": String(size) },
    });
  }
  if (codeMatch && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const filePath = decodeURIComponent(codeMatch[1]!);
    const target = safeJoin(agentProjectDir(ctx), filePath);
    if (!target) return detail("Path traversal not allowed", 400);
    let info;
    try {
      info = statSync(target, { bigint: true });
    } catch (exc) {
      if (isEnoent(exc)) return detail("File not found", 404);
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
    if (!info.isFile()) return detail("File not found", 404);
    const etag =
      'W/"' + info.mtimeNs.toString() + "-" + String(info.size) + '"';
    if (req.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { etag } });
    }
    if (info.size > CODE_FILE_MAX_BYTES) {
      return detail(
        "File too large to open in editor (" +
          Math.floor(Number(info.size) / 1048576) +
          " MB > 5 MB limit)",
        413,
      );
    }
    let content: string;
    try {
      const bytes = new Uint8Array(await Bun.file(target).arrayBuffer());
      const { decodeTextBytes } = await import("../agents/agent-md.ts");
      content = decodeTextBytes(bytes);
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
    return new Response(JSON.stringify({ path: filePath, content }), {
      headers: { "content-type": "application/json", etag },
    });
  }
  if (codeMatch && method === "PUT") {
    const body = await readJsonBody(req);
    const contentRaw = body.content ?? "";
    if (typeof contentRaw !== "string")
      return detail("content must be a string", 422);
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const filePath = decodeURIComponent(codeMatch[1]!);
    const target = safeJoin(agentProjectDir(ctx), filePath);
    if (!target) return detail("Path traversal not allowed", 400);
    try {
      await Bun.$`mkdir -p ${join(target, "..")}`.quiet();
      await Bun.write(target, contentRaw);
      const size = statSync(target).size;
      return json({ path: filePath, size });
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 500);
    }
  }

  if (rest === "html-file-uri" && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const root = await resolveFilesRoot(req, ctx, rootParam);
    if (root instanceof Response) return root;
    const apiPath = url.searchParams.get("path") ?? "";
    let target: string;
    try {
      target = resolveWorkspacePath(root, apiPath);
    } catch (exc) {
      if (exc instanceof InvalidWorkspacePath) return detail(exc.message, 400);
      throw exc;
    }
    const ext = extname(target).toLowerCase();
    if (ext !== ".html" && ext !== ".htm")
      return detail("Path must reference an HTML file", 400);
    let info;
    try {
      info = statSync(target);
    } catch {
      return detail("File not found", 404);
    }
    if (!info.isFile()) return detail("File not found", 404);
    const uri =
      "file://" +
      target
        .split(sep)
        .map((seg) => encodeURIComponent(seg))
        .join("/");
    return json({ uri });
  }
  if (rest === "file-upload" && method === "POST") {
    const conflict = url.searchParams.get("conflict");
    if (
      conflict !== null &&
      conflict !== "overwrite" &&
      conflict !== "skip" &&
      conflict !== "rename"
    ) {
      return detail("conflict must be overwrite, skip, or rename", 400);
    }
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const root = await resolveFilesRoot(req, ctx, rootParam);
    if (root instanceof Response) return root;
    const dirParam = url.searchParams.get("path") ?? "";
    let directory: string;
    try {
      directory = resolveWorkspacePath(root, dirParam, { allowRoot: true });
    } catch (exc) {
      if (exc instanceof InvalidWorkspacePath) return detail(exc.message, 400);
      throw exc;
    }
    try {
      if (!statSync(directory).isDirectory())
        return detail("Upload directory not found", 404);
    } catch {
      return detail("Upload directory not found", 404);
    }
    let form: Awaited<ReturnType<Request["formData"]>>;
    try {
      if (declaredUploadTooLarge(req, uploadMaxSizeMb())) {
        return detail(
          "Upload exceeds the " + uploadMaxSizeMb() + " MB limit",
          413,
        );
      }
      form = await req.formData();
    } catch {
      return detail("Invalid multipart form", 422);
    }
    const uploads: File[] = [];
    for (const entry of form.getAll("files")) {
      if (entry instanceof File) uploads.push(entry);
    }
    const uploadLimitMb = uploadMaxSizeMb();
    if (uploadLimitMb !== null) {
      const maxBytes = uploadLimitMb * 1024 * 1024;
      for (const file of uploads) {
        if (file.size > maxBytes) {
          return detail(
            `File too large (${file.name}). Maximum is ${uploadLimitMb} MB.`,
            413,
          );
        }
      }
    }
    interface Prepared {
      file: File;
      filename: string;
      target: string;
    }
    const prepared: Prepared[] = [];
    const conflicts: string[] = [];
    const rules = probeNameRules(directory);
    const seen = new Set<string>();
    for (const file of uploads) {
      const filename = file.name;
      if (filename.includes("/") || filename.includes("\\")) {
        return detail("Upload filename must not contain a path", 400);
      }
      let target: string;
      try {
        target = resolveWorkspacePath(directory, filename, {
          portable: true,
        });
      } catch (exc) {
        if (exc instanceof InvalidWorkspacePath)
          return detail(exc.message, 400);
        throw exc;
      }
      const key = uploadNameKey(filename, rules);
      if (existsSync(target) || seen.has(key)) conflicts.push(filename);
      seen.add(key);
      prepared.push({ file, filename, target });
    }
    if (conflicts.length > 0 && conflict === null) {
      return detailObject({ code: "upload_conflict", files: conflicts }, 409);
    }
    interface Allocated {
      file: File;
      filename: string;
      finalPath: string | null;
      requested: string;
    }
    const allocated: Allocated[] = [];
    const reservations = new Set<string>();
    for (const item of prepared) {
      if (conflict === "overwrite") {
        allocated.push({
          file: item.file,
          filename: item.filename,
          finalPath: item.target,
          requested: item.target,
        });
        continue;
      }
      if (reservePath(item.target)) {
        reservations.add(item.target);
        allocated.push({
          file: item.file,
          filename: item.filename,
          finalPath: item.target,
          requested: item.target,
        });
        continue;
      }
      if (conflict === "skip") {
        allocated.push({
          file: item.file,
          filename: item.filename,
          finalPath: null,
          requested: item.target,
        });
        continue;
      }
      if (conflict !== "rename") {
        for (const r of reservations) {
          try {
            unlinkSync(r);
          } catch {
            void 0;
          }
        }
        return detailObject(
          { code: "upload_conflict", files: [item.filename] },
          409,
        );
      }
      const ext = extname(item.target);
      const stem = item.target.slice(0, item.target.length - ext.length);
      let placed = false;
      for (let i = 1; i < 10_000; i++) {
        const candidate = stem + " (" + i + ")" + ext;
        if (reservePath(candidate)) {
          reservations.add(candidate);
          allocated.push({
            file: item.file,
            filename: item.filename,
            finalPath: candidate,
            requested: item.target,
          });
          placed = true;
          break;
        }
      }
      if (!placed) {
        for (const r of reservations) {
          try {
            unlinkSync(r);
          } catch {
            void 0;
          }
        }
        return detail("Unable to allocate a conflict-free filename", 500);
      }
    }
    const toPosix = (p: string) =>
      p
        .slice(resolve(root).length + 1)
        .split(sep)
        .join("/");
    const results: Array<Record<string, unknown>> = [];
    try {
      for (const item of allocated) {
        if (item.finalPath === null) {
          results.push({
            name: item.filename,
            path: toPosix(item.requested),
            status: "skipped",
          });
          continue;
        }
        const data = new Uint8Array(await item.file.arrayBuffer());
        const tmpName =
          "." +
          item.finalPath.split(sep).pop() +
          "." +
          crypto.randomUUID().replace(/-/g, "").slice(0, 12) +
          ".qwenpaw.tmp";
        const tmpPath = join(directory, tmpName);
        await Bun.write(tmpPath, data);
        renameSync(tmpPath, item.finalPath);
        reservations.delete(item.finalPath);
        results.push({
          name: item.filename,
          path: toPosix(item.finalPath),
          size: data.length,
          status: "uploaded",
        });
      }
    } finally {
      for (const r of reservations) {
        try {
          unlinkSync(r);
        } catch {
          void 0;
        }
      }
    }
    return json({ files: results });
  }
  if (rest === "watch" && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const root = await resolveFilesRoot(req, ctx, rootParam);
    if (root instanceof Response) return root;
    return watchStream(req, root);
  }

  return null;
}

function isEnoent(exc: unknown): boolean {
  return (
    typeof exc === "object" &&
    exc !== null &&
    (exc as NodeJS.ErrnoException).code === "ENOENT"
  );
}

void existsSync;
