import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  expandHome,
  loadAgentProfile,
  type AgentProfile,
} from "../config/agent-config.ts";
import {
  configPath,
  loadRootConfig,
  type RootConfig,
} from "../config/root-config.ts";
import {
  loadSettings,
  saveSettings,
  settingsPath,
  uploadMaxSizeMb,
  VALID_LANGUAGES,
} from "../config/settings.ts";
import {
  ENV_VAR_SPECS,
  ENV_VAR_SPECS_BY_KEY,
  specEditable,
  validateEnvKey,
  validateEnvValue,
  validateUniqueEnvKeys,
} from "../envs/registry.ts";
import { resolveSecretDir, type EnvStore } from "../envs/store.ts";
import {
  fileGuardSettingsFromRoot,
  isSensitivePath,
} from "../security/file-guard.ts";
import type { SecretStore } from "../security/secret-store.ts";
import { TokenUsageStore } from "../token-usage/store.ts";
import {
  AVATAR_MAX_BYTES,
  AvatarError,
  AvatarNotFoundError,
  AvatarStore,
} from "../user-assets/avatars.ts";
import { TaskTracker } from "./task-tracker.ts";

export interface FeatureDeps {
  workingDir?: string;
  envStore?: EnvStore;
  secretStore?: SecretStore;
  avatarStore?: AvatarStore;
  tokenUsageStore?: TokenUsageStore;
  onAgentReload?: (agentId: string) => void;
  onOffloadPolicyChange?: (offload: boolean) => void;
  onBuiltinSkillLanguageChange?: (language: string) => void;
  taskTrackerFor?: (agentId: string) => TaskTracker;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const json = jsonResponse;

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

export async function rootConfig(workingDir: string): Promise<RootConfig> {
  return loadRootConfig(configPath(workingDir));
}

export function profilesOf(
  root: RootConfig,
): Record<string, { enabled?: boolean; [k: string]: unknown }> {
  return root.agents.profiles as Record<
    string,
    { enabled?: boolean; [k: string]: unknown }
  >;
}

// Mirrors get_agent_for_request priorities that the HTTP layer can
// honor without a loaded workspace: path agentId, then X-Agent-Id,
// then the active agent. Disabled agents are 403 here.
export async function resolveAgent(
  req: Request,
  workingDir: string,
  pathAgentId?: string,
): Promise<{ agentId: string; profile: AgentProfile } | Response> {
  const root = await rootConfig(workingDir);
  const target =
    pathAgentId ??
    req.headers.get("x-agent-id") ??
    (typeof root.agents.active_agent === "string" && root.agents.active_agent
      ? root.agents.active_agent
      : "default");
  const ref = profilesOf(root)[target];
  if (!ref) return detail(`Agent '${target}' not found`, 404);
  if (ref.enabled === false)
    return detail(`Agent '${target}' is disabled`, 403);
  const loaded = await loadAgentProfile(workingDir, target);
  if (!loaded) return detail(`Agent '${target}' not found`, 404);
  return { agentId: target, profile: loaded.profile };
}

export async function agentJsonPath(
  workingDir: string,
  agentId: string,
): Promise<string | null> {
  const root = await rootConfig(workingDir);
  const ref = profilesOf(root)[agentId];
  if (!ref || typeof ref.workspace_dir !== "string") return null;
  return join(expandHome(ref.workspace_dir), "agent.json");
}

export async function readJsonBody(
  req: Request,
): Promise<Record<string, unknown>> {
  try {
    const value = (await req.json()) as unknown;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Fall through to empty body.
  }
  return {};
}

export async function writeJsonAtomic(
  path: string,
  payload: unknown,
): Promise<void> {
  const { mkdir, rename, writeFile } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
  await rename(tmp, path);
}

export async function handleFeatureRoute(
  req: Request,
  deps: FeatureDeps,
  pathname: string,
): Promise<Response | null> {
  const workingDir = deps.workingDir;
  if (!workingDir) return null;
  const method = req.method;
  const url = new URL(req.url);

  // ---- settings router (/api/settings/*) ----
  if (pathname === "/api/settings/language" && method === "GET") {
    const settings = await loadSettings(settingsPath(workingDir));
    const language =
      typeof settings.language === "string" ? settings.language : "en";
    return json({ language });
  }
  if (pathname === "/api/settings/language" && method === "PUT") {
    const body = await readJsonBody(req);
    const language =
      typeof body.language === "string" ? body.language.trim() : "";
    if (!VALID_LANGUAGES.has(language)) {
      return detail(
        `Invalid language, must be one of ${JSON.stringify([...VALID_LANGUAGES].sort())}`,
        400,
      );
    }
    const path = settingsPath(workingDir);
    const data = await loadSettings(path);
    data.language = language;
    await saveSettings(path, data);
    if (!data.builtin_skill_language) {
      deps.onBuiltinSkillLanguageChange?.(
        language.startsWith("zh") ? "zh" : "en",
      );
    }
    return json({ language });
  }
  if (pathname === "/api/settings/upload-limit" && method === "GET") {
    return json({ upload_max_size_mb: uploadMaxSizeMb() });
  }
  if (pathname === "/api/settings/offload-policy" && method === "GET") {
    const settings = await loadSettings(settingsPath(workingDir));
    const value = settings.offload_policy;
    return json({
      default_action: typeof value === "string" ? value : "keep_foreground",
    });
  }
  if (pathname === "/api/settings/offload-policy" && method === "PUT") {
    const body = await readJsonBody(req);
    const action = body.default_action;
    if (action !== "keep_foreground" && action !== "offload") {
      return detail("Invalid default_action", 422);
    }
    const path = settingsPath(workingDir);
    const settings = await loadSettings(path);
    settings.offload_policy = action;
    await saveSettings(path, settings);
    deps.onOffloadPolicyChange?.(action === "offload");
    return json({ default_action: action });
  }

  // ---- envs router (/api/envs/*) ----
  const envStore = deps.envStore;
  if (envStore && pathname === "/api/envs" && method === "GET") {
    return json(sortedEnvItems(await envStore.load()));
  }
  if (envStore && pathname === "/api/envs/catalog" && method === "GET") {
    const configured = await envStore.load();
    const result = ENV_VAR_SPECS.map((specFound) => {
      let value: string;
      let source: "user" | "system" | "default";
      if (specFound.key in configured) {
        value = configured[specFound.key]!;
        source = "user";
      } else if (process.env[specFound.key] !== undefined) {
        value = process.env[specFound.key]!;
        source = "system";
      } else {
        value = specFound.default;
        source = "default";
      }
      return {
        key: specFound.key,
        default: specFound.default,
        effective_value: value,
        source,
        description_key: `environments.variableDescriptions.${specFound.key}`,
        editable: specEditable(specFound),
        value_type: specFound.valueType,
        readonly_reason_code: specFound.readonlyReasonCode,
        mutability: specFound.mutability,
        configured: specFound.key in configured,
      };
    });
    return json(result);
  }
  if (
    envStore &&
    pathname === "/api/envs" &&
    (method === "PATCH" || method === "PUT")
  ) {
    const body = (await req.json().catch(() => null)) as unknown;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return detail("Request body must be a JSON object", 422);
    }
    const cleanedOrError = validateEnvUpdates(body as Record<string, unknown>);
    if (cleanedOrError instanceof Response) return cleanedOrError;
    try {
      if (method === "PATCH") {
        return json(sortedEnvItems(await envStore.update(cleanedOrError)));
      }
      await envStore.save(cleanedOrError);
      return json(sortedEnvItems(cleanedOrError));
    } catch (exc) {
      return detail(errorMessage(exc), 400);
    }
  }
  const envReset = pathname.match(/^\/api\/envs\/([^/]+)\/reset$/);
  if (envStore && envReset && method === "POST") {
    const key = decodeURIComponent(envReset[1]!);
    if (!ENV_VAR_SPECS_BY_KEY.has(key)) {
      return detail(`Variable cannot be reset: ${key}`, 400);
    }
    const envs = await envStore.load();
    if (!(key in envs)) return json(sortedEnvItems(envs));
    return json(sortedEnvItems(await envStore.delete(key)));
  }
  const envDelete = pathname.match(/^\/api\/envs\/([^/]+)$/);
  if (envStore && envDelete && method === "DELETE") {
    const key = decodeURIComponent(envDelete[1]!);
    if (ENV_VAR_SPECS_BY_KEY.has(key)) {
      return detail(`Known variable must be reset: ${key}`, 400);
    }
    const envs = await envStore.load();
    if (!(key in envs)) return detail(`Env var '${key}' not found`, 404);
    return json(sortedEnvItems(await envStore.delete(key)));
  }

  // ---- token usage router (/api/token-usage/*) ----
  const tokenStore = deps.tokenUsageStore;
  if (tokenStore && pathname === "/api/token-usage" && method === "GET") {
    return json(
      tokenStore.getSummary({
        start_date: url.searchParams.get("start_date"),
        end_date: url.searchParams.get("end_date"),
        model: url.searchParams.get("model"),
        provider: url.searchParams.get("provider"),
      }),
    );
  }
  if (
    tokenStore &&
    pathname === "/api/token-usage/details" &&
    method === "GET"
  ) {
    return json(
      tokenStore.getDetails({
        start_date: url.searchParams.get("start_date"),
        end_date: url.searchParams.get("end_date"),
        model: url.searchParams.get("model"),
        provider: url.searchParams.get("provider"),
      }),
    );
  }

  // ---- coding mode (/api/coding-mode, not agent-scoped) ----
  if (pathname === "/api/coding-mode" && method === "GET") {
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const cm = (resolved.profile.coding_mode ?? {}) as Record<string, unknown>;
    return json({
      enabled: Boolean(cm.enabled),
      agent_id: resolved.profile.id,
    });
  }
  if (pathname === "/api/coding-mode" && method === "POST") {
    const body = await readJsonBody(req);
    if (typeof body.enabled !== "boolean") {
      return detail("enabled must be a boolean", 422);
    }
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const path = await agentJsonPath(workingDir, resolved.agentId);
    if (!path) return detail(`Agent '${resolved.agentId}' not found`, 404);
    let doc: Record<string, unknown>;
    const file = Bun.file(path);
    if (await file.exists()) {
      doc = (await file
        .json()
        .catch(() => ({ ...resolved.profile }))) as Record<string, unknown>;
    } else {
      doc = { ...resolved.profile };
    }
    const cm = (doc.coding_mode ?? {}) as Record<string, unknown>;
    doc.coding_mode = { ...cm, enabled: body.enabled };
    doc.id = resolved.profile.id;
    await writeJsonAtomic(path, doc);
    deps.onAgentReload?.(resolved.agentId);
    return json({ enabled: body.enabled, agent_id: resolved.profile.id });
  }

  // ---- agent status (agent-scoped) ----
  const statusMatch = pathname.match(/^\/api\/agents\/([^/]+)\/agent-status$/);
  if (statusMatch && method === "GET") {
    const agentId = decodeURIComponent(statusMatch[1]!);
    const root = await rootConfig(workingDir);
    const ref = profilesOf(root)[agentId];
    if (!ref) return detail(`Agent '${agentId}' not found`, 404);
    if (ref.enabled === false) {
      return json({
        status: "disabled",
        running_task_count: 0,
        last_run_at: null,
        last_finish_at: null,
      });
    }
    const tracker = deps.taskTrackerFor
      ? deps.taskTrackerFor(agentId)
      : new TaskTracker();
    return json(tracker.getGlobalStatus());
  }

  // ---- files preview (/api/files/preview/{path...}) ----
  const previewMatch = pathname.match(/^\/api\/files\/preview\/(.+)$/);
  if (previewMatch && (method === "GET" || method === "HEAD")) {
    return previewFile(
      deps,
      workingDir,
      decodeURIComponent(previewMatch[1]!),
      method,
    );
  }

  // ---- avatars (/api/profile/avatars*) ----
  const avatarStore = deps.avatarStore;
  if (avatarStore && pathname === "/api/profile/avatars" && method === "GET") {
    return json(avatarStore.profile("console"));
  }
  if (avatarStore && pathname === "/api/profile/avatars" && method === "POST") {
    const data = new Uint8Array(await req.arrayBuffer());
    if (data.length > AVATAR_MAX_BYTES) {
      return detail(`Avatar exceeds ${AVATAR_MAX_BYTES} bytes`, 413);
    }
    try {
      return json(avatarStore.upload("console", data));
    } catch (exc) {
      if (exc instanceof AvatarError) return detail(exc.message, 422);
      return detail(errorMessage(exc), 422);
    }
  }
  if (
    avatarStore &&
    pathname === "/api/profile/avatars/selection" &&
    method === "PUT"
  ) {
    const body = await readJsonBody(req);
    const imageId =
      typeof body.image_id === "string" ? body.image_id.slice(0, 64) : null;
    try {
      return json(avatarStore.select("console", imageId));
    } catch (exc) {
      if (exc instanceof AvatarNotFoundError)
        return detail("Avatar not found", 404);
      throw exc;
    }
  }
  const avatarImage = pathname.match(/^\/api\/profile\/avatars\/([^/]+)$/);
  if (avatarStore && avatarImage && method === "GET") {
    const identifier = decodeURIComponent(avatarImage[1]!);
    try {
      const { data, mime } = avatarStore.image("console", identifier);
      return new Response(new Uint8Array(data), {
        headers: {
          "content-type": mime,
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    } catch (exc) {
      if (exc instanceof AvatarNotFoundError)
        return detail("Avatar not found", 404);
      throw exc;
    }
  }

  return null;
}

function errorMessage(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}

function sortedEnvItems(envs: Record<string, string>) {
  return Object.keys(envs)
    .sort()
    .map((key) => ({ key, value: envs[key]! }));
}

function validateEnvUpdates(
  body: Record<string, unknown>,
): Record<string, string> | Response {
  const cleaned: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(body)) {
    const key = rawKey.trim();
    try {
      validateEnvKey(key);
      validateEnvValue(key, value);
    } catch (exc) {
      return detail(errorMessage(exc), 400);
    }
    if (key in cleaned) {
      return detail(`Environment variable names conflict: ${key}`, 400);
    }
    cleaned[key] = value as string;
  }
  try {
    validateUniqueEnvKeys(Object.keys(cleaned));
  } catch (exc) {
    return detail(errorMessage(exc), 400);
  }
  return cleaned;
}

async function previewFile(
  deps: FeatureDeps,
  workingDir: string,
  rawPath: string,
  method: string,
): Promise<Response> {
  let normalized = rawPath;
  if (
    normalized.length >= 4 &&
    normalized[0] === "/" &&
    normalized[2] === ":" &&
    /[A-Za-z]/.test(normalized[1]!)
  ) {
    normalized = normalized.slice(1);
  }
  const expanded = normalized.replace(/^~(?=$|\/)/, process.env.HOME ?? "");
  const asAbsolute = expanded.startsWith("/") ? expanded : `/${expanded}`;
  const absPath = resolve(asAbsolute);
  const root = await rootConfig(workingDir);
  const secretDir = deps.secretStore
    ? resolveSecretDir(workingDir)
    : resolveSecretDir(workingDir);
  const guard = fileGuardSettingsFromRoot(
    root as unknown as Record<string, unknown>,
    secretDir,
  );
  if (isSensitivePath(absPath, guard.sensitiveFiles)) {
    return detail("SENSITIVE_FILE_BLOCKED", 403);
  }
  if (!guard.allowPreviewOutsideWorkspace) {
    const allowedRoot = resolve(workingDir);
    if (absPath !== allowedRoot && !absPath.startsWith(allowedRoot + sep)) {
      return detail("OUTSIDE_WORKSPACE", 403);
    }
  }
  let isFile: boolean;
  try {
    isFile = existsSync(absPath) && statSync(absPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) return detail("Not found", 404);
  const file = Bun.file(absPath);
  const headers: Record<string, string> = {
    "cache-control": "no-cache, no-store, must-revalidate",
    pragma: "no-cache",
    expires: "0",
  };
  if (method === "HEAD") return new Response(null, { headers });
  return new Response(file, { headers });
}
