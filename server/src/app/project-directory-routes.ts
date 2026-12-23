import { patchJson } from "./json-file.ts";
// Agent-default project directory management under
// /api/workspace/project-directory*. Defaults persist on the
// agent profile (project_dirs list plus
// legacy project_dir primary mirror) in workspace/agent.json.
// Chat-scoped overrides live in chats-routes.ts.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { extractAndValidateZip } from "../agents/skill-system/store.ts";
import {
  agentProjectDirsFromConfig,
  MAX_PROJECT_DIRS,
  nestedRootPairs,
  normalizeDirEntry,
  normalizeDirEntryList,
  normalizeProjectDir,
  normalizeProjectDirList,
  primaryOf,
  pythonResolve,
  resolveEffectiveProjectDirs,
} from "../services/project-directory.ts";
import {
  agentJsonPath,
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import { autoInitRepo, resolveBranch } from "./git-routes.ts";

export interface ProjectDirectoryDeps {
  workingDir?: string;
  onAgentReload?: (agentId: string) => void;
}

type JsonObj = Record<string, unknown>;

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

const CODING_PROJECT_SUBDIR = "coding_projects";
const PREFIX = "/api/workspace/project-directory";

interface AgentCtx {
  agentId: string;
  workspaceDir: string;
  profile: JsonObj;
}

async function agentContext(
  req: Request,
  workingDir: string,
): Promise<AgentCtx | Response> {
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  return {
    agentId: resolved.agentId,
    workspaceDir: resolved.profile.workspace_dir,
    profile: resolved.profile as unknown as JsonObj,
  };
}

async function readProfileDoc(
  workingDir: string,
  agentId: string,
): Promise<{ path: string; doc: JsonObj } | null> {
  const path = await agentJsonPath(workingDir, agentId);
  if (!path) return null;
  const file = Bun.file(path);
  const doc = (await file.exists())
    ? ((await file.json().catch(() => ({}))) as JsonObj)
    : {};
  return { path, doc };
}

async function saveProfileDoc(
  workingDir: string,
  agentId: string,
  mutate: (doc: JsonObj) => void,
): Promise<void> {
  const loaded = await readProfileDoc(workingDir, agentId);
  if (!loaded) return;
  await patchJson(loaded.path, loaded.doc, (doc) => {
    mutate(doc);
    return doc;
  });
}

// _save_project_dir: promote one directory to primary without
// dropping other defaults; null clears both fields.
async function saveProjectDir(
  workingDir: string,
  agentId: string,
  projectDir: string | null,
): Promise<void> {
  await saveProfileDoc(workingDir, agentId, (doc) => {
    if (projectDir === null) {
      doc["project_dir"] = null;
      doc["project_dirs"] = [];
      return;
    }
    const primary = normalizeDirEntry(projectDir);
    if (!primary) return;
    const existing = normalizeDirEntryList(doc["project_dirs"]);
    const matched = existing.find((e) => e.key === primary.key);
    const ordered = [
      matched ?? primary,
      ...existing.filter((e) => e.key !== primary.key),
    ].slice(0, MAX_PROJECT_DIRS);
    doc["project_dir"] = primary.path;
    doc["project_dirs"] = ordered.map((e) => ({
      path: e.path,
      label: e.label,
    }));
  });
}

async function saveProjectDirs(
  workingDir: string,
  agentId: string,
  entries: Array<{ path: string; label: string | null }>,
): Promise<void> {
  await saveProfileDoc(workingDir, agentId, (doc) => {
    doc["project_dirs"] = entries;
    doc["project_dir"] = entries[0]?.path ?? null;
  });
}

function dirsSnapshot(ctx: AgentCtx): JsonObj {
  const resolved = resolveEffectiveProjectDirs({
    workspaceDir: ctx.workspaceDir,
    agentProjectDirs: agentProjectDirsFromConfig({
      project_dirs: ctx.profile["project_dirs"],
      project_dir: ctx.profile["project_dir"],
    }),
  });
  const nearest = new Map<number, string>();
  for (const [child, ancestor] of nestedRootPairs(
    resolved.dirs.map((d) => d.path),
  )) {
    const candidate = resolved.dirs[ancestor]!.path;
    const current = nearest.get(child);
    if (!current || candidate.length > current.length) {
      nearest.set(child, candidate);
    }
  }
  return {
    project_dirs: resolved.dirs.map((entry, index) => ({
      path: entry.path,
      label: entry.label,
      exists: entry.exists,
      nested_with: nearest.get(index) ?? null,
      is_workspace: Boolean(entry.key) && entry.key === resolved.workspaceKey,
    })),
    source: resolved.source,
    workspace_dir: ctx.workspaceDir,
    workspace_exists: resolved.workspaceExists,
  };
}

function safeProjectDest(base: string, name: string): string | null {
  const cleaned = name.trim();
  if (
    !cleaned ||
    cleaned === "." ||
    cleaned === ".." ||
    cleaned.includes("/") ||
    cleaned.includes("\\") ||
    cleaned.includes("\0")
  ) {
    return null;
  }
  const baseResolved = resolve(base);
  const target = resolve(baseResolved, cleaned);
  if (target !== baseResolved && !target.startsWith(baseResolved + sep)) {
    return null;
  }
  return target;
}

function projectsBase(workspaceDir: string): string {
  return join(workspaceDir, CODING_PROJECT_SUBDIR);
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const SENSITIVE_DIR_NAMES = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".azure",
  ".claude",
  ".password-store",
]);
const SENSITIVE_FILE_NAMES = new Set([
  ".env",
  ".netrc",
  ".npmrc",
  ".yarnrc",
  ".pypirc",
  ".gitconfig",
  ".git-credentials",
  ".terraformrc",
  ".vault-token",
]);
const SENSITIVE_DIR_SEQUENCES: string[][] = [
  [".config", "gcloud"],
  [".config", "nix"],
  [".config", "gh"],
  ["library", "keychains"],
  ["library", "cookies"],
  ["library", "application support", "google", "chrome"],
  ["library", "application support", "firefox"],
  ["appdata", "roaming", "gcloud"],
  ["appdata", "roaming", "github cli"],
  ["appdata", "local", "google", "chrome", "user data"],
  ["appdata", "roaming", "mozilla", "firefox"],
];
const IMPORT_EXCLUDED = new Set([
  "node_modules",
  ".next",
  "dist",
  "build",
  "__pycache__",
  ".cache",
  ".venv",
  "venv",
  ".mypy_cache",
  ".tox",
]);

function matchesSensitiveSequence(partsLower: string[]): string[] | null {
  for (const seq of SENSITIVE_DIR_SEQUENCES) {
    for (let i = 0; i + seq.length <= partsLower.length; i++) {
      if (seq.every((part, j) => partsLower[i + j] === part)) return seq;
    }
  }
  return null;
}

function validateImportSource(source: string): Response | null {
  const home = pythonResolve(homedir());
  const rel = source.startsWith(home + sep)
    ? source.slice(home.length + 1)
    : null;
  if (rel === null) {
    return detail(`Source must be under home directory: ${home}`, 403);
  }
  if (source === home) {
    return detail("Cannot import the entire home directory", 403);
  }
  const parts = rel.split(sep).filter(Boolean);
  for (const part of parts) {
    const low = part.toLowerCase();
    if (SENSITIVE_DIR_NAMES.has(low) || SENSITIVE_FILE_NAMES.has(low)) {
      return detail(`Path contains sensitive component: ${part}`, 403);
    }
  }
  const seq = matchesSensitiveSequence(parts.map((p) => p.toLowerCase()));
  if (seq) {
    return detail(
      `Path contains sensitive directory sequence: ${seq.join("/")}`,
      403,
    );
  }
  return null;
}

function validateDirectoryName(name: string): string | Response {
  const normalized = name.trim();
  if (!normalized) return detail("Directory name cannot be empty", 400);
  if (normalized === "." || normalized === "..") {
    return detail("Directory name must be a direct child name", 400);
  }
  // eslint-disable-next-line no-control-regex
  const invalid = /[<>:"/\\|?*\x00-\x1f\x7f]/;
  if (invalid.test(normalized)) {
    return detail("Directory name contains invalid characters", 400);
  }
  if (normalized.endsWith(" ") || normalized.endsWith(".")) {
    return detail("Directory name cannot end with a space or dot", 400);
  }
  const reserved = new Set([
    "CON",
    "PRN",
    "AUX",
    "NUL",
    ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
  ]);
  if (reserved.has(normalized.split(".")[0]!.toUpperCase())) {
    return detail("Directory name is reserved", 400);
  }
  return normalized;
}

async function runGitInitIfNeeded(path: string): Promise<void> {
  const { needsInit } = await resolveBranch(path);
  if (needsInit) await autoInitRepo(path);
}

export async function handleProjectDirectoryRoute(
  req: Request,
  deps: ProjectDirectoryDeps,
  pathname: string,
): Promise<Response | null> {
  const workingDir = deps.workingDir;
  if (!workingDir) return null;
  if (pathname !== PREFIX && !pathname.startsWith(PREFIX + "/")) return null;
  const rest = pathname.slice(PREFIX.length);
  const method = req.method;
  const url = new URL(req.url);

  // GET /dirs — agent default directories snapshot. This does not
  // resolve an agent here, but every other endpoint does; browse-dirs
  // is agent-independent too. dirs needs the agent profile.
  if (rest === "/dirs" && method === "GET") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    return json(dirsSnapshot(ctx));
  }
  if (rest === "/dirs" && method === "PUT") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const body = await readJsonBody(req);
    const rawList = Array.isArray(body["project_dirs"])
      ? (body["project_dirs"] as unknown[])
      : [];
    if (rawList.length === 0 || rawList.length > MAX_PROJECT_DIRS) {
      return detail(
        rawList.length === 0
          ? "project_dirs must contain a valid directory"
          : `project_dirs supports at most ${MAX_PROJECT_DIRS} entries`,
        422,
      );
    }
    const entries = normalizeProjectDirList(rawList);
    if (entries.length === 0) {
      return detail("project_dirs must contain a valid directory", 422);
    }
    const missing = entries.find((e) => !isDir(e.path));
    if (missing) return detail(`Not a directory: ${missing.path}`, 422);
    await saveProjectDirs(workingDir, ctx.agentId, entries);
    const fresh = await agentContext(req, workingDir);
    if (fresh instanceof Response) return fresh;
    deps.onAgentReload?.(ctx.agentId);
    return json(dirsSnapshot(fresh));
  }
  if (rest === "/dirs" && method === "DELETE") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    await saveProjectDirs(workingDir, ctx.agentId, []);
    const fresh = await agentContext(req, workingDir);
    if (fresh instanceof Response) return fresh;
    deps.onAgentReload?.(ctx.agentId);
    return json(dirsSnapshot(fresh));
  }

  // GET /browse-dirs and POST /browse-dirs/create are
  // agent-independent (create only resolves the agent to
  // 404 unknown/disabled agents).
  if (rest === "/browse-dirs" && method === "GET") {
    const rawPath = url.searchParams.get("path") ?? "~";
    const showHidden = url.searchParams.get("show_hidden") === "true";
    const target = pythonResolve(rawPath);
    if (!existsSync(target)) {
      return detail(`Path does not exist: ${target}`, 400);
    }
    if (!isDir(target)) {
      return detail(`Not a directory: ${target}`, 400);
    }
    let entries: Array<{ name: string; path: string }>;
    try {
      entries = [];
      for (const name of readdirSync(target).sort()) {
        if (!showHidden && name.startsWith(".")) continue;
        const path = join(target, name);
        try {
          if (statSync(path).isDirectory()) entries.push({ name, path });
        } catch {
          continue;
        }
      }
    } catch (exc) {
      const code = (exc as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") {
        return detail(`Permission denied: ${target}`, 403);
      }
      if (code === "ENOENT")
        return detail(`Path does not exist: ${target}`, 400);
      return detail(`Failed to list directory: ${target}`, 500);
    }
    const parent = dirname(target);
    return json({
      current: target,
      parent: parent === target ? null : parent,
      dirs: entries,
    });
  }
  if (rest === "/browse-dirs/create" && method === "POST") {
    const ctx = await agentContext(req, workingDir);
    if (ctx instanceof Response) return ctx;
    void ctx;
    const body = await readJsonBody(req);
    const name = validateDirectoryName(
      typeof body["name"] === "string" ? body["name"] : "",
    );
    if (name instanceof Response) return name;
    const parentRaw = typeof body["parent"] === "string" ? body["parent"] : "";
    const parent = pythonResolve(parentRaw);
    if (!existsSync(parent)) {
      return detail(`Path does not exist: ${parent}`, 400);
    }
    if (!isDir(parent)) return detail(`Not a directory: ${parent}`, 400);
    const target = join(parent, name);
    try {
      mkdirSync(target);
    } catch (exc) {
      const code = (exc as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        return detail(`Directory already exists: ${target}`, 409);
      }
      if (code === "EACCES" || code === "EPERM") {
        return detail(`Permission denied: ${target}`, 403);
      }
      return detail(`Failed to create directory: ${target}`, 500);
    }
    return json({ path: target, name }, 201);
  }

  const ctx = await agentContext(req, workingDir);
  if (ctx instanceof Response) return ctx;
  const reload = () => deps.onAgentReload?.(ctx.agentId);

  // GET "" — active (primary) project directory.
  if (rest === "" && method === "GET") {
    const resolved = resolveEffectiveProjectDirs({
      workspaceDir: ctx.workspaceDir,
      agentProjectDirs: agentProjectDirsFromConfig({
        project_dirs: ctx.profile["project_dirs"],
        project_dir: ctx.profile["project_dir"],
      }),
    });
    const primary = primaryOf(resolved);
    return json({
      path: primary.path,
      name: basename(primary.path),
      is_workspace_default: resolved.dirs.length === 0,
      workspace_dir: ctx.workspaceDir,
      exists: existsSync(primary.path),
    });
  }
  // PUT "" — set or clear the primary project directory.
  if (rest === "" && method === "PUT") {
    const body = await readJsonBody(req);
    const rawPath = body["path"];
    let target: string | null = null;
    if (rawPath !== null && rawPath !== undefined) {
      if (typeof rawPath !== "string") {
        return detail("path must be a string or null", 422);
      }
      target = normalizeProjectDir(rawPath);
      if (!existsSync(target)) {
        return detail(`Path does not exist: ${target}`, 400);
      }
      if (!isDir(target)) {
        return detail(`Path is not a directory: ${target}`, 400);
      }
    }
    await saveProjectDir(workingDir, ctx.agentId, target);
    reload();
    const codingDir = target ?? ctx.workspaceDir;
    return json({
      path: codingDir,
      name: basename(codingDir),
      is_workspace_default: target === null,
    });
  }

  // POST /create — new empty project under coding_projects/, git init.
  if (rest === "/create" && method === "POST") {
    const body = await readJsonBody(req);
    const name = typeof body["name"] === "string" ? body["name"].trim() : "";
    if (!name) return detail("Project name cannot be empty", 400);
    const base = projectsBase(ctx.workspaceDir);
    const target = safeProjectDest(base, name);
    if (!target) return detail(`Invalid project name: ${name}`, 400);
    mkdirSync(target, { recursive: true });
    const proc = Bun.spawn(["git", "init"], {
      cwd: target,
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;
    await saveProjectDir(workingDir, ctx.agentId, target);
    reload();
    return json({ path: target, name: basename(target) });
  }

  // GET /list — subdirectories of coding_projects/.
  if (rest === "/list" && method === "GET") {
    const base = projectsBase(ctx.workspaceDir);
    if (!existsSync(base)) return json([]);
    const resolved = resolveEffectiveProjectDirs({
      workspaceDir: ctx.workspaceDir,
      agentProjectDirs: agentProjectDirsFromConfig({
        project_dirs: ctx.profile["project_dirs"],
        project_dir: ctx.profile["project_dir"],
      }),
    });
    const current = primaryOf(resolved).path;
    const results = readdirSync(base)
      .sort()
      .filter((name) => {
        try {
          return statSync(join(base, name)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((name) => {
        const path = join(base, name);
        return {
          path,
          name,
          is_git: existsSync(join(path, ".git")),
          is_active: resolve(path) === resolve(current),
        };
      });
    return json(results);
  }

  // POST /import-local — copy a local directory into coding_projects/.
  if (rest === "/import-local" && method === "POST") {
    const body = await readJsonBody(req);
    const rawPath = typeof body["path"] === "string" ? body["path"] : "";
    const source = pythonResolve(rawPath);
    if (!existsSync(source)) {
      return detail(`Path does not exist: ${source}`, 400);
    }
    if (!isDir(source)) return detail(`Not a directory: ${source}`, 400);
    const sourceInvalid = validateImportSource(source);
    if (sourceInvalid) return sourceInvalid;
    const destName =
      typeof body["name"] === "string" && body["name"].trim()
        ? body["name"].trim()
        : basename(source);
    const base = projectsBase(ctx.workspaceDir);
    const dest = safeProjectDest(base, destName);
    if (!dest) return detail(`Invalid project name: ${destName}`, 400);
    const excluded: string[] = [];
    let copyError: string | null = null;
    try {
      mkdirSync(base, { recursive: true });
      cpSync(source, dest, {
        recursive: true,
        dereference: false,
        filter: (src: string) => {
          const rel = src.slice(source.length).split(sep).filter(Boolean);
          const name = rel[rel.length - 1] ?? "";
          const low = name.toLowerCase();
          const link = (() => {
            try {
              return lstatSync(src).isSymbolicLink();
            } catch {
              return false;
            }
          })();
          const sensitive =
            SENSITIVE_DIR_NAMES.has(low) || SENSITIVE_FILE_NAMES.has(low);
          const seqParts = [
            ...source.split(sep).map((p) => p.toLowerCase()),
            ...rel.map((p) => p.toLowerCase()),
          ];
          const completesSequence =
            !sensitive &&
            matchesSensitiveSequence(seqParts) !== null &&
            matchesSensitiveSequence(seqParts.slice(0, -1)) === null;
          const excludedName =
            IMPORT_EXCLUDED.has(name) || name.endsWith(".egg-info");
          if (link || sensitive || completesSequence) {
            excluded.push(rel.join("/"));
            return false;
          }
          return !excludedName;
        },
      });
    } catch (exc) {
      copyError = exc instanceof Error ? exc.message : String(exc);
    }
    if (copyError !== null) return detail(copyError, 500);
    await saveProjectDir(workingDir, ctx.agentId, dest);
    reload();
    const result: JsonObj = { path: dest, name: basename(dest) };
    if (excluded.length > 0) {
      result["excluded"] = [...new Set(excluded)].sort();
    }
    return json(result);
  }

  // POST /upload-zip?name=... — extract a zip into coding_projects/.
  if (rest === "/upload-zip" && method === "POST") {
    const nameParam = url.searchParams.get("name") ?? "";
    const base = projectsBase(ctx.workspaceDir);
    const dest = safeProjectDest(base, nameParam);
    if (!dest) return detail(`Invalid project name: ${nameParam}`, 400);
    let form: Awaited<ReturnType<Request["formData"]>>;
    try {
      form = await req.formData();
    } catch {
      return detail("file is required", 400);
    }
    const fileEntry = form.get("file");
    if (!(fileEntry instanceof File)) return detail("file is required", 400);
    const data = new Uint8Array(await fileEntry.arrayBuffer());
    try {
      mkdirSync(dest, { recursive: true });
      await extractAndValidateZip(data, dest);
    } catch (exc) {
      const message = exc instanceof Error ? exc.message : String(exc);
      const clientError =
        message.includes("Unsafe path") ||
        message.includes("Symlink not allowed") ||
        message.includes("not a valid zip");
      return detail(message, clientError ? 400 : 500);
    }
    await runGitInitIfNeeded(dest);
    await saveProjectDir(workingDir, ctx.agentId, dest);
    reload();
    return json({ path: dest, name: basename(dest) });
  }

  // POST /clone — git clone into coding_projects/, SSE progress.
  if (rest === "/clone" && method === "POST") {
    const body = await readJsonBody(req);
    const cloneUrl = typeof body["url"] === "string" ? body["url"].trim() : "";
    if (!cloneUrl) return detail("URL cannot be empty", 400);
    if (
      cloneUrl.startsWith("-") ||
      cloneUrl.includes("\0") ||
      /[\r\n]/.test(cloneUrl)
    ) {
      return detail("Invalid repository URL", 400);
    }
    let repoName =
      typeof body["name"] === "string" && body["name"].trim()
        ? body["name"].trim()
        : (cloneUrl.replace(/\/+$/, "").split("/").pop() ?? "");
    if (repoName.endsWith(".git")) repoName = repoName.slice(0, -4);
    if (!repoName) return detail("Cannot derive repo name from URL", 400);
    const base = projectsBase(ctx.workspaceDir);
    const target = safeProjectDest(base, repoName);
    if (!target) return detail(`Invalid project name: ${repoName}`, 400);
    const agentId = ctx.agentId;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const emit = (payload: JsonObj) => {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
          );
        };
        try {
          mkdirSync(base, { recursive: true });
          const proc = Bun.spawn(
            ["git", "clone", "--progress", "--", cloneUrl, target],
            {
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          const reader = (
            proc.stdout as ReadableStream<Uint8Array>
          ).getReader();
          const errReader = (
            proc.stderr as ReadableStream<Uint8Array>
          ).getReader();
          const pump = async (
            r: ReadableStreamDefaultReader<Uint8Array>,
          ): Promise<string> => {
            const decoder = new TextDecoder();
            let buf = "";
            for (;;) {
              const { done, value } = await r.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              let idx = -1;
              let sepLen = 1;
              for (const candidate of ["\r\n", "\r", "\n"]) {
                const pos = buf.indexOf(candidate);
                if (pos !== -1 && (idx === -1 || pos < idx)) {
                  idx = pos;
                  sepLen = candidate.length;
                }
              }
              while (idx !== -1) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + sepLen);
                if (line) emit({ type: "log", line });
                idx = -1;
                for (const candidate of ["\r\n", "\r", "\n"]) {
                  const pos = buf.indexOf(candidate);
                  if (pos !== -1 && (idx === -1 || pos < idx)) {
                    idx = pos;
                    sepLen = candidate.length;
                  }
                }
              }
            }
            const rest = buf.trim();
            if (rest) emit({ type: "log", line: rest });
            return rest;
          };
          const [pumpErr] = await Promise.all([pump(errReader), pump(reader)]);
          void pumpErr;
          const rc = await proc.exited;
          if (rc !== 0) {
            emit({ type: "error", detail: `git clone exited with code ${rc}` });
            controller.close();
            return;
          }
          await saveProjectDir(workingDir, agentId, target);
          deps.onAgentReload?.(agentId);
          emit({ type: "done", path: target, name: basename(target) });
        } catch (exc) {
          emit({
            type: "error",
            detail: exc instanceof Error ? exc.message : String(exc),
          });
        }
        controller.close();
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

  return null;
}
