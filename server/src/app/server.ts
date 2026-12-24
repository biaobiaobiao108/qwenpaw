import { healthResponse, type HealthState } from "../health.ts";
import { mutateRootConfig } from "../config/agent-config.ts";
import { configPath, loadRootConfig } from "../config/root-config.ts";
import {
  BUILTIN_PROVIDERS,
  type ProviderPreset,
} from "../providers/provider-catalog.ts";
import type { EnvStore } from "../envs/store.ts";
import type { SecretStore } from "../security/secret-store.ts";
import type { TokenUsageStore } from "../token-usage/store.ts";
import type { AvatarStore } from "../user-assets/avatars.ts";
import { handleFeatureRoute } from "./feature-routes.ts";
import type { TaskTracker } from "./task-tracker.ts";
import type { AuthStore, LoginRateLimiter } from "./auth-store.ts";
import { checkAuth, handleAuthRoute } from "./auth-routes.ts";
import { runtimeTokenMatches } from "./auth-store.ts";
import { handleConfigRoute } from "./config-routes.ts";
import { handleGitRoute } from "./git-routes.ts";
import { handleTerminalRoute } from "./terminal-routes.ts";
import { handleWorkspaceRoute } from "./workspace-routes.ts";
import { handleProjectDirectoryRoute } from "./project-directory-routes.ts";
import { handleProvidersRoute } from "./providers-routes.ts";
import { handleWorkspaceSettingsRoute } from "./workspace-settings-routes.ts";
import { handleChatsRoute, type SteerIdentity } from "./chats-routes.ts";
import type { SteerControl } from "../runtime/steer.ts";
import { handleAgentStatsRoute } from "./agent-stats-routes.ts";
import { handleCronRoute } from "./cron-routes.ts";
import { handleAccessControlRoute } from "./access-control-routes.ts";
import { handleChannelRoute } from "./channel-routes.ts";
import type { ChannelQRCodeSessions } from "./qrcode-sessions.ts";
import { handleAgentsRoute } from "./agents-routes.ts";
import type { ChannelConflictPeer } from "./channel-routes.ts";
import type { ChannelManager } from "../channels/manager.ts";
import type { TranscriptCatalog } from "../chats/transcript-catalog.ts";
import type { CronManager } from "../crons/manager.ts";
import { handleCheckpointRoute } from "./checkpoint-routes.ts";
import { handleApprovalRoute } from "./approval-routes.ts";
import { handleMessagesRoute } from "./messages-routes.ts";
import { handleConsoleChatRoute } from "./console-chat-routes.ts";
import type { ConsoleRunHub } from "./console-chat.ts";
import type { WorkspaceStreamQuery } from "./stream-query.ts";
import { handleConsoleTaskRoute } from "./console-task-routes.ts";
import type { BackgroundTaskStore } from "./task-store.ts";
import type { TaskRuntimeRegistry } from "./task-runtime.ts";
import { handleInboxRoute } from "./inbox-routes.ts";
import { handleLoopsRoute, type LoopsRouteDeps } from "./loops-routes.ts";
import {
  handleToolCallsRoute,
  type ToolCallsRouteDeps,
} from "./tool-calls-routes.ts";
import { handleMemoryRoute, type MemoryRouteDeps } from "./memory-routes.ts";
import {
  handleMailAccessControlRoute,
  type MailAccessControlDeps,
} from "./mail-access-control-routes.ts";
import { handleToolsRoute, type ToolsRouteDeps } from "./tools-routes.ts";
import { handleSkillsRoute, type SkillsRouteDeps } from "./skills-routes.ts";
import { handleForkRoute, type ForkRouteDeps } from "./fork-routes.ts";
import {
  handleConsoleMiscRoute,
  type ConsoleMiscRouteDeps,
} from "./console-misc-routes.ts";
import type { NotificationStore } from "./notification-store.ts";
import type { ConsolePushStore } from "./console-push-store.ts";
import type { InboxStore } from "./inbox-store.ts";
import type { InboxTraceStore } from "../crons/trace-store.ts";
import type { ApprovalService } from "./approvals/service.ts";
import type { CheckpointService } from "../checkpoints/service.ts";
import { handleBackupRoute } from "./backup-routes.ts";
import type { McpConfigService } from "../mcp/config-service.ts";
import type { McpOAuthBridge } from "../mcp/oauth.ts";
import { handleMcpRoute } from "./mcp-routes.ts";
import type { BackupManager } from "../backup/manager.ts";
import type { ProviderStore } from "../providers/store.ts";
import type { TerminalManager } from "../services/terminal.ts";
import { withSecurityHeaders } from "./security-headers.ts";
import {
  bodyLimitForPath,
  enforceRequestBodyLimit,
} from "./request-body-limit.ts";
import { jsonResponse as json } from "./json-file.ts";

// 构建期预压缩产物（console/scripts/precompress-assets.mjs）在静态路径上
// 按 Accept-Encoding 协商返回；哈希命名的 assets 文件名变即内容变，可长缓存。
const HASHED_ASSET = /(?:^|\/)(?:main|chunk)-[A-Za-z0-9_-]+\.(?:js|css)$/;
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const NO_CACHE = "no-cache";

import { realpathSync, statSync } from "node:fs";
import { resolve as resolvePath, sep as pathSep } from "node:path";

// Static roots do not move for the life of the process; resolving the
// root per request was one synchronous realpath syscall per asset.
const realRootCache = new Map<string, string | null>();

function cachedRealRoot(staticDir: string): string | null {
  let root = realRootCache.get(staticDir);
  if (root === undefined) {
    try {
      root = realpathSync(staticDir);
    } catch {
      root = null;
    }
    realRootCache.set(staticDir, root);
  }
  return root;
}

async function serveStaticFile(
  staticDir: string,
  rel: string,
  req: Request,
): Promise<Response | null> {
  // pathname is %-encoded and dot-segments are already normalized
  // by URL parsing, but a symlinked entry inside the static dir
  // must not escape it.
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  const target = resolvePath(staticDir, "." + decoded);
  const realRoot = cachedRealRoot(staticDir);
  if (realRoot === null) return null;
  let realTarget: string;
  try {
    realTarget = realpathSync(target);
  } catch {
    return null;
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + pathSep)) {
    return null;
  }
  // realpathSync already proved the entry exists; one stat decides
  // file-vs-directory in place of an async exists() round trip.
  try {
    if (!statSync(realTarget).isFile()) return null;
  } catch {
    return null;
  }
  const file = Bun.file(realTarget);
  const accept = req.headers.get("accept-encoding") ?? "";
  const isHashedAsset = HASHED_ASSET.test(rel);
  // worker 文件名（ts.worker.js 等）不含构建哈希，升级后内容变化，不可
  // 长缓存；只有 main-/chunk- 哈希名适用 immutable。
  const cacheControl = isHashedAsset ? IMMUTABLE_CACHE : NO_CACHE;
  for (const [encoding, suffix] of [
    ["br", ".br"],
    ["gzip", ".gz"],
  ] as const) {
    if (!accept.includes(encoding)) continue;
    const variant = Bun.file(realTarget + suffix);
    if (await variant.exists()) {
      return new Response(variant, {
        headers: {
          "Content-Type": file.type || "application/octet-stream",
          "Content-Encoding": encoding,
          "Cache-Control": cacheControl,
          Vary: "Accept-Encoding",
        },
      });
    }
  }
  return new Response(file, {
    headers: { "Cache-Control": cacheControl, Vary: "Accept-Encoding" },
  });
}

export interface ServerDeps {
  health: HealthState;
  version?: string;
  providers?: ProviderPreset[];
  staticDir?: string;
  workingDir?: string;
  envStore?: EnvStore;
  secretStore?: SecretStore;
  avatarStore?: AvatarStore;
  tokenUsageStore?: TokenUsageStore;
  authStore?: AuthStore;
  rateLimiter?: LoginRateLimiter;
  onAgentReload?: (agentId: string) => void;
  onOffloadPolicyChange?: (offload: boolean) => void;
  onBuiltinSkillLanguageChange?: (language: string) => void;
  taskTrackerFor?: (agentId: string) => TaskTracker;
  onHeartbeatRun?: (agentId: string) => void;
  onFileGuardReload?: () => void;
  chatStatusFor?: (
    agentId: string,
    chatId: string,
    sessionId?: string,
  ) => "idle" | "running";
  steerControlFor?:
    ((identity: SteerIdentity) => SteerControl | null) | undefined;
  generateTitle?: import("./chat-title.ts").GenerateTitle;
  consoleChatHub?: ConsoleRunHub;
  consoleStreamQueryFor?: (
    agentId: string,
    workspaceDir: string,
  ) => WorkspaceStreamQuery;
  consoleTaskStore?: BackgroundTaskStore;
  consoleTaskRuntime?: TaskRuntimeRegistry;
  fetchFn?: typeof fetch;
  terminalManager?: TerminalManager;
  providerStore?: ProviderStore;
  cronManagerFor?: (
    agentId: string,
    workspaceDir: string,
  ) => CronManager | null;
  checkpointServiceFor?: (
    agentId: string,
    workspaceDir: string,
  ) => CheckpointService;
  backupManager?: BackupManager | null;
  mcpServiceFor?: (agentId: string, workspaceDir: string) => McpConfigService;
  oauthBridge?: McpOAuthBridge;
  accessEnabledChannels?: (agentId: string) => Set<string>;
  channelManagerFor?: (
    agentId: string,
    workspaceDir: string,
  ) => ChannelManager | null;
  channelConflictPeers?: (
    excludeAgentId: string,
    channelName: string,
  ) => Promise<ChannelConflictPeer[]>;
  qrcodeSessions?: ChannelQRCodeSessions | null;
  approvalService?: ApprovalService;
  slashCommands?: Array<{
    name: string;
    description: string;
    category: string;
  }>;
  notificationStore?: NotificationStore;
  consolePushStore?: ConsolePushStore;
  consoleMisc?: ConsoleMiscRouteDeps | null | undefined;
  inboxStore?: InboxStore | null | undefined;
  mailAccessControl?: MailAccessControlDeps | null | undefined;
  tools?: ToolsRouteDeps | null | undefined;
  skills?: SkillsRouteDeps | null | undefined;
  fork?: ForkRouteDeps | null | undefined;
  inboxTraceStore?: InboxTraceStore | null | undefined;
  transcriptCatalogFor?: (
    agentId: string,
    workspaceDir: string,
  ) => TranscriptCatalog | null;
  loops?: LoopsRouteDeps | null | undefined;
  toolCalls?: ToolCallsRouteDeps | null | undefined;
  memory?: MemoryRouteDeps | null | undefined;
}

// Mirrors ProviderInfo fields the console consumes for builtin presets.
// Custom providers (persisted config) join this list once config
// loading lands; builtin behavior is complete now.
export function providerInfo(p: ProviderPreset) {
  return {
    model_count: p.models.length,
    enabled: true,
    id: p.id,
    name: p.name,
    base_url: p.baseUrl,
    api_key: "",
    chat_model:
      p.chatModel ??
      (p.protocol === "openai_responses"
        ? "OpenAIResponseModel"
        : "OpenAIChatModel"),
    models: p.models,
    extra_models: [],
    discovered_models: [],
    seen_model_ids: p.models.map((m) => m.id),
    models_last_synced_at: null,
    models_last_sync_error: null,
    models_syncing: false,
    hidden_model_ids: [],
    removed_model_ids: [],
    discovery_strategy: p.supportModelDiscovery
      ? "openai_models"
      : "unsupported",
    discovery_support_reason: "",
    discovery_requires_auth: true,
    model_sync_mode: "manual",
    api_key_prefix: p.apiKeyPrefix,
    api_key_prefixes: p.apiKeyPrefixes ?? [],
    is_local: false,
    freeze_url: p.freezeUrl,
    require_api_key: p.requireApiKey ?? true,
    is_custom: false,
    support_model_discovery: p.supportModelDiscovery,
    support_connection_check: p.supportConnectionCheck ?? true,
    provider_group: p.providerGroup,
    provider_group_name: p.providerGroupName,
    provider_variant: p.providerVariant,
  };
}

export function createFetchHandler(
  deps: ServerDeps,
): (
  req: Request,
  server?: { requestIP: (req: Request) => { address: string } | null },
) => Promise<Response> {
  const providers = deps.providers ?? BUILTIN_PROVIDERS;
  const handle = async (
    req: Request,
    server?: { requestIP: (r: Request) => { address: string } | null },
  ) => {
    const { pathname } = new URL(req.url);
    const peerIp = server ? (server.requestIP(req)?.address ?? null) : null;
    const runtimeToken = process.env.QWENPAW_RUNTIME_INTERNAL_TOKEN ?? "";
    if (runtimeToken) {
      // Internal runtime callers (agent tools calling back into this
      // server) authenticate with this header instead of a user
      // session. It must not lock out the browser console or the
      // healthcheck: only /api/ requests that carry neither a valid
      // runtime token nor an authenticated session are rejected
      // here, and even those fall through to normal auth below when
      // they present a user token. Requests without any credential
      // are left to checkAuth so its allowlist/401 semantics apply.
      const supplied = req.headers.get("x-qwenpaw-runtime-token") ?? "";
      const looksRuntime =
        supplied.length > 0 || req.headers.get("x-qwenpaw-runtime-id") !== null;
      if (looksRuntime && !runtimeTokenMatches(runtimeToken, supplied)) {
        return json({ detail: "Invalid runtime boundary token" }, 401);
      }
    }
    const authBlock = await checkAuth(req, deps, pathname, peerIp);
    if (authBlock) return authBlock;
    const limitedRequest = await enforceRequestBodyLimit(
      req,
      bodyLimitForPath(pathname),
    );
    if (limitedRequest instanceof Response) return limitedRequest;
    req = limitedRequest;
    const authResponse = await handleAuthRoute(req, deps, pathname, peerIp);
    if (authResponse) return authResponse;
    if (pathname === "/api/healthz") {
      return healthResponse(deps.health, performance.now() / 1000);
    }
    if (pathname === "/api/version") {
      return json({ version: deps.version ?? "unknown" });
    }
    const featureResponse = await handleFeatureRoute(req, deps, pathname);
    if (featureResponse) return featureResponse;
    const configResponse = await handleConfigRoute(req, deps, pathname);
    if (configResponse) return configResponse;
    const gitResponse = await handleGitRoute(req, deps, pathname);
    if (gitResponse) return gitResponse;
    const terminalResponse = await handleTerminalRoute(req, deps, pathname);
    if (terminalResponse) return terminalResponse;
    const projectDirectoryResponse = await handleProjectDirectoryRoute(
      req,
      deps,
      pathname,
    );
    if (projectDirectoryResponse) return projectDirectoryResponse;
    const workspaceResponse = await handleWorkspaceRoute(req, deps, pathname);
    if (workspaceResponse) return workspaceResponse;
    const providersResponse = await handleProvidersRoute(req, deps, pathname);
    if (providersResponse) return providersResponse;
    const chatsResponse = await handleChatsRoute(req, deps, pathname);
    if (chatsResponse) return chatsResponse;
    const consoleChatResponse = await handleConsoleChatRoute(
      req,
      {
        ...(deps.workingDir !== undefined
          ? { workingDir: deps.workingDir }
          : {}),
        ...(deps.generateTitle ? { generateTitle: deps.generateTitle } : {}),
        ...(deps.consoleChatHub !== undefined
          ? { hub: deps.consoleChatHub }
          : {}),
        ...(deps.consoleStreamQueryFor !== undefined
          ? { streamQueryFor: deps.consoleStreamQueryFor }
          : {}),
      },
      pathname,
    );
    if (consoleChatResponse) return consoleChatResponse;
    const consoleTaskResponse = await handleConsoleTaskRoute(
      req,
      {
        ...(deps.workingDir !== undefined
          ? { workingDir: deps.workingDir }
          : {}),
        ...(deps.consoleChatHub !== undefined
          ? { hub: deps.consoleChatHub }
          : {}),
        ...(deps.consoleStreamQueryFor !== undefined
          ? { streamQueryFor: deps.consoleStreamQueryFor }
          : {}),
        ...(deps.consoleTaskStore !== undefined
          ? { store: deps.consoleTaskStore }
          : {}),
        ...(deps.consoleTaskRuntime !== undefined
          ? { runtime: deps.consoleTaskRuntime }
          : {}),
      },
      pathname,
    );
    if (consoleTaskResponse) return consoleTaskResponse;
    const consoleMiscResponse = await handleConsoleMiscRoute(
      req,
      deps.consoleMisc ?? {
        workingDir: deps.workingDir,
        approvalService: deps.approvalService,
        notificationStore: deps.notificationStore,
        consolePushStore: deps.consolePushStore,
      },
      pathname,
    );
    if (consoleMiscResponse) return consoleMiscResponse;
    const agentStatsResponse = await handleAgentStatsRoute(req, deps, pathname);
    if (agentStatsResponse) return agentStatsResponse;
    const cronResponse = await handleCronRoute(req, deps, pathname);
    if (cronResponse) return cronResponse;
    const accessControlResponse = await handleAccessControlRoute(
      req,
      deps,
      pathname,
    );
    if (accessControlResponse) return accessControlResponse;
    const channelResponse = await handleChannelRoute(req, deps, pathname);
    if (channelResponse) return channelResponse;
    const checkpointResponse = await handleCheckpointRoute(req, deps, pathname);
    if (checkpointResponse) return checkpointResponse;
    const messagesResponse = await handleMessagesRoute(req, deps, pathname);
    if (messagesResponse) return messagesResponse;
    const approvalResponse = await handleApprovalRoute(req, deps, pathname);
    if (approvalResponse) return approvalResponse;
    const inboxResponse = await handleInboxRoute(req, deps, pathname);
    if (inboxResponse) return inboxResponse;
    const loopsResponse = deps.loops
      ? await handleLoopsRoute(req, deps.loops, pathname)
      : null;
    if (loopsResponse) return loopsResponse;
    const toolCallsResponse = await handleToolCallsRoute(
      req,
      deps.toolCalls ?? {},
      pathname,
    );
    if (toolCallsResponse) return toolCallsResponse;
    const memoryResponse = await handleMemoryRoute(
      req,
      deps.memory ?? { workingDir: deps.workingDir },
      pathname,
    );
    if (memoryResponse) return memoryResponse;
    const mailAclResponse = await handleMailAccessControlRoute(
      req,
      {
        ...(deps.mailAccessControl ?? {}),
        inboxStore: deps.mailAccessControl?.inboxStore ?? deps.inboxStore,
      },
      pathname,
    );
    if (mailAclResponse) return mailAclResponse;
    const toolsResponse = await handleToolsRoute(req, deps, pathname);
    if (toolsResponse) return toolsResponse;
    const skillsResponse = await handleSkillsRoute(
      req,
      deps.skills ?? {},
      pathname,
    );
    if (skillsResponse) return skillsResponse;
    const forkResponse = await handleForkRoute(
      req,
      deps.fork ?? {
        workingDir: deps.workingDir,
        transcriptCatalogFor: deps.transcriptCatalogFor,
      },
      pathname,
      peerIp,
    );
    if (forkResponse) return forkResponse;
    const backupResponse = await handleBackupRoute(req, deps, pathname);
    if (backupResponse) return backupResponse;
    const mcpResponse = await handleMcpRoute(req, deps, pathname);
    if (mcpResponse) return mcpResponse;
    const workspaceSettingsResponse = await handleWorkspaceSettingsRoute(
      req,
      deps,
      pathname,
    );
    if (workspaceSettingsResponse) return workspaceSettingsResponse;
    const agentsResponse = await handleAgentsRoute(req, deps, pathname);
    if (agentsResponse) return agentsResponse;
    const workingDir = deps.workingDir;
    if (
      workingDir &&
      pathname === "/api/config/theme" &&
      req.method === "GET"
    ) {
      const root = await loadRootConfig(configPath(workingDir));
      const theme = (root.theme as Record<string, unknown> | undefined) ?? {};
      const sparse = Object.fromEntries(
        Object.entries(theme).filter(([, v]) => v !== null && v !== undefined),
      );
      return json(sparse);
    }
    if (
      workingDir &&
      pathname === "/api/config/theme" &&
      req.method === "PUT"
    ) {
      const body = (await req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      // Only the fields the console consumes are stored, and only as
      // strings; anything else would land in CSS variables unchecked.
      const scalarKeys = ["accent", "accent_hover", "accent_bg", "radius"];
      const sparse: Record<string, unknown> = {};
      for (const key of scalarKeys) {
        const value = body[key];
        if (value === null || value === undefined) continue;
        if (typeof value !== "string") {
          return json({ detail: `Invalid theme field '${key}'` }, 400);
        }
        sparse[key] = value;
      }
      const dark = body.dark;
      if (dark !== null && dark !== undefined) {
        if (typeof dark !== "object" || Array.isArray(dark)) {
          return json({ detail: "Invalid theme field 'dark'" }, 400);
        }
        const darkSparse: Record<string, unknown> = {};
        for (const key of ["accent", "accent_bg", "surface"]) {
          const value = (dark as Record<string, unknown>)[key];
          if (value === null || value === undefined) continue;
          if (typeof value !== "string") {
            return json({ detail: `Invalid theme field 'dark.${key}'` }, 400);
          }
          darkSparse[key] = value;
        }
        if (Object.keys(darkSparse).length) sparse.dark = darkSparse;
      }
      const root = await mutateRootConfig(workingDir, (cfg) => {
        cfg.theme = Object.keys(sparse).length ? sparse : null;
      });
      return json((root.theme as Record<string, unknown> | null) ?? {});
    }
    if (
      workingDir &&
      pathname === "/api/config/theme" &&
      req.method === "DELETE"
    ) {
      await mutateRootConfig(workingDir, (cfg) => {
        cfg.theme = null;
      });
      return new Response(null, { status: 204 });
    }
    if (pathname === "/api/models" && req.method === "GET") {
      if (deps.providerStore) {
        return json(
          deps.providerStore
            .loadAll()
            .map((r) => deps.providerStore!.toProviderInfo(r)),
        );
      }
      return json(providers.map(providerInfo));
    }
    const modelInfoMatch = pathname.match(
      /^\/api\/models\/([^/]+)\/model-info$/,
    );
    if (modelInfoMatch && req.method === "GET") {
      const providerId = decodeURIComponent(modelInfoMatch[1]!);
      if (deps.providerStore) {
        const rec = deps.providerStore.getById(providerId);
        if (!rec) return json({ detail: "Provider not found" }, 404);
        const url = new URL(req.url);
        const modelId = url.searchParams.get("model_id") ?? "";
        const info = deps.providerStore.toProviderInfo(rec);
        const all = [
          ...(info.models as Array<Record<string, unknown>>),
          ...(info.extra_models as Array<Record<string, unknown>>),
          ...(info.discovered_models as Array<Record<string, unknown>>),
        ];
        const found = all.find((m) => m.id === modelId);
        return json(found ?? { id: modelId, name: modelId });
      }
      const provider = providers.find((p) => p.id === providerId);
      if (!provider) return json({ detail: "Provider not found" }, 404);
      const url = new URL(req.url);
      const modelId = url.searchParams.get("model_id") ?? "";
      const found = provider.models.find((m) => m.id === modelId);
      return json(found ?? { id: modelId, name: modelId });
    }
    if (pathname.startsWith("/api/")) {
      return json({ detail: "Not Found" }, 404);
    }
    if (deps.staticDir) {
      const rel = pathname === "/" ? "/index.html" : pathname;
      const served = await serveStaticFile(deps.staticDir, rel, req);
      if (served) return served;
      const index = await serveStaticFile(deps.staticDir, "/index.html", req);
      if (index) return index;
    }
    return new Response("not found", { status: 404 });
  };
  return async (req, server) => {
    try {
      const res = await handle(req, server);
      let pathname = "/";
      try {
        pathname = new URL(req.url).pathname;
      } catch {
        // keep default
      }
      return withSecurityHeaders(res, pathname);
    } catch (exc) {
      // Malformed percent-encoding in a path makes decodeURIComponent
      // in route handlers throw URIError; that is a client error,
      // not a server fault. Anything else is a 500, but always JSON
      // so the console's parser does not fail secondarily.
      if (exc instanceof URIError) {
        return withSecurityHeaders(
          json({ detail: "Malformed URL encoding" }, 400),
          "/",
        );
      }
      console.error("Unhandled request error", exc);
      return withSecurityHeaders(
        json({ detail: "Internal server error" }, 500),
        "/",
      );
    }
  };
}
