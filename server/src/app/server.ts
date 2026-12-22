import { healthResponse, type HealthState } from "../health.ts";
import {
  displayAgentOrder,
  loadAgentProfile,
  mutateRootConfig,
  readProfileDescription,
  type AgentProfileRef,
} from "../config/agent-config.ts";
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
import { handleProvidersRoute } from "./providers-routes.ts";
import { handleWorkspaceSettingsRoute } from "./workspace-settings-routes.ts";
import { handleChatsRoute, type SteerIdentity } from "./chats-routes.ts";
import type { SteerControl } from "../runtime/steer.ts";
import { handleAgentStatsRoute } from "./agent-stats-routes.ts";
import { handleCronRoute } from "./cron-routes.ts";
import { handleAccessControlRoute } from "./access-control-routes.ts";
import { handleChannelRoute } from "./channel-routes.ts";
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
import {
  handleRemoteAccessRoute,
  type RemoteAccessRouteDeps,
} from "./remote-access-routes.ts";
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
  chatStatusFor?: (agentId: string, chatId: string) => "idle" | "running";
  steerControlFor?:
    ((identity: SteerIdentity) => SteerControl | null) | undefined;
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
  remoteAccess?: RemoteAccessRouteDeps | null | undefined;
  memory?: MemoryRouteDeps | null | undefined;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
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
  return async (
    req: Request,
    server?: { requestIP: (r: Request) => { address: string } | null },
  ) => {
    const { pathname } = new URL(req.url);
    const peerIp = server ? (server.requestIP(req)?.address ?? null) : null;
    const runtimeToken = process.env.QWENPAW_RUNTIME_INTERNAL_TOKEN ?? "";
    if (runtimeToken) {
      const supplied = req.headers.get("x-qwenpaw-runtime-token") ?? "";
      if (!runtimeTokenMatches(runtimeToken, supplied)) {
        return json({ detail: "Invalid runtime boundary token" }, 401);
      }
    }
    const authBlock = await checkAuth(req, deps, pathname, peerIp);
    if (authBlock) return authBlock;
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
    const remoteAccessResponse = deps.remoteAccess
      ? await handleRemoteAccessRoute(req, deps.remoteAccess, pathname)
      : null;
    if (remoteAccessResponse) return remoteAccessResponse;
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
    const workingDir = deps.workingDir;
    if (
      workingDir &&
      pathname === "/api/agents/backends" &&
      req.method === "GET"
    ) {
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
    if (
      workingDir &&
      pathname === "/api/agents/memory/backends" &&
      req.method === "GET"
    ) {
      return json([
        { id: "remelight", label: "ReMe Light", available: true },
        { id: "none", label: "none (disabled)", available: true },
      ]);
    }
    if (workingDir && pathname === "/api/agents" && req.method === "GET") {
      const root = await loadRootConfig(configPath(workingDir));
      const profiles = root.agents.profiles as Record<string, AgentProfileRef>;
      const agents = [];
      for (const agentId of displayAgentOrder(root)) {
        const ref = profiles[agentId]!;
        const enabled = ref.enabled ?? true;
        const pinned = agentId === "default" || ref.pinned === true;
        const loaded = await loadAgentProfile(workingDir, agentId);
        const profileDesc = await readProfileDescription(ref.workspace_dir);
        let description = loaded?.profile.description ?? "";
        if (profileDesc) {
          description = description.trim()
            ? `${description.trim()} | ${profileDesc}`
            : profileDesc;
        }
        const templateId = String(loaded?.profile.template_id ?? "");
        const managedByApp = templateId.startsWith("pawapp:")
          ? templateId.slice("pawapp:".length)
          : null;
        agents.push({
          id: agentId,
          name: loaded?.profile.name ?? agentId,
          description,
          workspace_dir: ref.workspace_dir,
          enabled,
          pinned,
          startup_status: enabled ? "pending" : "disabled",
          backend: loaded?.profile.backend ?? "qwenpaw",
          backend_capabilities: { workspace_ui: true },
          backend_status: "available",
          backend_plugin_id: null,
          backend_model:
            (
              loaded?.profile.backend_settings as
                Record<string, unknown> | undefined
            )?.model ?? null,
          backend_reasoning_effort:
            (
              loaded?.profile.backend_settings as
                Record<string, unknown> | undefined
            )?.reasoning_effort ?? null,
          active_model: loaded?.profile.active_model ?? null,
          managed_by_app: managedByApp,
          available_in_chat: managedByApp === null,
        });
      }
      return json({ agents });
    }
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
      const sparse = Object.fromEntries(
        Object.entries(body).filter(([, v]) => v !== null && v !== undefined),
      );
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
      const file = Bun.file(`${deps.staticDir}${rel}`);
      if (await file.exists()) return new Response(file);
      const index = Bun.file(`${deps.staticDir}/index.html`);
      if (await index.exists()) return new Response(index);
    }
    return new Response("not found", { status: 404 });
  };
}
