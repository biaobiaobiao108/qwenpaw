import { copyMemoryCredentials } from "./memory-settings.ts";
import { patchJson } from "./json-file.ts";
// List/backends, get/create/copy/update/delete agent, order, pin,
// toggle, model-settings and backend-settings patches. Memory
// status, tags and graph live in memory-routes.ts. Only the
// builtin "qwenpaw" backend exists; other stored backend values
// report backend_status "missing", and switching to one is rejected
// with 409 backend_unavailable.
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  copyWorkspaceMdFiles,
  ensureWorkspaceMdFile,
  SUPPORTED_AGENT_LANGUAGES,
} from "../agents/md-templates.ts";
import { SkillPoolService } from "../agents/skill-system/pool-service.ts";
import { getWorkspaceSkillsDir } from "../agents/skill-system/store.ts";
import {
  expandHome,
  loadAgentProfile,
  mutateRootConfig,
  type AgentProfileRef,
} from "../config/agent-config.ts";
import { configPath, loadRootConfig } from "../config/root-config.ts";
import { ENTERPRISE_PROVIDERS } from "../mail/mcp/providers.ts";
import type { ProviderStore, StoredProvider } from "../providers/store.ts";
import {
  jsonResponse as json,
  profilesOf,
  readJsonBody,
  writeJsonAtomic,
} from "./feature-routes.ts";
import { findModel } from "./providers-routes.ts";

export interface AgentsRouteDeps {
  workingDir?: string;
  providerStore?: ProviderStore;
  onAgentReload?: (agentId: string) => void;
}

type JsonObj = Record<string, unknown>;

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function agentVersion(doc: JsonObj): string {
  return '"' + Bun.hash(JSON.stringify(doc)).toString(16) + '"';
}

function ifMatchFailed(req: Request, doc: JsonObj): boolean {
  const expected = req.headers.get("if-match");
  return Boolean(
    expected && expected !== "*" && expected !== agentVersion(doc),
  );
}

function withAgentVersion(doc: JsonObj): Response {
  const response = json(stripMailSecrets(doc));
  response.headers.set("ETag", agentVersion(doc));
  return response;
}

function isRecord(value: unknown): value is JsonObj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const AGENT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*[a-zA-Z0-9]$/;
const THINKING_LEVELS = new Set([
  "inherit",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "budget",
]);
const COPYABLE_MD_FILES = ["AGENTS.md", "HEARTBEAT.md"];
const MAIL_SECRET_FIELDS = ["auth_code", "password", "phone_number"];
const ALLOWED_MAIL_DOMAINS = new Set([
  "163.com",
  "126.com",
  "yeah.net",
  "qq.com",
  "foxmail.com",
  "sina.com",
  "sina.cn",
  "aliyun.com",
  "gmail.com",
  "exmail.qq.com",
  "qiye.aliyun.com",
  "qiye.163.com",
]);
const AUTH_CODE_16_CHAR_DOMAINS = new Set([
  "163.com",
  "126.com",
  "yeah.net",
  "qq.com",
  "foxmail.com",
  "sina.com",
  "sina.cn",
  "gmail.com",
]);
const MICROSOFT_MAIL_DOMAINS = new Set([
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "office365.com",
]);
const MAIL_DOMAIN_RE =
  /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))+$/;

function normalizeLanguage(language: string): string {
  return SUPPORTED_AGENT_LANGUAGES.has(language) ? language : "en";
}

function generateUniqueId(existing: Set<string>): string | null {
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = crypto.randomUUID().replaceAll("-", "").slice(0, 6);
    if (!existing.has(candidate)) return candidate;
  }
  return null;
}

function validateAgentId(
  agentId: string,
  existing: Set<string>,
): string | null {
  if (agentId.length < 2)
    return `Agent ID must be at least 2 characters, got ${agentId.length}.`;
  if (agentId.length > 64)
    return `Agent ID must be at most 64 characters, got ${agentId.length}.`;
  if (!AGENT_ID_PATTERN.test(agentId))
    return (
      `Agent ID '${agentId}' contains invalid characters. ` +
      "Only letters, digits, hyphens, and underscores " +
      "are allowed. Cannot start or end with '-' or '_'."
    );
  if (agentId === "default")
    return "Agent ID 'default' is reserved and cannot be used.";
  if (existing.has(agentId)) return `Agent ID '${agentId}' already exists.`;
  return null;
}

function resolveCustomWorkspaceDir(
  rawWorkspaceDir: string,
  workingDir: string,
): string | null {
  const raw = rawWorkspaceDir.trim();
  if (!raw) return null;
  if (raw.split(/[\\/]/).includes("..")) return null;
  const candidate = expandHome(raw);
  const absolute = candidate.startsWith("/")
    ? candidate
    : join(workingDir, candidate);
  // Resolve "." and duplicate separators without touching the fs.
  const parts: string[] = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function displayOrderOf(
  root: Awaited<ReturnType<typeof loadRootConfig>>,
): string[] {
  const profiles = profilesOf(root);
  const order = (root.agents.agent_order as string[] | undefined) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...order, ...Object.keys(profiles)]) {
    if (id in profiles && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function groupAgentOrder(
  root: Awaited<ReturnType<typeof loadRootConfig>>,
  orderedIds: string[],
): string[] {
  const profiles = profilesOf(root);
  const pinnedIds = orderedIds.filter(
    (id) => id !== "default" && profiles[id]?.pinned === true,
  );
  const pinnedSet = new Set(pinnedIds);
  const regularIds = orderedIds.filter(
    (id) => id !== "default" && !pinnedSet.has(id),
  );
  const defaultIds = orderedIds.includes("default") ? ["default"] : [];
  return [...defaultIds, ...pinnedIds, ...regularIds];
}

function backendUnavailable(backend: string): Response {
  return json(
    {
      detail: {
        code: "backend_unavailable",
        backend_id: backend,
        status: "missing",
      },
    },
    409,
  );
}

// Mail credential secrets never leave the server: GET responses omit
// them (Python AgentMailCredential serialization), and a PUT that
// resubmits the public identity with blank secrets inherits the
// stored secrets (_merge_unchanged_mail_secrets).
function stripMailSecrets(doc: JsonObj): JsonObj {
  const mail = doc["mail"];
  if (!isRecord(mail)) return doc;
  const credential = mail["credential"];
  if (!isRecord(credential)) return doc;
  const clean = { ...credential };
  for (const field of MAIL_SECRET_FIELDS) delete clean[field];
  return { ...doc, mail: { ...mail, credential: clean } };
}

function mailIdentity(mail: JsonObj): string {
  const credential = isRecord(mail["credential"]) ? mail["credential"] : {};
  const lower = (value: unknown): string =>
    typeof value === "string" ? value.trim().toLowerCase() : "";
  return [
    mail["is_new_account"] === true ? "1" : "0",
    lower(credential["name"]),
    lower(credential["domain"]),
    lower(credential["provider"]),
  ].join("|");
}

function mergeMailSecrets(
  incoming: JsonObj,
  existing: JsonObj | null,
): JsonObj {
  if (!existing) return incoming;
  if (mailIdentity(incoming) !== mailIdentity(existing)) return incoming;
  const credential = isRecord(incoming["credential"])
    ? { ...incoming["credential"] }
    : {};
  const existingCredential = isRecord(existing["credential"])
    ? existing["credential"]
    : {};
  for (const field of MAIL_SECRET_FIELDS) {
    if (!credential[field]) credential[field] = existingCredential[field] ?? "";
  }
  return { ...incoming, credential };
}

function validateMailBackend(
  backend: string | null | undefined,
  mail: JsonObj | null | undefined,
): Response | null {
  if (mail && (backend || "qwenpaw") !== "qwenpaw") {
    return detail(
      "Mail configuration is only supported for qwenpaw backend",
      400,
    );
  }
  return null;
}

function validateMailConfig(mail: JsonObj): Response | null {
  const credential = isRecord(mail["credential"]) ? mail["credential"] : {};
  const provider =
    typeof credential["provider"] === "string"
      ? credential["provider"].trim()
      : "";
  if (provider && !(provider in ENTERPRISE_PROVIDERS)) {
    return detail(
      `Unsupported mail provider '${provider}', allowed: '' (auto-detect) or ${JSON.stringify(Object.keys(ENTERPRISE_PROVIDERS).sort())}`,
      400,
    );
  }
  const domain =
    typeof credential["domain"] === "string"
      ? credential["domain"].trim().toLowerCase()
      : "";
  if (MICROSOFT_MAIL_DOMAINS.has(domain)) {
    return detail(
      `Mail domain '${domain}' is not supported: since September 2024 Microsoft only allows OAuth2 for IMAP/SMTP access (basic auth and app passwords are both disabled). This version does not support OAuth2 — please use another mailbox.`,
      400,
    );
  }
  if (provider) {
    if (ALLOWED_MAIL_DOMAINS.has(domain)) {
      return detail(
        `Mail domain '${domain}' is a well-known domain and must not be combined with an enterprise mail provider; leave provider empty (auto-detect)`,
        400,
      );
    }
    if (!domain || !MAIL_DOMAIN_RE.test(domain)) {
      return detail(
        `Invalid mail domain '${String(credential["domain"] ?? "")}' for enterprise mail provider '${provider}'`,
        400,
      );
    }
  } else if (!ALLOWED_MAIL_DOMAINS.has(domain)) {
    return detail(
      `Unsupported mail domain '${String(credential["domain"] ?? "")}', allowed: ${JSON.stringify([...ALLOWED_MAIL_DOMAINS].sort())}`,
      400,
    );
  }
  const name = typeof credential["name"] === "string" ? credential["name"] : "";
  if (name.includes("@")) {
    const addressDomain = name.slice(name.lastIndexOf("@") + 1).trim();
    if (addressDomain && domain && addressDomain.toLowerCase() !== domain) {
      return detail(
        `Account name domain '${addressDomain}' conflicts with credential.domain '${String(credential["domain"] ?? "")}'`,
        400,
      );
    }
  }
  const push = mail["push"];
  if (isRecord(push)) {
    const rules = Array.isArray(push["rules"]) ? push["rules"] : [];
    if (rules.length > 50) {
      return detail("push.rules supports at most 50 rules", 400);
    }
    for (let index = 0; index < rules.length; index++) {
      const rule = rules[index];
      if (
        isRecord(rule) &&
        rule["action"] === "move" &&
        (typeof rule["param"] !== "string" || !rule["param"].trim())
      ) {
        return detail(
          `push.rules[${index}]: param (target folder) is required when action is 'move'`,
          400,
        );
      }
    }
  }
  const authCode =
    typeof credential["auth_code"] === "string" ? credential["auth_code"] : "";
  if (mail["is_new_account"] === true) {
    if (!authCode) return null;
  } else if (AUTH_CODE_16_CHAR_DOMAINS.has(domain)) {
    if (authCode.length !== 16) {
      return detail(
        "auth_code must be exactly 16 characters (authorization code or app-specific password)",
        400,
      );
    }
  } else if (!authCode) {
    return detail(
      "auth_code (login password or client-specific password) is required",
      400,
    );
  }
  if (!name) {
    return detail("credential name (mailbox username) is required", 400);
  }
  return null;
}

async function readAgentDoc(
  workingDir: string,
  agentId: string,
): Promise<{ doc: JsonObj; workspaceDir: string } | null> {
  const root = await loadRootConfig(configPath(workingDir));
  const ref = profilesOf(root)[agentId] as AgentProfileRef | undefined;
  if (!ref || typeof ref.workspace_dir !== "string") return null;
  const workspaceDir = expandHome(ref.workspace_dir);
  const loaded = await loadAgentProfile(workingDir, agentId);
  const doc = (loaded?.profile ?? { id: agentId }) as unknown as JsonObj;
  return {
    doc: { ...doc, id: agentId, workspace_dir: workspaceDir },
    workspaceDir,
  };
}

async function saveAgentDoc(workspaceDir: string, doc: JsonObj): Promise<void> {
  await writeJsonAtomic(join(workspaceDir, "agent.json"), doc);
}

function initializeWorkspace(
  workingDir: string,
  workspaceDir: string,
  language: string,
  opts: {
    skillNames?: string[];
    applyMdTemplates?: boolean;
    createSkillsDir?: boolean;
    createJobsFile?: boolean;
  } = {},
): void {
  mkdirSync(join(workspaceDir, "sessions"), { recursive: true });
  mkdirSync(join(workspaceDir, "memory"), { recursive: true });
  if (opts.createSkillsDir ?? true) {
    mkdirSync(getWorkspaceSkillsDir(workspaceDir), { recursive: true });
  }
  if (opts.applyMdTemplates ?? true) {
    copyWorkspaceMdFiles(language, workspaceDir);
  }
  const skillNames = opts.skillNames ?? [];
  if (skillNames.length > 0) {
    const pool = new SkillPoolService({ workingDir });
    for (const skillName of skillNames) {
      try {
        const result = pool.downloadToWorkspace(skillName, workspaceDir, {
          overwrite: false,
        });
        if (result["success"] !== true) {
          console.warn(
            `Failed to install initial skill '${skillName}': ${String(result["reason"] ?? "unknown")}`,
          );
        }
      } catch (exc) {
        console.warn(
          `Failed to install initial skill '${skillName}': ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
  }
}

async function writeSeedFile(path: string, payload: unknown): Promise<void> {
  if (existsSync(path)) return;
  await writeJsonAtomic(path, payload);
}

async function seedWorkspaceFiles(
  workspaceDir: string,
  opts: { createJobsFile?: boolean } = {},
): Promise<void> {
  if (opts.createJobsFile ?? true) {
    await writeSeedFile(join(workspaceDir, "jobs.json"), {
      version: 1,
      jobs: [],
    });
  }
  await writeSeedFile(join(workspaceDir, "chats.json"), {
    version: 1,
    chats: [],
  });
}

function isInstallerOwnedEntry(name: string): boolean {
  if (!name.startsWith(".")) return false;
  return (
    name.includes(".retired-") || name.startsWith(".qwenpaw_skill_rollback_")
  );
}

function copySelectedWorkspaceFiles(
  sourceWorkspace: string,
  workspaceDir: string,
  body: JsonObj,
): void {
  if (!existsSync(sourceWorkspace)) return;
  if (body["copy_md_files"] === true) {
    for (const name of COPYABLE_MD_FILES) {
      const src = join(sourceWorkspace, name);
      if (existsSync(src)) cpSync(src, join(workspaceDir, name));
    }
  }
  if (body["copy_skills"] === true) {
    const srcSkills = getWorkspaceSkillsDir(sourceWorkspace);
    if (existsSync(srcSkills)) {
      const dstSkills = getWorkspaceSkillsDir(workspaceDir);
      mkdirSync(dstSkills, { recursive: true });
      cpSync(srcSkills, dstSkills, {
        recursive: true,
        dereference: true,
        filter: (src: string) => {
          const rel = src.slice(srcSkills.length).split("/").filter(Boolean);
          if (rel.length === 1 && isInstallerOwnedEntry(rel[0]!)) return false;
          return true;
        },
      });
    }
    const srcManifest = join(sourceWorkspace, "skill.json");
    if (existsSync(srcManifest)) {
      cpSync(srcManifest, join(workspaceDir, "skill.json"));
    }
  }
  if (body["copy_jobs"] === true) {
    const srcJobs = join(sourceWorkspace, "jobs.json");
    if (existsSync(srcJobs)) cpSync(srcJobs, join(workspaceDir, "jobs.json"));
  }
}

function validateSlotValue(
  store: ProviderStore | undefined,
  value: unknown,
  modelType: "chat" | "decision",
): Response | null {
  if (!isRecord(value)) return null;
  const providerId = value["provider_id"];
  const model = value["model"];
  if (typeof providerId !== "string" || typeof model !== "string") return null;
  if (!store) return null;
  const rec = store.getById(providerId) as StoredProvider | null;
  if (!rec) return detail(`Provider '${providerId}' not found.`, 404);
  const found = findModel(rec, model);
  if (!found) {
    return detail(
      `Model '${model}' not found for provider '${providerId}'`,
      400,
    );
  }
  const mt =
    typeof found["model_type"] === "string" ? found["model_type"] : "chat";
  if (mt !== modelType) {
    return detail(`Model '${model}' is not a ${modelType} model`, 400);
  }
  return null;
}

function validateThinking(body: JsonObj): Response | null {
  if ("thinking_level" in body && body["thinking_level"] !== undefined) {
    if (
      typeof body["thinking_level"] !== "string" ||
      !THINKING_LEVELS.has(body["thinking_level"])
    ) {
      return detail("Invalid thinking_level", 422);
    }
  }
  if (
    "thinking_budget" in body &&
    body["thinking_budget"] !== null &&
    body["thinking_budget"] !== undefined
  ) {
    const budget = body["thinking_budget"];
    if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1) {
      return detail("thinking_budget must be an integer >= 1", 422);
    }
  }
  return null;
}

const MODEL_SETTING_FIELDS = [
  "active_model",
  "decision_model",
  "fallback_models",
  "fallback_policy",
  "subagent_model",
  "thinking_level",
  "thinking_budget",
] as const;

export async function handleAgentsRoute(
  req: Request,
  deps: AgentsRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const workingDir = deps.workingDir;
  if (!workingDir) return null;
  if (!pathname.startsWith("/api/agents")) return null;
  const rest =
    pathname === "/api/agents" ? "" : pathname.slice("/api/agents".length);
  if (rest !== "" && !rest.startsWith("/")) return null;
  const segments = rest.split("/").filter(Boolean).map(decodeURIComponent);
  const method = req.method;

  // GET /api/agents/backends
  if (segments.length === 1 && segments[0] === "backends" && method === "GET") {
    return json({
      backends: [
        {
          id: "qwenpaw",
          label: "QwenPaw",
          plugin_id: null,
          status: "available",
          capabilities: {},
          config_fields: [],
        },
      ],
    });
  }
  // GET /api/agents/memory/backends
  if (
    segments.length === 2 &&
    segments[0] === "memory" &&
    segments[1] === "backends" &&
    method === "GET"
  ) {
    return json([
      { id: "remelight", label: "ReMe Light", available: true },
      { id: "none", label: "none (disabled)", available: true },
    ]);
  }
  // Memory subroutes (status/tags/graph/reindex) belong to memory-routes.
  if (segments[1] === "memory") return null;

  // GET /api/agents
  if (segments.length === 0 && method === "GET") {
    const root = await loadRootConfig(configPath(workingDir));
    const profiles = profilesOf(root) as Record<string, AgentProfileRef>;
    const agents = [];
    for (const agentId of displayOrderOf(root)) {
      const ref = profiles[agentId]!;
      const enabled = ref.enabled ?? true;
      const pinned = agentId === "default" || ref.pinned === true;
      const loaded = await loadAgentProfile(workingDir, agentId);
      const description = loaded?.profile.description ?? "";
      const templateId = String(loaded?.profile.template_id ?? "");
      const managedByApp = templateId.startsWith("pawapp:")
        ? templateId.slice("pawapp:".length)
        : null;
      const backendSettings = isRecord(loaded?.profile.backend_settings)
        ? loaded.profile.backend_settings
        : {};
      agents.push({
        id: agentId,
        name: loaded?.profile.name ?? agentId,
        description,
        workspace_dir: ref.workspace_dir,
        enabled,
        pinned,
        // Agents are in-process in this deployment; there is no
        // startup lifecycle to wait for. Reporting "pending" here
        // made the console poll /api/agents every 1.5s forever.
        startup_status: enabled ? "running" : "disabled",
        backend: loaded?.profile.backend ?? "qwenpaw",
        backend_capabilities: { workspace_ui: true },
        backend_status:
          (loaded?.profile.backend ?? "qwenpaw") === "qwenpaw"
            ? "available"
            : "missing",
        backend_plugin_id: null,
        backend_model: backendSettings["model"] ?? null,
        backend_reasoning_effort: backendSettings["reasoning_effort"] ?? null,
        active_model: loaded?.profile.active_model ?? null,
        managed_by_app: managedByApp,
        available_in_chat: managedByApp === null,
      });
    }
    return json({ agents });
  }

  // PUT /api/agents/order
  if (segments.length === 1 && segments[0] === "order" && method === "PUT") {
    const body = await readJsonBody(req);
    const agentIds = body["agent_ids"];
    if (
      !Array.isArray(agentIds) ||
      agentIds.some((id) => typeof id !== "string")
    ) {
      return detail("agent_ids must be a list of strings", 422);
    }
    const root = await loadRootConfig(configPath(workingDir));
    const configuredIds = Object.keys(profilesOf(root));
    if (
      new Set(agentIds).size !== agentIds.length ||
      new Set(agentIds).size !== configuredIds.length ||
      agentIds.some((id) => !configuredIds.includes(id as string))
    ) {
      return detail("Each configured agent ID must appear exactly once.", 400);
    }
    const grouped = groupAgentOrder(root, agentIds as string[]);
    if (grouped.some((id, i) => id !== agentIds[i])) {
      return detail(
        "Agent order must keep default first and pinned agents before unpinned agents.",
        400,
      );
    }
    const updated = await mutateRootConfig(workingDir, (cfg) => {
      cfg.agents.agent_order = [...(agentIds as string[])];
    });
    return json({
      success: true,
      agent_ids: updated.agents.agent_order as string[],
    });
  }

  // POST /api/agents
  if (segments.length === 0 && method === "POST") {
    const body = await readJsonBody(req);
    const name = typeof body["name"] === "string" ? body["name"].trim() : "";
    if (!name) return detail("name is required", 422);
    const backend =
      typeof body["backend"] === "string" && body["backend"]
        ? body["backend"]
        : "qwenpaw";
    const mail = isRecord(body["mail"]) ? body["mail"] : null;
    const mailCheck = validateMailBackend(backend, mail);
    if (mailCheck) return mailCheck;
    if (backend !== "qwenpaw") return backendUnavailable(backend);
    if (mail) {
      const mailInvalid = validateMailConfig(mail);
      if (mailInvalid) return mailInvalid;
    }
    const root = await loadRootConfig(configPath(workingDir));
    const existingIds = new Set(Object.keys(profilesOf(root)));
    let newId: string;
    const requestedId = typeof body["id"] === "string" ? body["id"].trim() : "";
    if (requestedId) {
      const invalid = validateAgentId(requestedId, existingIds);
      if (invalid) return detail(invalid, 400);
      newId = requestedId;
    } else {
      const generated = generateUniqueId(existingIds);
      if (!generated)
        return detail(
          "Failed to generate unique agent ID after 10 attempts",
          500,
        );
      newId = generated;
    }
    let workspaceDir: string;
    if (
      typeof body["workspace_dir"] === "string" &&
      body["workspace_dir"].trim()
    ) {
      const resolved = resolveCustomWorkspaceDir(
        body["workspace_dir"],
        workingDir,
      );
      if (!resolved) {
        return detail(
          "workspace_dir must not be empty and must not contain '..' path segments",
          400,
        );
      }
      workspaceDir = resolved;
    } else {
      workspaceDir = join(workingDir, "workspaces", newId);
    }
    const language = normalizeLanguage(
      typeof body["language"] === "string" && body["language"]
        ? body["language"]
        : typeof root.agents.language === "string"
          ? root.agents.language
          : "en",
    );
    const thinkingInvalid = validateThinking(body);
    if (thinkingInvalid) return thinkingInvalid;
    const skillNames = Array.isArray(body["skill_names"])
      ? (body["skill_names"] as unknown[]).filter(
          (s): s is string => typeof s === "string",
        )
      : [];
    initializeWorkspace(workingDir, workspaceDir, language, { skillNames });
    await seedWorkspaceFiles(workspaceDir);
    if (mail) {
      ensureWorkspaceMdFile(workspaceDir, language, "CONTACTS.md");
      ensureWorkspaceMdFile(workspaceDir, language, "MAIL_TRIAGE.md");
    }
    const doc: JsonObj = {
      id: newId,
      name,
      description:
        typeof body["description"] === "string" ? body["description"] : "",
      workspace_dir: workspaceDir,
      backend,
      backend_settings: isRecord(body["backend_settings"])
        ? body["backend_settings"]
        : {},
      language,
      channels: {},
      mcp: {},
      heartbeat: {},
      tools: {},
      active_model: isRecord(body["active_model"])
        ? body["active_model"]
        : null,
      decision_model: null,
      fallback_models: Array.isArray(body["fallback_models"])
        ? body["fallback_models"]
        : [],
      fallback_policy: isRecord(body["fallback_policy"])
        ? body["fallback_policy"]
        : { enabled: true, target_scope: "configured" },
      subagent_model: isRecord(body["subagent_model"])
        ? body["subagent_model"]
        : null,
      thinking_level:
        typeof body["thinking_level"] === "string"
          ? body["thinking_level"]
          : "inherit",
      thinking_budget:
        typeof body["thinking_budget"] === "number"
          ? body["thinking_budget"]
          : null,
      mail,
    };
    // Budget mode requires thinking_budget (CreateAgentRequest validator).
    if (
      (doc["thinking_level"] === "budget") !==
      (doc["thinking_budget"] !== null)
    ) {
      return detail("Budget mode requires thinking_budget", 422);
    }
    await saveAgentDoc(workspaceDir, doc);
    await mutateRootConfig(workingDir, (cfg) => {
      const profiles = profilesOf(cfg);
      profiles[newId] = {
        id: newId,
        workspace_dir: workspaceDir,
        enabled: true,
      };
      cfg.agents.agent_order = displayOrderOf(cfg);
    });
    if (mail) deps.onAgentReload?.(newId);
    return json({ id: newId, workspace_dir: workspaceDir, enabled: true }, 201);
  }

  if (segments.length === 0) return null;
  const agentId = segments[0]!;

  // PATCH /api/agents/{id}/pin
  if (segments.length === 2 && segments[1] === "pin" && method === "PATCH") {
    const body = await readJsonBody(req);
    if (typeof body["pinned"] !== "boolean") {
      return detail("pinned is required", 422);
    }
    const pinned = body["pinned"];
    const root = await loadRootConfig(configPath(workingDir));
    if (!(agentId in profilesOf(root))) {
      return detail(`Agent '${agentId}' not found`, 404);
    }
    if (agentId === "default" && !pinned) {
      return detail("Cannot unpin the default agent", 400);
    }
    if (agentId !== "default") {
      await mutateRootConfig(workingDir, (cfg) => {
        const profiles = profilesOf(cfg);
        if (profiles[agentId]) profiles[agentId]["pinned"] = pinned;
        cfg.agents.agent_order = groupAgentOrder(cfg, displayOrderOf(cfg));
      });
    }
    return json({
      success: true,
      agent_id: agentId,
      pinned: agentId === "default" ? true : pinned,
    });
  }

  // PATCH /api/agents/{id}/toggle
  if (segments.length === 2 && segments[1] === "toggle" && method === "PATCH") {
    const body = await readJsonBody(req);
    if (typeof body["enabled"] !== "boolean") {
      return detail("enabled is required", 422);
    }
    const root = await loadRootConfig(configPath(workingDir));
    if (!(agentId in profilesOf(root))) {
      return detail(`Agent '${agentId}' not found`, 404);
    }
    const enabled = body["enabled"];
    if (agentId === "default" && enabled === false) {
      return detail("Cannot disable the default agent", 400);
    }
    await mutateRootConfig(workingDir, (cfg) => {
      const profiles = profilesOf(cfg);
      if (profiles[agentId]) profiles[agentId]["enabled"] = enabled;
    });
    deps.onAgentReload?.(agentId);
    return json({ success: true, agent_id: agentId, enabled });
  }

  // POST /api/agents/{id}/copy
  if (segments.length === 2 && segments[1] === "copy" && method === "POST") {
    const body = await readJsonBody(req);
    const root = await loadRootConfig(configPath(workingDir));
    const profiles = profilesOf(root);
    if (!(agentId in profiles)) {
      return detail(`Agent '${agentId}' not found`, 404);
    }
    const source = await readAgentDoc(workingDir, agentId);
    if (!source) return detail(`Agent '${agentId}' not found`, 404);
    const existingIds = new Set(Object.keys(profiles));
    const newId = generateUniqueId(existingIds);
    if (!newId)
      return detail(
        "Failed to generate unique agent ID after 10 attempts",
        500,
      );
    const newName =
      (typeof body["name"] === "string" ? body["name"].trim() : "") ||
      `${typeof source.doc["name"] === "string" ? source.doc["name"] : agentId} Copy`;
    const workspaceDir = join(workingDir, "workspaces", newId);
    const language = normalizeLanguage(
      typeof source.doc["language"] === "string"
        ? source.doc["language"]
        : typeof root.agents.language === "string"
          ? root.agents.language
          : "en",
    );
    const copy = structuredClone(source.doc);
    try {
      copyMemoryCredentials(workingDir, agentId, newId, copy);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return detail(
          "Missing memory credentials. Re-enter them before copying this agent.",
          422,
        );
      throw error;
    }
    const copyBody: JsonObj = {
      copy_md_files: body["copy_md_files"] !== false,
      copy_skills: body["copy_skills"] === true,
      copy_jobs: body["copy_jobs"] === true,
    };
    initializeWorkspace(workingDir, workspaceDir, language, {
      skillNames: [],
      applyMdTemplates: copyBody["copy_md_files"] === true,
      createSkillsDir: copyBody["copy_skills"] === true,
      createJobsFile: copyBody["copy_jobs"] === true,
    });
    copySelectedWorkspaceFiles(source.workspaceDir, workspaceDir, copyBody);
    await seedWorkspaceFiles(workspaceDir, {
      createJobsFile: copyBody["copy_jobs"] === true,
    });
    const doc: JsonObj = {
      ...copy,
      id: newId,
      name: newName,
      workspace_dir: workspaceDir,
      channels: {},
    };
    if ((doc["backend"] ?? "qwenpaw") !== "qwenpaw") doc["mail"] = null;
    await saveAgentDoc(workspaceDir, doc);
    await mutateRootConfig(workingDir, (cfg) => {
      const profs = profilesOf(cfg);
      profs[newId] = { id: newId, workspace_dir: workspaceDir, enabled: true };
      cfg.agents.agent_order = displayOrderOf(cfg);
    });
    if (isRecord(doc["mail"])) deps.onAgentReload?.(newId);
    return json({ id: newId, workspace_dir: workspaceDir, enabled: true }, 201);
  }

  // PATCH /api/agents/{id}/backend-settings
  if (
    segments.length === 2 &&
    segments[1] === "backend-settings" &&
    method === "PATCH"
  ) {
    const loaded = await readAgentDoc(workingDir, agentId);
    if (!loaded) return detail(`Agent '${agentId}' not found`, 404);
    if ((loaded.doc["backend"] ?? "qwenpaw") === "qwenpaw") {
      return detail("QwenPaw models use the native model configuration", 409);
    }
    const settings: JsonObj = isRecord(loaded.doc["backend_settings"])
      ? { ...loaded.doc["backend_settings"] }
      : {};
    // Capabilities are empty for every non-qwenpaw backend in this
    // build (Python _backend_metadata), so no field is writable;
    // persisted settings survive untouched.
    loaded.doc["backend_settings"] = settings;
    await patchJson(
      join(loaded.workspaceDir, "agent.json"),
      loaded.doc,
      (current) => ({ ...current, backend_settings: settings }),
    );
    return json(stripMailSecrets(loaded.doc));
  }

  // PATCH /api/agents/{id}/model-settings
  if (
    segments.length === 2 &&
    segments[1] === "model-settings" &&
    method === "PATCH"
  ) {
    const body = await readJsonBody(req);
    for (const field of [
      "fallback_models",
      "fallback_policy",
      "thinking_level",
    ]) {
      if (field in body && body[field] === null) {
        return detail(`Fields cannot be null: ${field}`, 422);
      }
    }
    const thinkingInvalid = validateThinking(body);
    if (thinkingInvalid) return thinkingInvalid;
    const loaded = await readAgentDoc(workingDir, agentId);
    if (!loaded) return detail(`Agent '${agentId}' not found`, 404);
    if (ifMatchFailed(req, loaded.doc))
      return detail("Agent configuration changed. Reload before saving.", 412);
    const merged: JsonObj = { ...loaded.doc };
    for (const field of MODEL_SETTING_FIELDS) {
      if (field in body) merged[field] = body[field];
    }
    const policy = isRecord(merged["fallback_policy"])
      ? merged["fallback_policy"]
      : null;
    const fallbackEnabled = policy?.["enabled"] !== false;
    const slotChecks: Array<[unknown, "chat" | "decision"]> = [
      [merged["active_model"], "chat"],
      [merged["decision_model"], "decision"],
      [merged["subagent_model"], "chat"],
    ];
    if (fallbackEnabled && Array.isArray(merged["fallback_models"])) {
      for (const slot of merged["fallback_models"])
        slotChecks.push([slot, "chat"]);
    }
    for (const [value, modelType] of slotChecks) {
      const invalid = validateSlotValue(deps.providerStore, value, modelType);
      if (invalid) return invalid;
    }
    for (const field of MODEL_SETTING_FIELDS) {
      if (field in body) loaded.doc[field] = body[field];
    }
    await patchJson(
      join(loaded.workspaceDir, "agent.json"),
      loaded.doc,
      (current) => ({
        ...current,
        ...Object.fromEntries(
          MODEL_SETTING_FIELDS.filter((field) => field in body).map((field) => [
            field,
            loaded.doc[field],
          ]),
        ),
      }),
    );
    deps.onAgentReload?.(agentId);
    return withAgentVersion(loaded.doc);
  }

  // GET /api/agents/{id}
  if (segments.length === 1 && method === "GET") {
    const loaded = await readAgentDoc(workingDir, agentId);
    if (!loaded) return detail(`Agent '${agentId}' not found`, 404);
    return withAgentVersion(loaded.doc);
  }

  // PUT /api/agents/{id}
  if (segments.length === 1 && method === "PUT") {
    const body = await readJsonBody(req);
    const loaded = await readAgentDoc(workingDir, agentId);
    if (!loaded) return detail(`Agent '${agentId}' not found`, 404);
    if (ifMatchFailed(req, loaded.doc))
      return detail("Agent configuration changed. Reload before saving.", 412);
    const existing = loaded.doc;
    const backendChanged =
      "backend" in body &&
      typeof body["backend"] === "string" &&
      body["backend"] !== (existing["backend"] ?? "qwenpaw");
    if (backendChanged && body["backend"] !== "qwenpaw") {
      return backendUnavailable(body["backend"] as string);
    }
    const mailWasSet = "mail" in body;
    const existingMail = isRecord(existing["mail"]) ? existing["mail"] : null;
    let effectiveMail: JsonObj | null;
    if (mailWasSet) {
      effectiveMail = isRecord(body["mail"])
        ? mergeMailSecrets(body["mail"], existingMail)
        : null;
    } else {
      effectiveMail = existingMail;
    }
    const effectiveBackend =
      typeof body["backend"] === "string" && "backend" in body
        ? body["backend"]
        : ((existing["backend"] as string | undefined) ?? "qwenpaw");
    const mailCheck = validateMailBackend(effectiveBackend, effectiveMail);
    if (mailCheck) return mailCheck;
    if (effectiveMail) {
      const mailInvalid = validateMailConfig(effectiveMail);
      if (mailInvalid) return mailInvalid;
    }
    const running = isRecord(body["running"]) ? body["running"] : null;
    if (running) {
      const newMemory = isRecord(running["reme_light_memory_config"])
        ? running["reme_light_memory_config"]
        : {};
      const oldMemory = isRecord(existing["running"])
        ? ((existing["running"] as JsonObj)["reme_light_memory_config"] as
            JsonObj | undefined)
        : undefined;
      if (
        JSON.stringify(newMemory.reranker_config) !==
          JSON.stringify(oldMemory?.reranker_config) ||
        JSON.stringify(newMemory.pending_reindex_embedding_config) !==
          JSON.stringify(oldMemory?.pending_reindex_embedding_config)
      )
        return detail(
          "Use /workspace/running-config to change memory services",
          409,
        );
      const newEmbedding = newMemory["embedding_model_config"];
      const oldEmbedding = oldMemory?.["embedding_model_config"];
      if (JSON.stringify(newEmbedding) !== JSON.stringify(oldEmbedding)) {
        return detail(
          "Embedding configuration must be updated through /workspace/running-config so the live ReMe runtime can be changed transactionally",
          409,
        );
      }
    }
    const updated: JsonObj = { ...existing };
    for (const [key, value] of Object.entries(body)) {
      if (key === "id" || key === "workspace_dir") continue;
      updated[key] = value;
    }
    updated["id"] = agentId;
    updated["workspace_dir"] = loaded.workspaceDir;
    if (mailWasSet) updated["mail"] = effectiveMail;
    await patchJson(
      join(loaded.workspaceDir, "agent.json"),
      updated,
      (current) => ({
        ...current,
        ...Object.fromEntries(
          [...Object.keys(body), "id", "workspace_dir"].map((key) => [
            key,
            updated[key],
          ]),
        ),
      }),
    );
    if (isRecord(updated["mail"])) {
      const language = normalizeLanguage(
        typeof updated["language"] === "string" ? updated["language"] : "en",
      );
      ensureWorkspaceMdFile(loaded.workspaceDir, language, "CONTACTS.md");
      ensureWorkspaceMdFile(loaded.workspaceDir, language, "MAIL_TRIAGE.md");
    }
    deps.onAgentReload?.(agentId);
    return withAgentVersion(updated);
  }

  // DELETE /api/agents/{id}
  if (segments.length === 1 && method === "DELETE") {
    const root = await loadRootConfig(configPath(workingDir));
    if (!(agentId in profilesOf(root))) {
      return detail(`Agent '${agentId}' not found`, 404);
    }
    if (agentId === "default") {
      return detail("Cannot delete the default agent", 400);
    }
    await mutateRootConfig(workingDir, (cfg) => {
      const profiles = profilesOf(cfg);
      delete profiles[agentId];
      cfg.agents.agent_order = displayOrderOf(cfg);
    });
    deps.onAgentReload?.(agentId);
    return json({ success: true, agent_id: agentId });
  }

  return null;
}
