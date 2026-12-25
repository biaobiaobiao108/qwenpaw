import { patchJson } from "./json-file.ts";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { mutateRootConfig } from "../config/agent-config.ts";
import type { RootConfig } from "../config/root-config.ts";
import { resolveSecretDir, type EnvStore } from "../envs/store.ts";
import {
  agentJsonPath,
  profilesOf,
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
  rootConfig,
} from "./feature-routes.ts";
import { isSandboxEnabled, probeSandboxSupport } from "../sandbox/config.ts";
import { getGuardEngine } from "../security/tool-guard/engine.ts";
import { loadRulesFromDirectory } from "../security/tool-guard/guardians/rule-guardian.ts";
import {
  clearBlockedHistory,
  getBlockedHistory,
  normalizeSkillScannerConfig,
  removeBlockedEntry,
} from "../security/skill-scanner/index.ts";
import { isCronExpression } from "../crons/schedule.ts";

export interface ConfigRouteDeps {
  workingDir?: string;
  envStore?: EnvStore;
  onAgentReload?: (agentId: string) => void;
  onHeartbeatRun?: (agentId: string) => void;
  onFileGuardReload?: () => void;
}

// Deprecated/non-standard names map to canonical modern
// identifiers before Intl validation.
const NON_STANDARD_ALIASES: Record<string, string> = {
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "Asia/Beijing": "Asia/Shanghai",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Thimbu": "Asia/Thimphu",
  "Asia/Ujung_Pandang": "Asia/Makassar",
  "Asia/Ulan_Bator": "Asia/Ulaanbaatar",
  "Pacific/Samoa": "Pacific/Pago_Pago",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Europe/Kiev": "Europe/Kyiv",
  PRC: "Asia/Shanghai",
};

let supportedTimeZones: Set<string> | null = null;

function isSupportedTimeZone(name: string): boolean {
  supportedTimeZones ??= new Set(Intl.supportedValuesOf("timeZone"));
  if (supportedTimeZones.has(name)) return true;
  // Intl accepts some link names (e.g. US/Eastern) that are absent from
  // supportedValuesOf; the DateTimeFormat probe matches ZoneInfo there.
  try {
    Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimezone(name: string): string | null {
  if (!name) return null;
  const alias = NON_STANDARD_ALIASES[name];
  if (alias && isSupportedTimeZone(alias)) return alias;
  return isSupportedTimeZone(name) ? name : null;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function securityOf(root: RootConfig): Record<string, unknown> {
  if (typeof root.security !== "object" || root.security === null) {
    root.security = {};
  }
  return root.security as Record<string, unknown>;
}

function recordField(
  container: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const value = container[key];
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  const created: Record<string, unknown> = {};
  container[key] = created;
  return created;
}

const SKILL_SCANNER_MODES = new Set(["block", "warn", "off"]);

function skillScannerView(value: unknown) {
  const normalized = normalizeSkillScannerConfig(value);
  return {
    mode:
      normalized.mode && SKILL_SCANNER_MODES.has(normalized.mode)
        ? normalized.mode
        : "block",
    timeout:
      normalized.timeout !== undefined &&
      normalized.timeout >= 5 &&
      normalized.timeout <= 300
        ? normalized.timeout
        : 30,
    whitelist: (normalized.whitelist ?? []).map((entry) => ({
      skill_name: entry.skill_name,
      content_hash: entry.content_hash ?? "",
      added_at: entry.added_at ?? "",
    })),
  };
}

function validatedSkillScannerConfig(value: unknown): {
  mode: "block" | "warn" | "off";
  timeout: number;
  whitelist: Array<{
    skill_name: string;
    content_hash: string;
    added_at: string;
  }>;
} | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const body = value as Record<string, unknown>;
  const mode = body["mode"];
  const timeout = body["timeout"];
  const whitelist = body["whitelist"];
  if (
    typeof mode !== "string" ||
    !SKILL_SCANNER_MODES.has(mode) ||
    typeof timeout !== "number" ||
    !Number.isFinite(timeout) ||
    timeout < 5 ||
    timeout > 300 ||
    !Array.isArray(whitelist)
  ) {
    return null;
  }
  const entries: Array<{
    skill_name: string;
    content_hash: string;
    added_at: string;
  }> = [];
  for (const rawEntry of whitelist) {
    if (
      typeof rawEntry !== "object" ||
      rawEntry === null ||
      Array.isArray(rawEntry)
    ) {
      return null;
    }
    const entry = rawEntry as Record<string, unknown>;
    const skillName = entry["skill_name"];
    const contentHash = entry["content_hash"];
    const addedAt = entry["added_at"];
    if (
      typeof skillName !== "string" ||
      !skillName.trim() ||
      (contentHash !== undefined && typeof contentHash !== "string") ||
      (addedAt !== undefined && typeof addedAt !== "string")
    ) {
      return null;
    }
    entries.push({
      skill_name: skillName.trim(),
      content_hash: (contentHash as string | undefined) ?? "",
      added_at: (addedAt as string | undefined) || new Date().toISOString(),
    });
  }
  return {
    mode: mode as "block" | "warn" | "off",
    timeout,
    whitelist: entries,
  };
}

export function defaultLlmRouting() {
  return {
    enabled: false,
    mode: "local_first",
    local: { provider_id: "", model: "" },
    cloud: null,
  };
}

export function normalizeLlmRouting(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const slot = (value: unknown, fallback: Record<string, unknown>) => {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return fallback;
    const rec = value as Record<string, unknown>;
    return {
      provider_id: typeof rec.provider_id === "string" ? rec.provider_id : "",
      model: typeof rec.model === "string" ? rec.model : "",
    };
  };
  const mode = input.mode;
  return {
    enabled: Boolean(input.enabled ?? false),
    mode: mode === "cloud_first" ? "cloud_first" : "local_first",
    local: slot(input.local, { provider_id: "", model: "" }),
    cloud:
      input.cloud === null || input.cloud === undefined
        ? null
        : slot(input.cloud, { provider_id: "", model: "" }),
  };
}

async function loadAgentDoc(
  workingDir: string,
  agentId: string,
  fallback: Record<string, unknown>,
): Promise<{ path: string; doc: Record<string, unknown> } | Response> {
  const path = await agentJsonPath(workingDir, agentId);
  if (!path) return detail(`Agent '${agentId}' not found`, 404);
  const file = Bun.file(path);
  if (await file.exists()) {
    const doc = (await file.json().catch(() => ({ ...fallback }))) as Record<
      string,
      unknown
    >;
    return { path, doc };
  }
  return { path, doc: { ...fallback } };
}

export interface HeartbeatValues {
  enabled: boolean;
  every: string;
  target: string;
  timeoutSeconds: number;
  activeHours: { start: string; end: string } | null;
}

export const HEARTBEAT_DEFAULT_TIMEOUT_SECONDS = 300;
export const HEARTBEAT_MAX_TIMEOUT_SECONDS = 3600;

export function heartbeatDefaults(): HeartbeatValues {
  return {
    enabled: false,
    every: "6h",
    target: "main",
    timeoutSeconds: HEARTBEAT_DEFAULT_TIMEOUT_SECONDS,
    activeHours: null,
  };
}

export function readHeartbeat(doc: Record<string, unknown>): HeartbeatValues {
  const raw = doc.heartbeat;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return heartbeatDefaults();
  }
  const rec = raw as Record<string, unknown>;
  const timeoutRaw = rec.timeoutSeconds ?? rec.timeout_seconds;
  const activeRaw = rec.activeHours ?? rec.active_hours;
  let activeHours: HeartbeatValues["activeHours"] = null;
  if (
    typeof activeRaw === "object" &&
    activeRaw !== null &&
    !Array.isArray(activeRaw)
  ) {
    const ah = activeRaw as Record<string, unknown>;
    activeHours = {
      start: typeof ah.start === "string" ? ah.start : "08:00",
      end: typeof ah.end === "string" ? ah.end : "22:00",
    };
  }
  return {
    enabled: Boolean(rec.enabled ?? false),
    every: typeof rec.every === "string" ? rec.every : "6h",
    target: typeof rec.target === "string" ? rec.target : "main",
    timeoutSeconds:
      typeof timeoutRaw === "number"
        ? timeoutRaw
        : HEARTBEAT_DEFAULT_TIMEOUT_SECONDS,
    activeHours,
  };
}

function compatSecretDirPaths(workingDir: string): string[] {
  const secretDir = resolveSecretDir(workingDir);
  return [
    `${secretDir}${sep}`,
    `${join(homedir(), ".copaw.secret")}${sep}`,
    `${join(homedir(), ".qwenpaw.secret")}${sep}`,
  ];
}

function ensureFileGuardPaths(paths: string[], workingDir: string): string[] {
  return [
    ...new Set([...paths.filter(Boolean), ...compatSecretDirPaths(workingDir)]),
  ];
}

function toolGuardDefaults(): Record<string, unknown> {
  return {
    enabled: true,
    guarded_tools: null,
    denied_tools: [],
    custom_rules: [],
    disabled_rules: [],
    auto_denied_rules: [],
    shell_evasion_checks: {},
  };
}

function toolGuardView(
  security: Record<string, unknown>,
): Record<string, unknown> {
  const raw = security.tool_guard;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return toolGuardDefaults();
  }
  return { ...toolGuardDefaults(), ...(raw as Record<string, unknown>) };
}

async function sandboxStatus(
  enabled: boolean,
): Promise<{ enabled: boolean; effective: boolean; reason: string | null }> {
  if (!enabled) return { enabled, effective: false, reason: null };
  const capability = probeSandboxSupport();
  if (!capability.supported) {
    return { enabled, effective: false, reason: "unsupported" };
  }
  if (process.platform === "win32") {
    return { enabled, effective: true, reason: "unelevated" };
  }
  return { enabled, effective: true, reason: null };
}

const DENY_PATHS_UNSUPPORTED = {
  active: false,
  protected_paths: [] as string[],
  failed_paths: [] as string[],
  platform_supported: false,
  message: "Deny paths protection via ACLs is only available on Windows.",
};

export async function handleConfigRoute(
  req: Request,
  deps: ConfigRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const workingDir = deps.workingDir;
  if (!workingDir) return null;
  const method = req.method;

  if (pathname === "/api/config/user-timezone" && method === "GET") {
    const root = await rootConfig(workingDir);
    return json({ timezone: root.user_timezone });
  }
  if (pathname === "/api/config/user-timezone" && method === "PUT") {
    const body = await readJsonBody(req);
    const tz = typeof body.timezone === "string" ? body.timezone.trim() : "";
    if (!tz) return detail("timezone is required", 400);
    const resolved = normalizeTimezone(tz);
    if (resolved === null) return detail(`Invalid IANA timezone: '${tz}'`, 400);
    await mutateRootConfig(workingDir, (cfg) => {
      cfg.user_timezone = resolved;
    });
    for (const id of Object.keys(profilesOf(await rootConfig(workingDir))))
      deps.onAgentReload?.(id);
    return json({ timezone: resolved });
  }

  if (pathname === "/api/config/agents/llm-routing" && method === "GET") {
    const root = await rootConfig(workingDir);
    const agents = root.agents as unknown as Record<string, unknown>;
    const raw = agents.llm_routing;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return json(defaultLlmRouting());
    }
    return json(normalizeLlmRouting(raw as Record<string, unknown>));
  }
  if (pathname === "/api/config/agents/llm-routing" && method === "PUT") {
    const body = await readJsonBody(req);
    const mode = body.mode;
    if (
      mode !== undefined &&
      mode !== "local_first" &&
      mode !== "cloud_first"
    ) {
      return detail("Invalid llm routing mode", 422);
    }
    const normalized = normalizeLlmRouting(body);
    await mutateRootConfig(workingDir, (cfg) => {
      (cfg.agents as unknown as Record<string, unknown>).llm_routing =
        normalized;
    });
    return json(normalized);
  }

  if (
    pathname === "/api/config/security/allow-no-auth-hosts" &&
    method === "GET"
  ) {
    const root = await rootConfig(workingDir);
    const security = securityOf(root);
    const hosts = security.allow_no_auth_hosts;
    return json({
      hosts: Array.isArray(hosts)
        ? hosts.filter((v): v is string => typeof v === "string")
        : ["127.0.0.1", "::1"],
    });
  }
  if (
    pathname === "/api/config/security/allow-no-auth-hosts" &&
    method === "PUT"
  ) {
    const body = await readJsonBody(req);
    const hostsRaw = body.hosts;
    if (!Array.isArray(hostsRaw)) return detail("hosts must be an array", 422);
    const normalized: string[] = [];
    const seen = new Set<string>();
    const invalid: string[] = [];
    for (const entry of hostsRaw) {
      if (typeof entry !== "string") {
        invalid.push(String(entry));
        continue;
      }
      const host = entry.trim();
      if (!host) continue;
      if (!isIP(host)) {
        invalid.push(host);
        continue;
      }
      const canonical = canonicalIp(host);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        normalized.push(canonical);
      }
    }
    if (invalid.length) {
      return detail(
        `Invalid IP address(es): ${invalid.join(", ")}. Only literal IPv4/IPv6 addresses are allowed.`,
        400,
      );
    }
    await mutateRootConfig(workingDir, (cfg) => {
      securityOf(cfg).allow_no_auth_hosts = normalized;
    });
    return json({ hosts: normalized });
  }

  if (pathname === "/api/config/security/skill-scanner" && method === "GET") {
    const root = await rootConfig(workingDir);
    return json(skillScannerView(securityOf(root)["skill_scanner"]));
  }
  if (pathname === "/api/config/security/skill-scanner" && method === "PUT") {
    const next = validatedSkillScannerConfig(await readJsonBody(req));
    if (!next) {
      return detail(
        "mode must be block/warn/off, timeout must be 5-300, and whitelist entries must contain skill_name",
        422,
      );
    }
    await mutateRootConfig(workingDir, (cfg) => {
      securityOf(cfg)["skill_scanner"] = next;
    });
    return json(next);
  }
  if (
    pathname === "/api/config/security/skill-scanner/blocked-history" &&
    method === "GET"
  ) {
    return json(getBlockedHistory({ workingDir }));
  }
  if (
    pathname === "/api/config/security/skill-scanner/blocked-history" &&
    method === "DELETE"
  ) {
    clearBlockedHistory({ workingDir });
    return json({ cleared: true });
  }
  const blockedEntryMatch = pathname.match(
    /^\/api\/config\/security\/skill-scanner\/blocked-history\/(\d+)$/,
  );
  if (blockedEntryMatch && method === "DELETE") {
    const removed = removeBlockedEntry(Number(blockedEntryMatch[1]), {
      workingDir,
    });
    return json({ removed }, removed ? 200 : 404);
  }
  if (
    pathname === "/api/config/security/skill-scanner/whitelist" &&
    method === "POST"
  ) {
    const body = await readJsonBody(req);
    const skillName =
      typeof body.skill_name === "string" ? body.skill_name.trim() : "";
    if (!skillName || skillName.length > 256) {
      return detail("skill_name must be a non-empty string", 422);
    }
    if (
      body.content_hash !== undefined &&
      typeof body.content_hash !== "string"
    ) {
      return detail("content_hash must be a string", 422);
    }
    const contentHash = (body.content_hash as string | undefined) ?? "";
    const entry = {
      skill_name: skillName,
      content_hash: contentHash,
      added_at: new Date().toISOString(),
    };
    await mutateRootConfig(workingDir, (cfg) => {
      const current = skillScannerView(securityOf(cfg)["skill_scanner"]);
      securityOf(cfg)["skill_scanner"] = {
        ...current,
        whitelist: [
          ...current.whitelist.filter((item) => item.skill_name !== skillName),
          entry,
        ],
      };
    });
    return json({ whitelisted: true, skill_name: skillName });
  }
  const whitelistDeletePrefix = "/api/config/security/skill-scanner/whitelist/";
  if (pathname.startsWith(whitelistDeletePrefix) && method === "DELETE") {
    let skillName: string;
    try {
      skillName = decodeURIComponent(
        pathname.slice(whitelistDeletePrefix.length),
      );
    } catch {
      return detail("Invalid skill name encoding", 400);
    }
    if (!skillName) return detail("skill_name is required", 422);
    let removed = false;
    await mutateRootConfig(workingDir, (cfg) => {
      const current = skillScannerView(securityOf(cfg)["skill_scanner"]);
      const whitelist = current.whitelist.filter(
        (item) => item.skill_name !== skillName,
      );
      removed = whitelist.length !== current.whitelist.length;
      securityOf(cfg)["skill_scanner"] = { ...current, whitelist };
    });
    return json({ removed, skill_name: skillName }, removed ? 200 : 404);
  }

  if (pathname === "/api/config/security/file-guard" && method === "GET") {
    const root = await rootConfig(workingDir);
    const guard = recordField(securityOf(root), "file_guard");
    const sensitive = Array.isArray(guard.sensitive_files)
      ? guard.sensitive_files.filter((v): v is string => typeof v === "string")
      : [];
    return json({
      enabled: typeof guard.enabled === "boolean" ? guard.enabled : true,
      paths: ensureFileGuardPaths(sensitive, workingDir),
      allow_preview_outside_workspace:
        typeof guard.allow_preview_outside_workspace === "boolean"
          ? guard.allow_preview_outside_workspace
          : true,
    });
  }
  if (pathname === "/api/config/security/file-guard" && method === "PUT") {
    const body = await readJsonBody(req);
    const next = await mutateRootConfig(workingDir, (cfg) => {
      const guard = recordField(securityOf(cfg), "file_guard");
      if (typeof body.enabled === "boolean") guard.enabled = body.enabled;
      if (Array.isArray(body.paths)) {
        const paths = body.paths.filter(
          (v): v is string => typeof v === "string",
        );
        guard.sensitive_files = ensureFileGuardPaths(paths, workingDir);
      }
      if (typeof body.allow_preview_outside_workspace === "boolean") {
        guard.allow_preview_outside_workspace =
          body.allow_preview_outside_workspace;
      }
    });
    deps.onFileGuardReload?.();
    const guard = recordField(securityOf(next), "file_guard");
    return json({
      enabled: typeof guard.enabled === "boolean" ? guard.enabled : true,
      paths: Array.isArray(guard.sensitive_files)
        ? guard.sensitive_files.filter(
            (v): v is string => typeof v === "string",
          )
        : [],
      allow_preview_outside_workspace:
        typeof guard.allow_preview_outside_workspace === "boolean"
          ? guard.allow_preview_outside_workspace
          : true,
    });
  }

  if (pathname === "/api/config/security/tool-guard" && method === "GET") {
    const root = await rootConfig(workingDir);
    return json(toolGuardView(securityOf(root)));
  }
  if (pathname === "/api/config/security/tool-guard" && method === "PUT") {
    const body = await readJsonBody(req);
    const next = { ...toolGuardDefaults(), ...body };
    await mutateRootConfig(workingDir, (cfg) => {
      securityOf(cfg).tool_guard = next;
    });
    const engine = getGuardEngine();
    engine.enabled = next.enabled !== false;
    engine.reloadRules(next as never);
    return json(next);
  }
  if (
    pathname === "/api/config/security/tool-guard/builtin-rules" &&
    method === "GET"
  ) {
    const rules = loadRulesFromDirectory();
    return json(
      rules.map((r) => ({
        id: r.id,
        tools: r.tools,
        params: r.params,
        category: r.category,
        severity: r.severity,
        patterns: r.patterns,
        exclude_patterns: r.excludePatterns,
        description: r.description,
        remediation: r.remediation,
      })),
    );
  }

  if (pathname === "/api/config/security/sandbox" && method === "GET") {
    const root = await rootConfig(workingDir);
    const current = isSandboxEnabled(securityOf(root));
    const proposed = new URL(req.url).searchParams.get("enabled");
    const target = proposed === null ? current : proposed === "true";
    return json(await sandboxStatus(target));
  }
  if (pathname === "/api/config/security/sandbox" && method === "PUT") {
    const body = await readJsonBody(req);
    if (typeof body.enabled !== "boolean") {
      return detail("enabled must be a boolean", 422);
    }
    await mutateRootConfig(workingDir, (cfg) => {
      securityOf(cfg).sandbox_enabled = body.enabled;
    });
    return json(await sandboxStatus(body.enabled));
  }
  if (
    pathname === "/api/config/security/sandbox/deny-paths-protection" &&
    (method === "GET" || method === "PUT")
  ) {
    // ACL-based deny-paths protection is Windows-only.
    return json(DENY_PATHS_UNSUPPORTED);
  }

  if (pathname === "/api/config/heartbeat" && method === "GET") {
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const loaded = await loadAgentDoc(
      workingDir,
      resolved.agentId,
      resolved.profile as unknown as Record<string, unknown>,
    );
    if (loaded instanceof Response) return loaded;
    return json(readHeartbeat(loaded.doc));
  }
  if (pathname === "/api/config/heartbeat" && method === "PUT") {
    const body = await readJsonBody(req);
    const timeoutRaw = body.timeoutSeconds ?? body.timeout_seconds;
    const timeout =
      typeof timeoutRaw === "number"
        ? timeoutRaw
        : HEARTBEAT_DEFAULT_TIMEOUT_SECONDS;
    if (
      !Number.isInteger(timeout) ||
      timeout < 1 ||
      timeout > HEARTBEAT_MAX_TIMEOUT_SECONDS
    ) {
      return detail("timeoutSeconds must be between 1 and 3600", 422);
    }
    const everyValue = typeof body.every === "string" ? body.every.trim() : "";
    const everyMatch = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(everyValue);
    const everySeconds = everyMatch
      ? Number(everyMatch[1] ?? 0) * 3600 +
        Number(everyMatch[2] ?? 0) * 60 +
        Number(everyMatch[3] ?? 0)
      : 0;
    if (
      everyValue !== "" &&
      everySeconds <= 0 &&
      !isCronExpression(everyValue)
    ) {
      return detail(
        "Invalid heartbeat interval '" +
          everyValue +
          "'. Use a duration like 30m or 6h, or a cron expression.",
        422,
      );
    }
    const targetValue =
      typeof body.target === "string" ? body.target.trim() : "";
    if (
      targetValue !== "" &&
      targetValue !== "main" &&
      targetValue !== "last" &&
      targetValue !== "inbox"
    ) {
      return detail("Invalid heartbeat target '" + targetValue + "'", 422);
    }
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const loaded = await loadAgentDoc(
      workingDir,
      resolved.agentId,
      resolved.profile as unknown as Record<string, unknown>,
    );
    if (loaded instanceof Response) return loaded;
    const activeRaw = body.activeHours ?? body.active_hours;
    let activeHours: HeartbeatValues["activeHours"] = null;
    if (
      typeof activeRaw === "object" &&
      activeRaw !== null &&
      !Array.isArray(activeRaw)
    ) {
      const ah = activeRaw as Record<string, unknown>;
      activeHours = {
        start: typeof ah.start === "string" ? ah.start : "08:00",
        end: typeof ah.end === "string" ? ah.end : "22:00",
      };
    }
    const values: HeartbeatValues = {
      enabled: typeof body.enabled === "boolean" ? body.enabled : false,
      every: everyValue || "6h",
      target: targetValue || "main",
      timeoutSeconds: timeout,
      activeHours,
    };
    loaded.doc.heartbeat = {
      enabled: values.enabled,
      every: values.every,
      target: values.target,
      timeout_seconds: values.timeoutSeconds,
      active_hours: values.activeHours,
    };
    loaded.doc.id = resolved.profile.id;
    await patchJson(loaded.path, loaded.doc, (current) => ({
      ...current,
      id: loaded.doc.id,
      heartbeat: loaded.doc.heartbeat,
    }));
    deps.onAgentReload?.(resolved.agentId);
    return json(values);
  }
  if (pathname === "/api/config/heartbeat/run" && method === "POST") {
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    // The cron runner lands with the cron port; until it is wired,
    // fail honestly instead of reporting a run that never happened.
    if (!deps.onHeartbeatRun) {
      return detail("Heartbeat runner is not available yet", 501);
    }
    deps.onHeartbeatRun(resolved.agentId);
    return json({ started: true });
  }

  return null;
}

function canonicalIp(ip: string): string {
  // Compress IPv6 to the compressed form.
  const version = isIP(ip);
  if (version === 4) return ip;
  let addr = ip.toLowerCase();
  // Expand then recompress longest zero run.
  if (addr.includes(".")) {
    const v4 = addr.slice(addr.lastIndexOf(":") + 1);
    const v4parts = v4.split(".").map((p) => Number(p));
    const hi = ((v4parts[0] ?? 0) << 8) | (v4parts[1] ?? 0);
    const lo = ((v4parts[2] ?? 0) << 8) | (v4parts[3] ?? 0);
    addr = `${addr.slice(0, addr.lastIndexOf(":"))}:${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = addr.split("::");
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right =
    halves.length > 1 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  const groups = [
    ...left.map((g) => parseInt(g, 16)),
    ...Array(Math.max(missing, 0)).fill(0),
    ...right.map((g) => parseInt(g, 16)),
  ].slice(0, 8);
  let bestStart = -1;
  let bestLen = 1;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < groups.length; i++) {
    if (groups[i] === 0) {
      if (curStart < 0) {
        curStart = i;
        curLen = 1;
      } else curLen++;
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart >= 0) {
    const before = hex.slice(0, bestStart).join(":");
    const after = hex.slice(bestStart + bestLen).join(":");
    return `${before}::${after}`;
  }
  return hex.join(":");
}
