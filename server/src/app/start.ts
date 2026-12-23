import { createFetchHandler } from "./server.ts";
import {
  bodyLimitForPath,
  declaredBodyTooLarge,
} from "./request-body-limit.ts";
import { resolveWorkingDir } from "../config/root-config.ts";
import {
  createHealthState,
  defaultStaticDir,
  expandHomePath,
  serverVersion,
} from "./server-paths.ts";
export { createHealthState, defaultStaticDir } from "./server-paths.ts";
import { resolveSecretDir, EnvStore } from "../envs/store.ts";
import { SecretStore } from "../security/secret-store.ts";
import { tokenUsagePath, TokenUsageStore } from "../token-usage/store.ts";
import { AvatarStore } from "../user-assets/avatars.ts";
import { basename, join } from "node:path";
import { TaskTracker } from "./task-tracker.ts";
import { AuthStore, LoginRateLimiter } from "./auth-store.ts";
import { TerminalManager } from "../services/terminal.ts";
import { ProviderStore } from "../providers/store.ts";
import { CronManager } from "../crons/manager.ts";
import { CronExecutor } from "../crons/executor.ts";
import { InboxTraceStore } from "../crons/trace-store.ts";
import {
  runHeartbeatOnce,
  type HeartbeatRunnerDeps,
} from "../crons/heartbeat-runner.ts";
import { InboxStore } from "./inbox-store.ts";
import { NotificationStore } from "./notification-store.ts";
import { consolePushStore } from "./console-push-store.ts";
import { getMailAccessControlStore } from "../mail/mail-access-control-store.ts";
import { CredentialStore } from "../mcp/stores.ts";
import { MailMonitorService, mailMonitorEligible } from "../mail/monitor.ts";
import { parsePushConfig } from "../mail/monitor-core.ts";
import {
  copyWorkspaceMdFiles,
  ensureWorkspaceMdFile,
} from "../agents/md-templates.ts";
import { CheckpointService } from "../checkpoints/service.ts";
import { BackupManager } from "../backup/manager.ts";
import {
  createMcpConfigService,
  type McpConfigService,
} from "../mcp/config-service.ts";
import { McpOAuthBridge } from "../mcp/oauth.ts";
import { buildMcpRuntimeTools } from "../mcp/runtime.ts";
import { ChannelManager } from "../channels/manager.ts";
import { TranscriptCatalog } from "../chats/transcript-catalog.ts";
import { SteerRegistry, WorkspaceStreamQuery } from "./stream-query.ts";
import {
  AgentBuilder,
  effectivePreset,
  parseModelSlot,
  selectPrimaryModel,
} from "../runtime/builder.ts";
import { collectChat, streamChat } from "../providers/client.ts";
import {
  collectConversationCommandSpecs,
  makeSkillFallbackHandler,
} from "../runtime/conversation-commands.ts";
import type { ConversationDeps } from "../agents/conversation-deps.ts";
import {
  resolveLightContextConfig,
  resolveContextConfig,
} from "../agents/context/light-context-config.ts";
import { QwenPawOffloader } from "../agents/offloader.ts";
import { HistoryStore } from "../agents/context/scroll/history.ts";
import { ScrollContextManager } from "../agents/context/scroll/manager.ts";
import { ContinuationSummary } from "../agents/context/scroll/continuation-summary.ts";
import { Toolkit } from "../agentscope/toolkit.ts";
import { AgentLoop } from "../agentscope/agent-loop.ts";
import { clearPendingGateState } from "../loop/gates/runner.ts";
import { isEphemeralRequest } from "../runtime/session-hooks.ts";
import { PROJECT_DIRS_RESOLVED_KEY } from "../runtime/contextvars-hook.ts";
import { textMsg } from "../agentscope/message.ts";
import { HookRegistry } from "../runtime/hooks.ts";
import {
  SessionLoadHook,
  SessionSaveHook,
  transcriptSessionStateLoader,
} from "../runtime/session-hooks.ts";
import {
  AgentContextVarsSetupHook,
  CancelCleanupHook,
  CheckpointAutoSnapshotHook,
  CheckpointQueryGateHook,
  CronContextHook,
  CronMemoryIsolateHook,
  CronMemoryRestoreHook,
  ErrorNormalizeHook,
  SkillEnvCleanupHook,
  SkillEnvHook,
  MediaProcessHook,
} from "../runtime/builtin-hooks.ts";
import { isSandboxEnabled, probeSandboxSupport } from "../sandbox/config.ts";
import {
  BrowserKernel,
  deriveWorkspaceId,
  type BrowserKernelConfig,
} from "../browser/kernel.ts";
import { compileSandboxConfig } from "../sandbox/compile.ts";
import { processFileAndMediaBlocksInMessage } from "../agents/utils/message-processing.ts";
import {
  defaultApprovalTimeoutSeconds,
  getApprovalService,
} from "./approvals/service.ts";
import {
  ContextVarsSetupHook,
  MailF1CleanupHook,
  SessionProjectDirsUnavailable,
} from "../runtime/contextvars-hook.ts";
import { loadAgentProfile } from "../config/agent-config.ts";
import { acquireSkillConfigEnvOverrides } from "../agents/skill-system/registry.ts";
import {
  finalizeForkForTask,
  markForkFailedForTask,
  resolveAllowedForkProjectDir,
} from "../agents/fork-project.ts";
import { ChatsStore, defaultGroupId } from "../chats/store.ts";
import {
  nowIso,
  sessionStorageIdentity,
  truncateName,
  type ChatSpec,
} from "../chats/models.ts";
import {
  createMemoryManager,
  ReMeLightMemoryManager,
  type BaseMemoryManager,
} from "../agents/memory/memory-manager.ts";
import { asRecord } from "../runtime/model-selection.ts";
import { msgText, type Msg } from "../agentscope/message.ts";
import { channelScope } from "../agents/memory/memory-notes.ts";
import { patchJson } from "./json-file.ts";
import { displaySettings, memoryProfile } from "./memory-settings.ts";
import {
  resolveReMeLightSettings,
  resolveMemoryBackend,
} from "../agents/memory/memory-config.ts";
import {
  buildProactiveMemoryContext,
  buildProactiveToolkit,
  createProactiveSession,
  deliverProactiveViaHttp,
  disableProactiveSession,
  PROACTIVE_SYSTEM_PROMPT,
  type ProactiveSessionDeps,
} from "../agents/memory/proactive.ts";
import {
  buildBuiltinToolRegistry,
  listWorkspaceTools,
  type BuiltinToolConfigEntry,
} from "../agents/tools/index.ts";
import { executionPolicy } from "../runtime/execution-policy.ts";
import { sessionProjectDirsRawFromMeta } from "../services/project-directory.ts";
import type { ContentPart } from "../channel-protocol/content-part.ts";
import {
  defaultRenderStyle,
  displayConfigFromConfig,
  messageToParts,
} from "../channels/renderer.ts";
import { ConsoleRunHub } from "./console-chat.ts";
import { BackgroundTaskStore } from "./task-store.ts";
import { TaskRuntimeRegistry } from "./task-runtime.ts";
import { resolveBackupDir } from "../backup/signing.ts";
import {
  cleanupStaleRestoreArtifacts,
  recoverRestore,
} from "../backup/safe-swap.ts";
import { readHeartbeat } from "./config-routes.ts";
import {
  readFileSync,
  existsSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { configPath } from "../config/root-config.ts";
import { providerInfo } from "./server.ts";
import { ChannelQRCodeSessions } from "./qrcode-sessions.ts";
import { validateBuiltinChannelConfig } from "./channel-routes.ts";
import type { BuiltinChannelKey } from "../channels/registry.ts";
import { splitMessageSegments } from "../channels/utils.ts";
import { BUILTIN_PROVIDERS } from "../providers/provider-catalog.ts";
import { normalizeProviderId } from "../providers/store.ts";
import { SlashCommandRegistry } from "../runtime/slash-command-registry.ts";
import {
  WorkspacePlugins,
  type ModeWorkspace,
} from "../modes/workspace-plugins.ts";
import { DefaultMode } from "../modes/default/mode.ts";
import { GoalMode } from "../modes/goal/goal-mode.ts";
import { CodingMode } from "../modes/coding/mode.ts";
import { loadCustomLoopModes } from "../modes/custom-loop/loader.ts";
import {
  loopConfigFromProfile,
  serializeCustomLoopModeConfig,
} from "../modes/loop-config.ts";
import { ToolCoordinator } from "../tool-calls/coordinator.ts";
import { settingsPath } from "../config/settings.ts";
import { ControlCommandRegistry } from "../runtime/commands/control/registry.ts";
import {
  ApprovalCommandHandler,
  ApproveCommandHandler,
  DenyCommandHandler,
} from "../runtime/commands/control/approval-handler.ts";
import { StopCommandHandler } from "../runtime/commands/control/stop-handler.ts";
import {
  ModelCommandHandler,
  type AgentConfigLike,
} from "../runtime/commands/control/model-handler.ts";
import { ShellLocalCommandHandler } from "../runtime/commands/control/shell-handler.ts";
import { SkillsCommandHandler } from "../runtime/commands/control/skills-handler.ts";
import { CheckpointCommandHandler } from "../runtime/commands/control/checkpoint-handler.ts";
import {
  collectControlCommandSpecs,
  collectDaemonCommandSpecs,
  registerDefaultControlCommands,
} from "../runtime/builtin-commands.ts";

export interface StartOptions {
  hostname?: string;
  port?: number;
  staticDir?: string;
  listLoadedAgents?: () => string[];
  onAgentReload?: (agentId: string) => void;
}

// Channel turns record into the transcript catalog but never created
// a chat spec, so the console session list (backed by chats.json)
// never showed them. Register/touch the spec before the turn and
// stamp last_finished_at after it, mirroring the Python
// get_or_create_chat + touch_chat + mark_chat_finished sequence.
// storage_id reuses the transcript file stem when one already
// exists so the spec points at the recorded history.
export async function registerChannelChat(
  store: ChatsStore,
  channel: string,
  event: {
    user_id: string;
    content_parts: ContentPart[];
  },
  sessionId: string,
): Promise<string | null> {
  try {
    const [sid, uid, ch] = sessionStorageIdentity(
      sessionId,
      event.user_id,
      channel,
    );
    const existing = store.getChatBySession(sid, uid, ch);
    const now = nowIso();
    if (existing) {
      await store.updateExisting(existing.id, (chat) => {
        chat.updated_at = now;
      });
      return existing.id;
    }
    const firstText =
      event.content_parts.find(
        (part): part is Extract<ContentPart, { type: "text" }> =>
          part.type === "text" && part.text.trim() !== "",
      )?.text ?? "New Chat";
    const chatId = crypto.randomUUID();
    let storageId: string = chatId;
    const resolvedDb = store.resolveSessionDatabasePath(sid, uid, ch);
    if (resolvedDb) {
      storageId = basename(resolvedDb).replace(/\.db$/, "");
    }
    const spec: ChatSpec = {
      id: chatId,
      storage_id: storageId,
      name: truncateName(firstText),
      session_id: sid,
      user_id: uid,
      channel: ch,
      created_at: now,
      updated_at: now,
      last_finished_at: null,
      meta: {},
      status: "idle",
      pinned: false,
      archived_at: null,
      archived: false,
      source: "chat",
      group_id: defaultGroupId("chat"),
      parent_session_id: null,
      root_session_id: null,
      parent_chat_id: null,
      fork_name_root_id: null,
      fork_turn_id: null,
      fork_turn_seq: null,
    };
    await store.upsertChatAsync(spec);
    return chatId;
  } catch (exc) {
    console.warn(
      `channel chat registration failed channel=${channel} session=${sessionId}: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return null;
  }
}

export async function markChannelChatFinished(
  store: ChatsStore,
  chatId: string | null,
): Promise<void> {
  if (!chatId) return;
  try {
    const finishedAt = nowIso();
    await store.updateExisting(chatId, (chat) => {
      if (
        chat.last_finished_at === null ||
        chat.last_finished_at < finishedAt
      ) {
        chat.last_finished_at = finishedAt;
      }
      if (chat.updated_at < finishedAt) chat.updated_at = finishedAt;
    });
  } catch (exc) {
    console.warn(
      `channel chat finish stamp failed chat=${chatId}: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
}

export function startServer(opts: StartOptions = {}) {
  const hostname = opts.hostname ?? process.env.QWENPAW_HOST ?? "127.0.0.1";
  const port = opts.port ?? Number(process.env.QWENPAW_PORT ?? 8088);
  const health = createHealthState(opts.listLoadedAgents);
  const staticDir =
    opts.staticDir ??
    process.env.QWENPAW_CONSOLE_STATIC_DIR ??
    defaultStaticDir();
  const workingDir = resolveWorkingDir();
  const secretDir = resolveSecretDir(workingDir);
  const readJsonSync = (path: string): Record<string, unknown> => {
    try {
      if (!existsSync(path)) return {};
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      return typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  };
  const backupManager = new BackupManager({
    workingDir,
    backupDir: resolveBackupDir(workingDir),
    secretDir,
    skillPoolDir: join(workingDir, "skill_pool"),
    version: serverVersion(),
    onSecretsCommitted: () => secretStore.reloadMasterKeyFromDisk(),
  });
  try {
    const lock = backupManager.processLock;
    lock.acquire();
    try {
      recoverRestore(workingDir);
      cleanupStaleRestoreArtifacts(secretDir);
      cleanupStaleRestoreArtifacts(join(workingDir, "skill_pool"));
      const rootDoc = readJsonSync(configPath(workingDir));
      const profiles = (rootDoc.agents as Record<string, unknown> | undefined)
        ?.profiles as Record<string, { workspace_dir?: string }> | undefined;
      for (const ref of Object.values(profiles ?? {})) {
        if (typeof ref.workspace_dir === "string" && ref.workspace_dir) {
          cleanupStaleRestoreArtifacts(expandHomePath(ref.workspace_dir));
        }
      }
    } finally {
      lock.release();
    }
  } catch (error) {
    throw new Error("Startup restore recovery failed", { cause: error });
  }
  // A fresh install's default workspace has never been seeded
  // (seeding otherwise happens only at agent creation): the first
  // Files/Heartbeat page load 404s on the missing directory and
  // HEARTBEAT.md. Seed templates when the workspace is brand new;
  // existing workspaces keep their files untouched.
  try {
    const rootDoc = readJsonSync(configPath(workingDir));
    const agentsDoc = rootDoc.agents as Record<string, unknown> | undefined;
    const profiles = agentsDoc?.profiles as
      Record<string, { workspace_dir?: string; language?: string }> | undefined;
    const rootLanguage =
      typeof agentsDoc?.language === "string" ? agentsDoc.language : "en";
    for (const ref of Object.values(profiles ?? {})) {
      if (typeof ref.workspace_dir !== "string" || !ref.workspace_dir) continue;
      const workspaceDir = expandHomePath(ref.workspace_dir);
      const fresh =
        !existsSync(workspaceDir) ||
        (!existsSync(join(workspaceDir, "agent.json")) &&
          !readdirSync(workspaceDir).some((n) => n.endsWith(".md")));
      if (fresh) {
        copyWorkspaceMdFiles(ref.language ?? rootLanguage, workspaceDir);
      }
    }
  } catch (exc) {
    console.warn(
      `workspace template seeding failed: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
  const secretStore = new SecretStore(secretDir);
  const envStore = new EnvStore(workingDir, secretStore, secretDir);
  envStore.loadIntoEnviron();
  const authStore = new AuthStore(secretDir, secretStore);
  authStore.autoRegisterFromEnv();
  const rateLimiter = new LoginRateLimiter();
  const avatarStore = new AvatarStore(
    join(workingDir, "profile", "avatars.sqlite3"),
  );
  const tokenUsageStore = new TokenUsageStore(tokenUsagePath(workingDir));
  const trackers = new Map<string, TaskTracker>();
  const taskTrackerFor = (agentId: string): TaskTracker => {
    let tracker = trackers.get(agentId);
    if (!tracker) {
      tracker = new TaskTracker();
      trackers.set(agentId, tracker);
    }
    return tracker;
  };
  const terminalManager = new TerminalManager();
  const providerStore = new ProviderStore(secretDir, secretStore);
  const cronManagers = new Map<string, CronManager>();
  const inboxTraceStore = new InboxTraceStore(join(workingDir, "inbox_traces"));
  const notificationStore = new NotificationStore();
  const inboxStore = InboxStore.atWorkingDir(workingDir, notificationStore);
  const mailAccessControlAgents = (): Array<{
    agentId: string;
    workspaceDir: string;
  }> => {
    const rootDoc = readJsonSync(configPath(workingDir));
    const profiles = (rootDoc.agents as Record<string, unknown> | undefined)
      ?.profiles as
      Record<string, { workspace_dir?: string; enabled?: boolean }> | undefined;
    const out: Array<{ agentId: string; workspaceDir: string }> = [];
    for (const [agentId, profile] of Object.entries(profiles ?? {})) {
      if (profile.enabled === false) continue;
      if (typeof profile.workspace_dir !== "string" || !profile.workspace_dir)
        continue;
      const workspaceDir = expandHomePath(profile.workspace_dir);
      const agentDoc = readJsonSync(join(workspaceDir, "agent.json"));
      const mail = agentDoc["mail"] as Record<string, unknown> | undefined;
      const push = mail?.["push"] as Record<string, unknown> | undefined;
      if (!push) continue;
      const mode = typeof push["mode"] === "string" ? push["mode"] : "off";
      const aclEnabled = push["access_control_enabled"] === true;
      if (mode !== "off" && aclEnabled) out.push({ agentId, workspaceDir });
    }
    return out;
  };
  const mailStoreForAgent = (agentId: string) => {
    const rootDoc = readJsonSync(configPath(workingDir));
    const profiles = (rootDoc.agents as Record<string, unknown> | undefined)
      ?.profiles as Record<string, { workspace_dir?: string }> | undefined;
    const wsRaw = profiles?.[agentId]?.workspace_dir;
    if (!wsRaw) return null;
    return getMailAccessControlStore(expandHomePath(wsRaw));
  };
  // Per-agent mail monitors: created and started lazily, seeded with
  // CONTACTS.md / MAIL_TRIAGE.md, credential hydrated from the
  // encrypted per-workspace store (skipped when decryption yields
  // a ciphertext token).
  const mailMonitors = new Map<string, MailMonitorService>();
  const mailCredentialFor = (
    workspaceDir: string,
    profile: Record<string, unknown>,
  ): { name: string; domain: string; provider: string; authCode: string } => {
    const mail = profile["mail"] as Record<string, unknown> | undefined;
    const cred = (mail?.["credential"] ?? {}) as Record<string, unknown>;
    const name = typeof cred["name"] === "string" ? cred["name"] : "";
    const domain =
      typeof cred["domain"] === "string" ? cred["domain"] : "163.com";
    const provider =
      typeof cred["provider"] === "string" ? cred["provider"] : "";
    let authCode =
      typeof cred["auth_code"] === "string" ? cred["auth_code"] : "";
    try {
      const store = new CredentialStore(
        join(workspaceDir, "credentials.yaml"),
        secretStore,
      );
      const record = store.getOptional("mail/qwenpawmail");
      if (record !== null) {
        const pub = record.public as Record<string, unknown>;
        const identityMatches =
          (pub["is_new_account"] === true) ===
            (mail?.["is_new_account"] === true) &&
          String(pub["name"] ?? "") === name.trim().toLowerCase() &&
          String(pub["domain"] ?? "") === domain.trim().toLowerCase() &&
          String(pub["provider"] ?? "") === provider.trim().toLowerCase();
        if (identityMatches) {
          for (const field of ["auth_code", "password", "phone_number"]) {
            const value = record.secrets[field];
            if (
              typeof value === "string" &&
              value &&
              !secretStore.isEncrypted(value)
            ) {
              if (field === "auth_code") authCode = value;
            }
          }
        }
      }
    } catch (err) {
      console.warn(
        `mail credential hydration failed for ${workspaceDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { name, domain, provider, authCode };
  };
  const mailMonitorFor = (
    agentId: string,
    workspaceDir: string,
    profile: Record<string, unknown>,
  ): MailMonitorService | null => {
    const existing = mailMonitors.get(agentId);
    if (existing !== undefined) return existing;
    const mail = profile["mail"] as Record<string, unknown> | undefined;
    if (mail === undefined) return null;
    const push = parsePushConfig(mail["push"]);
    const credential = mailCredentialFor(workspaceDir, profile);
    if (
      !mailMonitorEligible({
        backend:
          typeof profile["backend"] === "string"
            ? profile["backend"]
            : "qwenpaw",
        isNewAccount: mail["is_new_account"] === true,
        credentialName: credential.name,
        authCode: credential.authCode,
        pushMode: push.mode,
      })
    ) {
      return null;
    }
    const language =
      typeof profile["language"] === "string" ? profile["language"] : "en";
    ensureWorkspaceMdFile(workspaceDir, language, "CONTACTS.md");
    ensureWorkspaceMdFile(workspaceDir, language, "MAIL_TRIAGE.md");
    const monitor = new MailMonitorService({
      agentId,
      workspaceDir,
      credential,
      push,
      aclStore: getMailAccessControlStore(workspaceDir),
      appendInboxEvent: async (args) => {
        await inboxStore.appendEvent({
          agentId,
          sourceType: "mail",
          sourceId: "_mail_monitor",
          eventType: args.eventType,
          status: args.status,
          severity: args.severity,
          title: args.title,
          body: args.body,
          payload: args.payload,
        });
      },
      streamQuery: (req) =>
        streamQueryFor(agentId, workspaceDir).streamQuery(
          req as Parameters<
            ReturnType<typeof streamQueryFor>["streamQuery"]
          >[0],
        ),
      readSessionDelta: async () => {
        const snapshot = transcriptCatalogFor(
          agentId,
          workspaceDir,
        ).readRuntimeState({
          session_id: "main",
          user_id: "main",
          channel: "console",
        });
        const inner = snapshot?.state["state"] as
          Record<string, unknown> | undefined;
        const raw = inner?.["context"];
        if (!Array.isArray(raw)) return [];
        return raw.filter(
          (m): m is Record<string, unknown> =>
            typeof m === "object" && m !== null && !Array.isArray(m),
        );
      },
    });
    mailMonitors.set(agentId, monitor);
    void monitor.start().catch((err) => {
      console.warn(
        `mail monitor start failed for agent ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return monitor;
  };
  const mailMonitorById = (agentId: string): MailMonitorService | null =>
    mailMonitors.get(agentId) ?? null;
  const appendInbox = (event: {
    agentId: string | null;
    sourceType: string;
    sourceId: string;
    eventType: string;
    status: string;
    severity?: string;
    title: string;
    body: string;
    payload?: Record<string, unknown>;
  }): void => {
    void inboxStore
      .appendEvent({
        agentId: event.agentId,
        sourceType: event.sourceType,
        sourceId: event.sourceId,
        eventType: event.eventType,
        status: event.status,
        severity: event.severity,
        title: event.title,
        body: event.body,
        payload: event.payload,
      })
      .catch((exc) => {
        console.warn(
          `inbox append failed: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      });
  };
  const cronExecutors = new Map<string, CronExecutor>();
  const readLastDispatchState = (
    workspaceDir: string,
  ): { channel: string; user_id: string; session_id: string } | null => {
    try {
      const path = join(workspaceDir, "state", "last_dispatch.json");
      if (!existsSync(path)) return null;
      const doc = JSON.parse(readFileSync(path, "utf8")) as Record<
        string,
        unknown
      >;
      return {
        channel: typeof doc.channel === "string" ? doc.channel : "",
        user_id: typeof doc.user_id === "string" ? doc.user_id : "",
        session_id: typeof doc.session_id === "string" ? doc.session_id : "",
      };
    } catch {
      return null;
    }
  };
  const cronExecutorFor = (
    agentId: string,
    workspaceDir: string,
  ): CronExecutor => {
    let executor = cronExecutors.get(agentId);
    if (!executor) {
      executor = new CronExecutor({
        agentId,
        traceStore: inboxTraceStore,
        channelSender: channelManagerFor(
          agentId,
          workspaceDir,
        ) as unknown as ConstructorParameters<
          typeof CronExecutor
        >[0]["channelSender"],
        providerLookup: (providerId) =>
          providerStore.getById(providerId) as unknown as {
            models?: Array<{ id: string }>;
          } | null,
        streamQuery: (req) =>
          streamQueryFor(agentId, workspaceDir).streamQuery(
            req as Parameters<
              ReturnType<typeof streamQueryFor>["streamQuery"]
            >[0],
          ),
      });
      cronExecutors.set(agentId, executor);
    }
    return executor;
  };
  // ProviderManager seam for /model: adapt ProviderStore records to
  // the handler's ProviderLike/ProviderInfoLike shapes.
  const providerManagerAdapter = {
    getActiveModel: () => providerStore.loadActiveModel(),
    getProvider: (providerId: string) => {
      const key = normalizeProviderId(providerId);
      const stored = providerStore.getById(providerId);
      const preset = BUILTIN_PROVIDERS.find(
        (p) => normalizeProviderId(p.id) === key,
      );
      if (!stored && !preset) return null;
      const models = [
        ...(((stored?.["models"] as unknown[] | undefined) ??
          preset?.models ??
          []) as Array<Record<string, unknown>>),
        ...(((stored?.["extra_models"] as unknown[] | undefined) ??
          []) as Array<Record<string, unknown>>),
      ];
      const byId = new Map(
        models.map((m) => [String(m["id"] ?? ""), m] as const),
      );
      return {
        enabled: stored?.["enabled"] !== false,
        name: String(stored?.["name"] ?? preset?.name ?? providerId),
        base_url:
          typeof stored?.["base_url"] === "string"
            ? (stored["base_url"] as string)
            : (preset?.baseUrl ?? null),
        hasModel: (modelId: string) => byId.has(modelId),
        validateChatModel: (modelId: string) => {
          if (!byId.has(modelId)) {
            throw new Error(
              `Model \`${modelId}\` not found in provider \`${providerId}\`.`,
            );
          }
        },
        allModels: () =>
          models as unknown as Array<{
            id: string;
            name?: string | null;
            model_type?: string;
          }>,
      };
    },
    listProviderInfo: async () => {
      const byId = new Map<string, Record<string, unknown>>();
      for (const preset of BUILTIN_PROVIDERS) {
        byId.set(normalizeProviderId(preset.id), {
          ...(providerInfo(preset) as Record<string, unknown>),
        });
      }
      for (const rec of providerStore.loadAll()) {
        const key = normalizeProviderId(rec.id);
        const base = byId.get(key) ?? {};
        byId.set(key, {
          ...base,
          id: rec.id,
          name: String(rec["name"] ?? base["name"] ?? rec.id),
          api_key: typeof rec["api_key"] === "string" ? rec["api_key"] : "",
          require_api_key:
            typeof rec["require_api_key"] === "boolean"
              ? rec["require_api_key"]
              : (base["require_api_key"] ?? true),
          models: rec["models"] ?? base["models"] ?? [],
          extra_models: rec["extra_models"] ?? [],
        });
      }
      return [...byId.values()] as unknown as Array<{
        id: string;
        name: string;
        require_api_key?: boolean;
        api_key?: string | null;
        models: Array<{ id: string; model_type?: string }>;
        extra_models: Array<{ id: string }>;
      }>;
    },
  };
  const updateAgentConfig = async (
    agentId: string,
    mutate: (persisted: AgentConfigLike) => void,
  ): Promise<void> => {
    const rootDoc = readJsonSync(configPath(workingDir));
    const agents = rootDoc["agents"] as Record<string, unknown> | undefined;
    const profiles = agents?.["profiles"] as
      Record<string, Record<string, unknown>> | undefined;
    const ref = profiles?.[agentId];
    const wsRaw = ref?.["workspace_dir"];
    if (typeof wsRaw !== "string" || !wsRaw) {
      throw new Error(`Agent '${agentId}' not found`);
    }
    const path = join(expandHomePath(wsRaw), "agent.json");
    const doc = readJsonSync(path);
    if (typeof doc["id"] !== "string") doc["id"] = agentId;
    mutate(doc as AgentConfigLike);
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
  };
  // Per-agent mode registries: built-in modes register once;
  // custom loop modes load from the saved
  // profile. The same instance backs slash dispatch, builder tool /
  // prompt resolution, and stop handlers for the agent.
  // Per-agent memory managers: one cached instance per agent,
  // started at boot or on first use. Unknown non-default backends fall
  // back to remelight with a warning; a missing remelight backend
  // fails explicitly.
  const closingMemory = new Map<string, Promise<void>>();
  const memoryManagers = new Map<string, Promise<BaseMemoryManager>>();
  const memoryManagerReady = new Map<string, BaseMemoryManager>();
  const memoryManagerFor = async (
    agentId: string,
    workspaceDir: string,
    profile: Record<string, unknown>,
  ): Promise<BaseMemoryManager> => {
    const existing = memoryManagers.get(agentId);
    if (existing !== undefined) return existing;
    const light = resolveLightContextConfig(profile);
    const configured = resolveMemoryBackend(profile);
    const resolvedProfile =
      configured === "none"
        ? profile
        : memoryProfile(workingDir, agentId, profile);
    const settings = resolveReMeLightSettings(resolvedProfile);
    const tz = readJsonSync(configPath(workingDir)).user_timezone;
    const saved = asRecord(asRecord(profile.running).reme_light_memory_config);
    let backend = configured;
    const deps = {
      agentId,
      workspaceDir,
      profile: resolvedProfile,
      timezone: typeof tz === "string" ? tz : "UTC",
      scheduled: true,
      notify: (action: string, body: string, failed = false) => {
        if (
          (saved[action + "_inbox_push_enabled"] ??
            saved.inbox_push_enabled ??
            true) === true
        )
          appendInbox({
            agentId,
            sourceType: "memory",
            sourceId: action,
            eventType: action,
            status: failed ? "failed" : "success",
            title: action,
            body: body.slice(0, 4000),
          });
      },
      summarize: async ([system, ...messages]: Msg[]) => {
        const primary = selectPrimaryModel(profile.active_model, {
          defaultModel: providerStore.loadActiveModel(),
        });
        const model = settings.memoryModel?.model || primary?.model;
        const provider =
          settings.memoryModel?.provider_id || primary?.provider_id;
        const record = providerStore.loadAll().find((r) => r.id === provider);
        if (!record || !model) throw Error("Memory model is not configured");
        const info = providerStore.getModelInfo(record, model);
        if (!(info?.supports_image ?? info?.supports_multimodal))
          for (const message of messages)
            message.content = message.content.filter(
              (block) => block.type !== "image",
            );
        try {
          const result = await collectChat(
            effectivePreset(record),
            String(record.api_key ?? ""),
            { model, system: system ? msgText(system) : "", messages },
            fetch,
            AbortSignal.timeout(90000),
          );
          return result.text.trim();
        } catch {
          throw Error("Memory model request failed");
        }
      },
      finishReindex: async (undo: boolean) => {
        const updated = await patchJson(
          join(workspaceDir, "agent.json"),
          profile,
          (current) => {
            const cfg = asRecord(
              asRecord(current.running).reme_light_memory_config,
            );
            if (
              !cfg.needs_reindex ||
              JSON.stringify(cfg.embedding_model_config) !==
                JSON.stringify(saved.embedding_model_config)
            )
              throw Error("Embedding configuration changed during rebuild");
            if (undo)
              cfg.embedding_model_config = cfg.pending_reindex_embedding_config;
            delete cfg.pending_reindex_embedding_config;
            cfg.needs_reindex = false;
            return current;
          },
        );
        wrappedOnAgentReload(agentId);
        return displaySettings(asRecord(updated.running))
          .embedding_model_config;
      },
      tokenEstimateDivisor: light.tokenCountEstimateDivisor,
    };
    const promise = (async () => {
      await closingMemory.get(agentId);
      let manager: BaseMemoryManager;
      try {
        manager = createMemoryManager({ backend, deps });
      } catch (err) {
        if (configured === "remelight") throw err;
        console.warn(
          `Configured memory backend '${configured}' is unavailable for agent '${agentId}'; using 'remelight' until the configured backend is available`,
        );
        backend = "remelight";
        manager = createMemoryManager({ backend, deps });
      }
      await manager.start();
      memoryManagerReady.set(agentId, manager);
      return manager;
    })();
    memoryManagers.set(agentId, promise);
    void promise.catch(() => {
      if (memoryManagers.get(agentId) === promise) {
        memoryManagers.delete(agentId);
      }
    });
    return promise;
  };
  const memoryManagerSync = (agentId: string): BaseMemoryManager | null =>
    memoryManagerReady.get(agentId) ?? null;
  const modePluginsCache = new Map<string, WorkspacePlugins>();
  const modesPluginsFor = (
    agentId: string,
    workspaceDir: string,
    profile: Record<string, unknown>,
  ): WorkspacePlugins => {
    let plugins = modePluginsCache.get(agentId);
    if (plugins) return plugins;
    plugins = new WorkspacePlugins();
    modePluginsCache.set(agentId, plugins);
    const workspace: ModeWorkspace = {
      plugins,
      config: { loopConfig: loopConfigFromProfile(profile) },
      agent_id: agentId,
      workspace_dir: workspaceDir,
    };
    plugins.registerMode(new DefaultMode(), workspace);
    plugins.registerMode(new CodingMode(), workspace);
    plugins.registerMode(new GoalMode(), workspace);
    loadCustomLoopModes(workspace, loopConfigFromProfile(profile).customModes);
    return plugins;
  };
  const reloadModePlugins = (agentId: string): void => {
    if (!modePluginsCache.has(agentId)) return;
    // Hot reload: drop the mode table and the cached stream query
    // so the persisted profile is re-read on next use.
    modePluginsCache.delete(agentId);
    streamQueries.delete(agentId);
  };
  // Standalone conversation-command deps: model resolution mirrors
  // AgentBuilder.buildModel; the memory manager seam stays null.
  const conversationDepsFor = (
    ctx: import("../runtime/hooks.ts").HookContext,
    agentId: string,
    workspaceDir: string,
    profile: Record<string, unknown>,
    contextGeneration = 0,
  ): ConversationDeps => {
    const light = resolveLightContextConfig(profile);
    const resolveSlot = () => {
      const request = ctx.request as Record<string, unknown>;
      const requestOverride = parseModelSlot(
        (request["request_context"] as Record<string, unknown> | undefined)?.[
          "model_slot_override"
        ] ?? request["model_slot_override"],
      );
      const slot = selectPrimaryModel(profile["active_model"], {
        requestModel: requestOverride,
        defaultModel: providerStore.loadActiveModel(),
      });
      if (!slot || !slot.provider_id || !slot.model) return null;
      const record = providerStore
        .loadAll()
        .find((r) => String(r.id) === slot.provider_id);
      if (!record) return null;
      const preset = effectivePreset(record);
      const apiKey = typeof record.api_key === "string" ? record.api_key : "";
      const kwargs =
        typeof record.generate_kwargs === "object" &&
        record.generate_kwargs !== null &&
        !Array.isArray(record.generate_kwargs)
          ? (record.generate_kwargs as Record<string, unknown>)
          : {};
      const temperature =
        typeof kwargs["temperature"] === "number"
          ? (kwargs["temperature"] as number)
          : undefined;
      const models = Array.isArray(record["models"]) ? record["models"] : [];
      const found =
        models.find(
          (m) =>
            typeof m === "object" &&
            m !== null &&
            String((m as Record<string, unknown>)["id"] ?? "") === slot.model,
        ) ?? preset.models.find((m) => m.id === slot.model);
      const maxInput = (found as Record<string, unknown> | undefined)?.[
        "max_input_length"
      ];
      const contextSize =
        typeof maxInput === "number" && maxInput > 0 ? maxInput : 128 * 1024;
      return { slot, preset, apiKey, temperature, contextSize };
    };
    const summarizeWith =
      (resolved: NonNullable<ReturnType<typeof resolveSlot>>) =>
      async (messages: import("../agentscope/message.ts").Msg[]) => {
        const [first, ...rest] = messages;
        const systemText =
          first?.role === "system"
            ? first.content
                .map((b) => (b.type === "text" ? b.text : ""))
                .join("")
            : undefined;
        const { text } = await collectChat(
          resolved.preset,
          resolved.apiKey,
          {
            model: resolved.slot.model,
            ...(systemText ? { system: systemText } : {}),
            messages: systemText ? rest : messages,
          },
          fetch,
          AbortSignal.timeout(180_000),
        );
        return text.trim() || null;
      };
    const offloaderFor = () => {
      const wantDialog =
        light.strategy !== "scroll" || light.scrollConfig.offloadDialog;
      if (!wantDialog) return null;
      return new QwenPawOffloader(
        join(workspaceDir, light.dialogPath),
        join(workspaceDir, light.pruning.toolResultsCache),
      );
    };
    const builderForPrompt = () =>
      new AgentBuilder({
        modelSource: providerStore,
        workingDir,
      });
    // Synchronous memory seam: kick off lazy start, then read the
    // ready cache. First-ever
    // command for an agent may still resolve null while start()
    // is in flight; by completion it is cached.
    void memoryManagerFor(agentId, workspaceDir, profile).catch(
      () => undefined,
    );
    const readyManager = memoryManagerSync(agentId);
    const scope = channelScope(
      String(ctx.request.channel ?? ""),
      String(ctx.request.user_id ?? ""),
      ctx.session_id,
    );
    const chats = chatsStoreFor(workspaceDir);
    const memorySeam =
      readyManager === null
        ? null
        : {
            enabled: readyManager.enabled,
            submitAutoMemory: (args: {
              messages: import("../agentscope/message.ts").Msg[];
              trigger: string;
              sessionId: string;
              replyId?: string;
              replyIds?: string[];
              memoryHint?: string;
            }) =>
              readyManager.submitAutoMemory({
                scope,
                messages: args.messages,
                trigger: args.trigger,
                sessionId: args.sessionId,
                ...(args.replyId !== undefined
                  ? { replyId: args.replyId }
                  : {}),
                ...(args.replyIds !== undefined
                  ? { replyIds: args.replyIds }
                  : {}),
                ...(args.memoryHint !== undefined
                  ? { memoryHint: args.memoryHint }
                  : {}),
              }),
            listAutoMemoryTasks: () =>
              scope ? [] : readyManager.listAutoMemoryTasks(),
            listActions: async () => {
              if (!(readyManager instanceof ReMeLightMemoryManager))
                return null;
              const actions = readyManager.listActions();
              return scope
                ? Object.fromEntries(
                    Object.entries(actions).filter(
                      ([name]) => name === "search" || name === "auto_memory",
                    ),
                  )
                : actions;
            },
            runAction: async (
              action: string,
              kwargs: Record<string, unknown>,
            ) => {
              if (!(readyManager instanceof ReMeLightMemoryManager)) {
                return null;
              }
              if (scope && action !== "search")
                return {
                  success: false,
                  answer: "Use Console for memory administration",
                };
              const result = await readyManager.runAction(
                action,
                kwargs,
                scope,
              );
              if (result === null) return null;
              return {
                success: result.success,
                answer: result.answer,
                ...(result.metadata ? { metadata: result.metadata } : {}),
              };
            },
          };
    const proactiveDeps = (agentIdForRun: string): ProactiveSessionDeps => ({
      isBusy: async () => {
        const query = streamQueries.get(agentIdForRun);
        for (const chat of chats.load().chats) {
          if (query?.isRunning(chat.session_id)) return true;
          if (consoleChatHub.isRunning(chat.id)) return true;
        }
        return false;
      },
      lastActivityMs: async () => {
        let latest: number | null = null;
        for (const chat of chats.load().chats) {
          const ms = Date.parse(chat.updated_at);
          if (Number.isFinite(ms)) {
            latest = latest === null ? ms : Math.max(latest, ms);
          }
        }
        return latest;
      },
      isLastMessageProactive: async () => {
        const all = chats.load().chats;
        if (all.length === 0) return false;
        let latest = all[0]!;
        for (const chat of all.slice(1)) {
          if (chat.updated_at > latest.updated_at) latest = chat;
        }
        const snapshot = transcriptCatalogFor(
          agentIdForRun,
          workspaceDir,
        ).readRuntimeState({
          session_id: latest.session_id,
          user_id: latest.user_id,
          channel: latest.channel,
        });
        const inner = snapshot?.state["state"] as
          Record<string, unknown> | undefined;
        const rawContext = inner?.["context"];
        if (!Array.isArray(rawContext) || rawContext.length === 0) {
          return false;
        }
        const lastMsg = rawContext[rawContext.length - 1] as
          Record<string, unknown> | undefined;
        const blocks = lastMsg?.["content"];
        if (!Array.isArray(blocks)) {
          return JSON.stringify(
            rawContext[rawContext.length - 1] ?? "",
          ).includes("[PROACTIVE]");
        }
        return blocks.some(
          (b) =>
            typeof b === "object" &&
            b !== null &&
            typeof (b as Record<string, unknown>)["text"] === "string" &&
            ((b as Record<string, unknown>)["text"] as string).includes(
              "[PROACTIVE]",
            ),
        );
      },
      buildMemoryContext: async () =>
        buildProactiveMemoryContext({
          chats: chats.load().chats.map((c) => ({
            session_id: c.session_id,
            user_id: c.user_id,
            channel: c.channel,
            updated_at: c.updated_at,
          })),
          readContext: ({ session_id, user_id, channel }) => {
            const snapshot = transcriptCatalogFor(
              agentIdForRun,
              workspaceDir,
            ).readRuntimeState({
              session_id,
              user_id,
              channel,
            });
            const inner = snapshot?.state["state"] as
              Record<string, unknown> | undefined;
            const raw = inner?.["context"];
            if (!Array.isArray(raw)) return [];
            return raw.filter(
              (m): m is import("../agentscope/message.ts").Msg =>
                typeof m === "object" &&
                m !== null &&
                typeof (m as Record<string, unknown>)["role"] === "string" &&
                Array.isArray((m as Record<string, unknown>)["content"]),
            );
          },
        }),
      runAgentTurn: async (prompt: string) => {
        const resolved = resolveSlot();
        if (resolved === null) {
          throw new Error("proactive agent has no configured model");
        }
        const current = readJsonSync(join(workspaceDir, "agent.json"));
        const security = (readJsonSync(configPath(workingDir)).security ??
          {}) as Record<string, unknown>;
        const settings = (current.tools ?? profile.tools ?? {}) as Record<
          string,
          unknown
        >;
        const policy = executionPolicy({
          agentId: agentIdForRun,
          workspace: workspaceDir,
          projectDirs: [],
          interactive: false,
          route: { session_id: "proactive_mode:" + agentIdForRun },
          level: current.approval_level ?? profile.approval_level,
          toolGuard: (security.tool_guard ?? {}) as Record<string, unknown>,
          fileGuard: (security.file_guard ?? {}) as Record<string, unknown>,
          sandboxRequired: isSandboxEnabled(security),
        });
        const toolkit = buildProactiveToolkit(
          listWorkspaceTools({
            registry: buildBuiltinToolRegistry(),
            hasAgentConfig: true,
            builtinToolsConfig: (settings.builtin_tools ?? {}) as Record<
              string,
              BuiltinToolConfigEntry
            >,
            wrapTool: policy.wrap,
          }),
        );
        const agent = new AgentLoop({
          preset: resolved.preset,
          apiKey: resolved.apiKey,
          model: resolved.slot.model,
          system: PROACTIVE_SYSTEM_PROMPT,
          toolCoordinator,
          toolkit,
          maxSteps: 50,
          sessionId: `proactive_mode:${agentIdForRun}`,
          agentId: agentIdForRun,
          ...(resolved.temperature !== undefined
            ? { temperature: resolved.temperature }
            : {}),
          context: {
            agentId: agentIdForRun,
            sessionId: `proactive_mode:${agentIdForRun}`,
            workspaceDir,
            workingDir,
            browserKernel,
            browserExecutablePath: browserKernelConfig.executablePath,
          },
          agentName: "ProactiveAssistant",
        });
        const textParts: string[] = [];
        for await (const ev of agent.replyStream([
          textMsg("user", prompt, "User"),
        ])) {
          if (ev.type === "TEXT_BLOCK_DELTA" && typeof ev.delta === "string") {
            textParts.push(ev.delta);
          }
        }
        return textParts.join("");
      },
      agentLanguage:
        typeof profile["language"] === "string"
          ? (profile["language"] as string)
          : "en",
      deliverViaHttp: (content: string) =>
        deliverProactiveViaHttp({
          workingDir,
          agentId: agentIdForRun,
          content,
        }),
    });
    return {
      profile,
      light,
      workspaceDir,
      sessionId: ctx.session_id,
      hookContext: ctx,
      modesForReset: () =>
        modesPluginsFor(agentId, workspaceDir, profile).modes,
      clearPendingGateState: () => {
        const agent = ctx.agent as { gatePendingStop?: unknown } | null;
        clearPendingGateState(
          agent !== null && typeof agent === "object"
            ? (agent as Parameters<typeof clearPendingGateState>[0])
            : null,
        );
      },
      offloader: offloaderFor(),
      memoryManager: memorySeam,
      buildStandaloneCompactor: async ({ state }) => {
        const resolved = resolveSlot();
        if (resolved === null) return null;
        const contextConfig = resolveContextConfig(light);
        const agent = new AgentLoop({
          preset: resolved.preset,
          apiKey: resolved.apiKey,
          model: resolved.slot.model,
          system: "",
          toolkit: new Toolkit(),
          sessionId: ctx.session_id,
          agentId,
          ...(resolved.temperature !== undefined
            ? { temperature: resolved.temperature }
            : {}),
          contextSize: resolved.contextSize,
          compactEnabled: light.compact.enabled,
          triggerRatio: contextConfig.triggerRatio,
          reserveRatio: contextConfig.reserveRatio,
          tokenEstimateDivisor: light.tokenCountEstimateDivisor,
          summarizeFn: summarizeWith(resolved),
          ...(offloaderFor() ? { offloader: offloaderFor()! } : {}),
          agentName: "compactor",
        });
        agent.state.context = [...state.context];
        agent.state.summary = state.summary;
        agent.state.middle_context = { ...state.middleContext };
        return agent;
      },
      buildScrollCompactor: async ({ state, scrollState, instructions }) => {
        const resolved = resolveSlot();
        if (resolved === null) return null;
        const request = ctx.request as Record<string, unknown>;
        const userId =
          (typeof request["user_id"] === "string" && request["user_id"]) ||
          ctx.session_id ||
          "local";
        const channel =
          typeof request["channel"] === "string" ? request["channel"] : "";
        const ephemeral = isEphemeralRequest(ctx);
        const dbPath = ephemeral
          ? join(workspaceDir, light.scrollConfig.dbFilename)
          : chatsStoreFor(workspaceDir).resolveSessionDatabasePath(
              ctx.session_id || "local",
              userId,
              channel,
            );
        if (!dbPath) return null;
        const history = new HistoryStore(dbPath);
        const generation = contextGeneration;
        const historySessionId =
          generation <= 0
            ? ctx.session_id || "local"
            : `${ctx.session_id}\u001fcontext:${generation}`;
        const dialogOffloader = light.scrollConfig.offloadDialog
          ? new QwenPawOffloader(
              join(workspaceDir, light.dialogPath),
              join(workspaceDir, light.pruning.toolResultsCache),
            )
          : null;
        const manager = new ScrollContextManager({
          history,
          sessionId: historySessionId,
          archiveSessionId: ctx.session_id || "local",
          agentId,
          ...(dialogOffloader
            ? {
                offloader: {
                  offloadContext: async (
                    _sid: string,
                    msgs: import("../agentscope/message.ts").Msg[],
                  ) => dialogOffloader.offloadContext(msgs),
                },
              }
            : {}),
          summaryTimeoutSeconds: light.scrollConfig.summaryTimeoutSeconds,
        });
        manager.loadState(scrollState ?? {});
        const contextConfig = resolveContextConfig(light);
        const agentLike = {
          state: { context: state.context },
          model: {
            contextSize: resolved.contextSize,
            modelKey: `${resolved.slot.provider_id}:${resolved.slot.model}`,
            chat: async ({
              messages,
            }: {
              messages: import("../agentscope/message.ts").Msg[];
            }) => (await summarizeWith(resolved)(messages)) ?? "",
          },
          contextConfig: {
            triggerRatio: contextConfig.triggerRatio,
            reserveRatio: contextConfig.reserveRatio,
          },
          language:
            typeof profile["language"] === "string"
              ? (profile["language"] as string)
              : "en",
        };
        return {
          run: async () => {
            await manager.compress(
              agentLike,
              {
                triggerRatio: 0,
                reserveRatio: contextConfig.reserveRatio,
              },
              instructions !== undefined ? { hint: instructions } : undefined,
            );
            state.context = [...agentLike.state.context];
          },
          close: () => manager.close(),
          get updatedScrollState() {
            return manager.toDict();
          },
          get indexText() {
            return manager.describeIndex();
          },
          get summaryText() {
            return manager.describeSummary();
          },
          get stats() {
            return { ...manager.lastCompress };
          },
        };
      },
      currentSystemPrompt: async () => {
        try {
          const rootDoc = readJsonSync(configPath(workingDir));
          const rootLanguage =
            typeof rootDoc["language"] === "string"
              ? (rootDoc["language"] as string)
              : null;
          const resolvedTurn = ctx.extras[PROJECT_DIRS_RESOLVED_KEY] as
            { primaryPath?: string } | undefined;
          const slot = selectPrimaryModel(profile["active_model"], {
            defaultModel: providerStore.loadActiveModel(),
          });
          return await builderForPrompt().buildPrompt(ctx, profile, {
            workspaceDir,
            language:
              typeof profile["language"] === "string"
                ? (profile["language"] as string)
                : (rootLanguage ?? "zh"),
            userTimezone:
              typeof rootDoc["user_timezone"] === "string"
                ? (rootDoc["user_timezone"] as string)
                : "UTC",
            activeModelName: slot?.model ?? null,
            projectDir: resolvedTurn?.primaryPath ?? null,
          });
        } catch (err) {
          console.warn(
            `rebuild system prompt failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return "";
        }
      },
      modelMaxInputLength: (p) => {
        const slot = parseModelSlot(p["active_model"]);
        const target = slot ?? providerStore.loadActiveModel() ?? undefined;
        if (!target) return 128 * 1024;
        const record = providerStore
          .loadAll()
          .find((r) => String(r.id) === target.provider_id);
        if (!record) return 128 * 1024;
        const preset = effectivePreset(record);
        const models = Array.isArray(record["models"]) ? record["models"] : [];
        const found =
          models.find(
            (m) =>
              typeof m === "object" &&
              m !== null &&
              String((m as Record<string, unknown>)["id"] ?? "") ===
                target.model,
          ) ?? preset.models.find((m) => m.id === target.model);
        const maxInput = (found as Record<string, unknown> | undefined)?.[
          "max_input_length"
        ];
        return typeof maxInput === "number" && maxInput > 0
          ? maxInput
          : 128 * 1024;
      },
      parseContinuationSummary: (block) =>
        ContinuationSummary.fromDict(block)?.render() ?? "",
      agentLanguage: () =>
        typeof profile["language"] === "string"
          ? (profile["language"] as string)
          : "en",
      enableProactive: (agentName: string, minutes: number) =>
        createProactiveSession(agentName, minutes, proactiveDeps(agentId)),
      disableProactive: (agentName: string) =>
        disableProactiveSession(agentName),
      remeActionAuthorizer: async (
        action: string,
        kwargs: Record<string, unknown>,
      ) => {
        const request = ctx.request as Record<string, unknown>;
        const sessionId = ctx.session_id || "";
        const rootSessionId = ctx.root_session_id || sessionId;
        const rootAgentId = ctx.root_agent_id || agentId;
        const userId =
          (typeof request["user_id"] === "string" && request["user_id"]) ||
          sessionId;
        const channelName =
          (typeof request["channel"] === "string" && request["channel"]) ||
          "console";
        const channelMeta =
          (request["channel_meta"] as Record<string, unknown> | undefined) ??
          (request["metadata"] as Record<string, unknown> | undefined) ??
          null;
        let argumentsText = JSON.stringify(kwargs);
        if (argumentsText.length > 2000) {
          argumentsText = argumentsText.slice(0, 1999) + "…";
        }
        argumentsText = argumentsText.replace(/`/g, "\\`");
        const service = getApprovalService();
        const timeoutSeconds = defaultApprovalTimeoutSeconds();
        const pending = await service.createPendingSummary({
          session_id: sessionId,
          root_session_id: rootSessionId,
          owner_agent_id: rootAgentId,
          user_id: userId,
          channel: channelName,
          agent_id: agentId,
          summary: {
            sourceType: "reme_action",
            name: `reme:${action}`,
            severity: "medium",
            resultSummary:
              `ReMe action \`${action}\` can consume model/network resources ` +
              `and write persistent memory.\n\nArguments: \`${argumentsText}\``,
            payload: { action },
          },
          timeout_seconds: timeoutSeconds,
          extra: {
            channel_meta: channelMeta,
            _channel_instance: null,
          },
          identity_policy: "exact_requester",
        });
        const actor = {
          sessionId,
          rootSessionId,
          userId,
          channel: channelName,
          agentId,
        };
        try {
          const decision = await service.waitForApproval(
            pending,
            timeoutSeconds,
          );
          return decision === "approved";
        } catch (err) {
          try {
            service.resolveRequest(pending.request_id, "denied", null, {
              actor,
            });
          } catch {
            // Pending may already be resolved; the denial stands.
          }
          throw err;
        }
      },
    };
  };
  const buildSlashCommands = (agentId: string): SlashCommandRegistry => {
    const controlRegistry = new ControlCommandRegistry();
    registerDefaultControlCommands(controlRegistry, [
      new ApprovalCommandHandler(),
      new ApproveCommandHandler(),
      new DenyCommandHandler(),
      new StopCommandHandler(),
      new ModelCommandHandler({
        manager: providerManagerAdapter,
        updateAgentConfig,
      }),
      new ShellLocalCommandHandler(),
      new SkillsCommandHandler(),
      new CheckpointCommandHandler(),
    ]);
    const slash = new SlashCommandRegistry();
    for (const spec of collectDaemonCommandSpecs({
      loadAgentConfig: (id) => {
        try {
          const rootDoc = readJsonSync(configPath(workingDir));
          const agents = rootDoc["agents"] as
            Record<string, unknown> | undefined;
          const profiles = agents?.["profiles"] as
            Record<string, Record<string, unknown>> | undefined;
          const wsRaw = profiles?.[id]?.["workspace_dir"];
          if (typeof wsRaw !== "string") return null;
          const doc = readJsonSync(join(expandHomePath(wsRaw), "agent.json"));
          return typeof doc["name"] === "string" ? { name: doc["name"] } : null;
        } catch {
          return null;
        }
      },
    })) {
      slash.register(spec);
    }
    for (const spec of collectControlCommandSpecs(controlRegistry)) {
      slash.register(spec);
    }
    // Mode-owned slash commands (/goal, custom loop commands, /mode).
    try {
      const rootDoc = readJsonSync(configPath(workingDir));
      const agents = rootDoc["agents"] as Record<string, unknown> | undefined;
      const profiles = agents?.["profiles"] as
        Record<string, Record<string, unknown>> | undefined;
      const wsRaw = profiles?.[agentId]?.["workspace_dir"];
      const wsDir = typeof wsRaw === "string" ? expandHomePath(wsRaw) : "";
      const doc =
        wsDir !== ""
          ? (readJsonSync(join(wsDir, "agent.json")) as Record<string, unknown>)
          : { id: agentId };
      const plugins = modesPluginsFor(agentId, wsDir, doc);
      for (const spec of plugins.slashCommandRegistry.specs()) {
        if (!slash.names().includes(spec.name.toLowerCase())) {
          slash.register(spec);
        }
      }
    } catch (err) {
      console.warn(
        `mode slash commands unavailable for agent ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // Conversation commands (/compact, /new, ...) and the
    // /<skill> fallback. Memory manager stays unwired until the
    // ReMe slice lands; those commands report disabled.
    for (const spec of collectConversationCommandSpecs({
      catalogFor: (aid, wsDir) => transcriptCatalogFor(aid, wsDir),
      loadProfile: (_aid, wsDir) => readJsonSync(join(wsDir, "agent.json")),
      buildDeps: ({
        ctx,
        agentId: aid,
        workspaceDir,
        profile,
        contextGeneration,
      }) =>
        conversationDepsFor(ctx, aid, workspaceDir, profile, contextGeneration),
    })) {
      if (!slash.names().includes(spec.name.toLowerCase())) {
        slash.register(spec);
      }
    }
    slash.registerFallback(makeSkillFallbackHandler());
    return slash;
  };
  const cronManagerFor = (
    agentId: string,
    workspaceDir: string,
  ): CronManager => {
    let mgr = cronManagers.get(agentId);
    if (!mgr) {
      const rootDoc = readJsonSync(configPath(workingDir));
      const tzRaw = rootDoc.user_timezone;
      const timezone = typeof tzRaw === "string" && tzRaw ? tzRaw : "UTC";
      mgr = new CronManager({
        workspaceDir,
        agentId,
        timezone,
        onInboxEvent: appendInbox,
        executeJob: async (ctx) => {
          const result = await cronExecutorFor(agentId, workspaceDir).execute(
            ctx.job,
            { signal: ctx.signal },
          );
          return {
            delivery_status: result.delivery_status,
            ...(result.delivery_error !== null
              ? { delivery_error: result.delivery_error }
              : {}),
          };
        },
        runHeartbeat: async (heartbeatAgentId) => {
          try {
            await runHeartbeatOnce({
              agentId: heartbeatAgentId,
              workspaceDir,
              timezone,
              heartbeatConfig: () =>
                readHeartbeat(readJsonSync(join(workspaceDir, "agent.json"))),
              traceStore: inboxTraceStore,
              channelSender: channelManagerFor(
                heartbeatAgentId,
                workspaceDir,
              ) as unknown as NonNullable<HeartbeatRunnerDeps["channelSender"]>,
              lastDispatch: () => readLastDispatchState(workspaceDir),
              onInboxEvent: appendInbox,
              streamQuery: (req) =>
                streamQueryFor(heartbeatAgentId, workspaceDir).streamQuery(
                  req as Parameters<
                    ReturnType<typeof streamQueryFor>["streamQuery"]
                  >[0],
                ),
            });
          } catch (exc) {
            // Log, never crash the tick.
            console.warn(
              `heartbeat run failed for agent ${heartbeatAgentId}: ${exc instanceof Error ? exc.message : String(exc)}`,
            );
          }
        },
        heartbeatConfig: () => {
          const values = readHeartbeat(
            readJsonSync(join(workspaceDir, "agent.json")),
          );
          return {
            enabled: values.enabled,
            every: values.every,
            timeoutSeconds: values.timeoutSeconds,
            target: values.target,
            activeHours: values.activeHours,
          };
        },
      });
      cronManagers.set(agentId, mgr);
      mgr.start();
    }
    return mgr;
  };
  const checkpointServices = new Map<string, CheckpointService>();
  const checkpointServiceFor = (
    agentId: string,
    workspaceDir: string,
  ): CheckpointService => {
    let service = checkpointServices.get(agentId);
    if (!service) {
      service = new CheckpointService({ workspaceDir });
      checkpointServices.set(agentId, service);
    }
    return service;
  };
  const mcpServices = new Map<string, McpConfigService>();
  const mcpServiceFor = (
    agentId: string,
    workspaceDir: string,
  ): McpConfigService => {
    let service = mcpServices.get(agentId);
    if (!service) {
      service = createMcpConfigService(workspaceDir, secretStore, {
        reloadDriver: () => wrappedOnAgentReload(agentId),
      });
      mcpServices.set(agentId, service);
    }
    return service;
  };
  const oauthBridge = new McpOAuthBridge();
  const channelManagers = new Map<string, ChannelManager>();
  const readAgentChannels = (
    workspaceDir: string,
  ): Record<string, Record<string, unknown>> => {
    const doc = readJsonSync(join(workspaceDir, "agent.json"));
    const channels = doc.channels;
    if (
      typeof channels !== "object" ||
      channels === null ||
      Array.isArray(channels)
    ) {
      return {};
    }
    const out: Record<string, Record<string, unknown>> = {};
    for (const [key, value] of Object.entries(
      channels as Record<string, unknown>,
    )) {
      if (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value)
      ) {
        out[key] = value as Record<string, unknown>;
      }
    }
    return out;
  };
  const channelManagerFor = (
    agentId: string,
    workspaceDir: string,
  ): ChannelManager => {
    let mgr = channelManagers.get(agentId);
    if (!mgr) {
      mgr = new ChannelManager({
        workspaceDir,
        loadConfigs: async () => readAgentChannels(workspaceDir),
        consolePushAppend: (sessionId, text) => {
          consolePushStore.append(sessionId, text);
        },
      });
      channelManagers.set(agentId, mgr);
      mgr.setDispatchHandler(async ({ channel, event, sessionId, reply }) => {
        await dispatchChannelEvent(
          agentId,
          workspaceDir,
          channel,
          event,
          sessionId,
          reply,
        );
      });
      void mgr.startAll().catch((exc) => {
        console.warn(
          `Channel manager start failed for agent ${agentId} (${exc instanceof Error ? exc.name : typeof exc})`,
        );
      });
    }
    return mgr;
  };
  const transcriptCatalogs = new Map<string, TranscriptCatalog>();
  const transcriptCatalogFor = (
    agentId: string,
    workspaceDir: string,
  ): TranscriptCatalog => {
    let catalog = transcriptCatalogs.get(agentId);
    if (!catalog) {
      catalog = new TranscriptCatalog(workspaceDir);
      transcriptCatalogs.set(agentId, catalog);
    }
    return catalog;
  };
  const chatsStores = new Map<string, ChatsStore>();
  const chatsStoreFor = (workspaceDir: string): ChatsStore => {
    let store = chatsStores.get(workspaceDir);
    if (!store) {
      store = new ChatsStore(workspaceDir);
      chatsStores.set(workspaceDir, store);
    }
    return store;
  };
  const steerRegistry = new SteerRegistry();
  // Process-wide tool coordinator: offload policy loaded from
  // settings.json.
  const toolCoordinator = new ToolCoordinator({
    offloadOnDeadline: (() => {
      try {
        const doc = readJsonSync(settingsPath(workingDir));
        return doc["offload_policy"] === "offload";
      } catch {
        return false;
      }
    })(),
  });
  const consoleChatHub = new ConsoleRunHub();
  const browserKernelConfig = ((): BrowserKernelConfig & {
    executablePath: string | null;
  } => {
    const fallback: BrowserKernelConfig & { executablePath: string | null } = {
      idleTtlSeconds: 600,
      sessionIdleTtlSeconds: 900,
      execTimeoutSeconds: 120,
      executablePath: null,
    };
    try {
      const rootDoc = readJsonSync(configPath(workingDir));
      const browser = rootDoc["browser"] as Record<string, unknown> | undefined;
      if (browser === undefined) return fallback;
      const num = (key: string, current: number): number =>
        typeof browser[key] === "number" && (browser[key] as number) > 0
          ? (browser[key] as number)
          : current;
      return {
        idleTtlSeconds: num("idle_ttl_seconds", fallback.idleTtlSeconds),
        sessionIdleTtlSeconds: num(
          "session_idle_ttl_seconds",
          fallback.sessionIdleTtlSeconds,
        ),
        execTimeoutSeconds: num(
          "exec_timeout_seconds",
          fallback.execTimeoutSeconds,
        ),
        executablePath:
          typeof browser["executable_path"] === "string"
            ? (browser["executable_path"] as string)
            : null,
      };
    } catch {
      return fallback;
    }
  })();
  const browserKernel = new BrowserKernel(browserKernelConfig);
  const qrcodeSessions = new ChannelQRCodeSessions({
    workingDir,
    authStore,
    validateConfig: (channelKey, config) =>
      validateBuiltinChannelConfig(channelKey as BuiltinChannelKey, config),
  });
  const closeMemory = (id: string) => {
    const active = memoryManagers.get(id);
    if (!active) return closingMemory.get(id);
    memoryManagers.delete(id);
    memoryManagerReady.delete(id);
    const done = active
      .then(async (manager) => {
        if (memoryManagerReady.get(id) === manager)
          memoryManagerReady.delete(id);
        await manager.close();
      })
      .catch(() => console.error("Memory shutdown failed for " + id));
    closingMemory.set(id, done);
    return done;
  };
  const closeBackground = async (): Promise<void> => {
    await Promise.all(
      [...mcpServices.values()].map((service) => service.close()),
    );
    await Promise.all(
      [...new Set([...memoryManagers.keys(), ...closingMemory.keys()])].map(
        closeMemory,
      ),
    );
    const monitors = [...mailMonitors.values()];
    mailMonitors.clear();
    await Promise.allSettled(monitors.map((m) => m.stop()));
    await browserKernel.discardAllWorkers().catch(() => undefined);
    await qrcodeSessions.aclose().catch(() => undefined);
  };
  const consoleTaskStore = new BackgroundTaskStore(workingDir);
  const consoleTaskRuntime = new TaskRuntimeRegistry();
  void consoleTaskStore
    .reconcileRunning()
    .then((count) => {
      if (count > 0) {
        console.warn(
          `Reconciled ${count} orphaned background task(s) from a previous process`,
        );
      }
    })
    .catch(() => undefined);
  const taskPurgeTimer = setInterval(() => {
    void consoleTaskStore.purgeExpired().catch(() => undefined);
  }, 3600_000);
  taskPurgeTimer.unref?.();
  const streamQueries = new Map<string, WorkspaceStreamQuery>();
  const streamQueryFor = (
    agentId: string,
    workspaceDir: string,
  ): WorkspaceStreamQuery => {
    let query = streamQueries.get(agentId);
    if (!query) {
      const hooks = new HookRegistry();
      hooks.register(
        new SessionLoadHook({
          loader: transcriptSessionStateLoader(
            transcriptCatalogFor(agentId, workspaceDir),
          ),
        }),
      );
      hooks.register(new SessionSaveHook({}));
      hooks.register(
        new ContextVarsSetupHook({
          loadAgentContext: async (agentId) => {
            const loaded = await loadAgentProfile(workingDir, agentId);
            if (!loaded) return null;
            const profile = loaded.profile as Record<string, unknown>;
            const running =
              typeof profile["running"] === "object" &&
              profile["running"] !== null
                ? (profile["running"] as Record<string, unknown>)
                : {};
            const lcc =
              typeof running["light_context_config"] === "object" &&
              running["light_context_config"] !== null
                ? (running["light_context_config"] as Record<string, unknown>)
                : {};
            const pruningCfg =
              typeof lcc["tool_result_pruning_config"] === "object" &&
              lcc["tool_result_pruning_config"] !== null
                ? (lcc["tool_result_pruning_config"] as Record<string, unknown>)
                : {};
            const recentMaxBytes = pruningCfg["pruning_recent_msg_max_bytes"];
            const shellTimeout = running["shell_command_timeout"];
            const shellExecutable = running["shell_command_executable"];
            return {
              projectDir:
                typeof profile["project_dir"] === "string"
                  ? (profile["project_dir"] as string)
                  : null,
              projectDirs: profile["project_dirs"],
              recentMaxBytes:
                typeof recentMaxBytes === "number" ? recentMaxBytes : null,
              shellCommandTimeout:
                typeof shellTimeout === "number" ||
                typeof shellTimeout === "string"
                  ? shellTimeout
                  : null,
              shellCommandExecutable:
                typeof shellExecutable === "string" && shellExecutable
                  ? shellExecutable
                  : null,
            };
          },
          resolveForkProjectDir: (raw, wsDir, allowedDirs) =>
            resolveAllowedForkProjectDir(typeof raw === "string" ? raw : null, {
              workspaceDir: wsDir,
              projectDirs: allowedDirs,
            }),
          sessionProjectDirs: async ({ sessionId, channel, userId }) => {
            try {
              const chat = chatsStoreFor(workspaceDir).getChatBySession(
                sessionId,
                userId ?? "",
                channel,
              );
              if (!chat) return null;
              return sessionProjectDirsRawFromMeta(chat.meta);
            } catch (exc) {
              throw new SessionProjectDirsUnavailable(
                `could not read project dirs for session ${sessionId}: ${exc instanceof Error ? exc.message : String(exc)}`,
              );
            }
          },
        }),
      );
      hooks.register(new CronContextHook());
      hooks.register(new CheckpointQueryGateHook());
      hooks.register(new AgentContextVarsSetupHook());
      hooks.register(
        new MediaProcessHook({
          process: async (msgs) => {
            const loaded = await loadAgentProfile(workingDir, agentId).catch(
              () => null,
            );
            const profile = (loaded?.profile ?? {}) as Record<string, unknown>;
            const running =
              typeof profile["running"] === "object" &&
              profile["running"] !== null
                ? (profile["running"] as Record<string, unknown>)
                : {};
            await processFileAndMediaBlocksInMessage(
              msgs as Array<import("../agentscope/message.ts").Msg>,
              {
                downloadDir: join(workspaceDir, "downloads"),
                language:
                  typeof profile["language"] === "string"
                    ? (profile["language"] as string)
                    : "zh",
                audioMode:
                  typeof running["audio_mode"] === "string"
                    ? (running["audio_mode"] as string)
                    : "auto",
              },
            );
          },
        }),
      );
      hooks.register(new CronMemoryIsolateHook());
      hooks.register(
        new SkillEnvHook({
          applySkillEnvOverrides: (workspaceDir, channel) => {
            const session = acquireSkillConfigEnvOverrides(
              workspaceDir || workingDir,
              channel,
            );
            return { exit: () => session.release() };
          },
        }),
      );
      hooks.register(new CronMemoryRestoreHook());
      hooks.register(new CheckpointAutoSnapshotHook());
      hooks.register(new ErrorNormalizeHook());
      hooks.register(
        new CancelCleanupHook({
          cancelApprovals: (rootSessionId) =>
            getApprovalService().cancelAllPendingByRootSession(rootSessionId),
        }),
      );
      hooks.register(new SkillEnvCleanupHook());
      // F1 registry lands with the mail monitor slice; the hook is
      // registered now so FINALLY ordering is stable when wired.
      hooks.register(new MailF1CleanupHook());
      const builder = new AgentBuilder({
        modelSource: providerStore,
        workingDir,
        mcpToolsFor: (aid, wsDir) =>
          buildMcpRuntimeTools(mcpServiceFor(aid, wsDir), aid),

        toolCoordinator,
        pluginsFor: (aid, wsDir, profile) =>
          modesPluginsFor(aid, wsDir, profile),
        sandboxConfigFor: (wsDir, projectDirs) => {
          // Global switch (root config security.sandbox_enabled,
          // default on) AND platform probe must both pass. When the
          // probe fails the config stays null and executionPolicy
          // blocks shell/run_code instead of running unsandboxed.
          // No governance policy layer, so the switch applies to
          // shell+REPL.
          const rootDoc = readJsonSync(configPath(workingDir));
          const security = rootDoc["security"] as
            Record<string, unknown> | undefined;
          if (!isSandboxEnabled(security)) return null;
          // Only the bubblewrap backend exists in this Linux
          // deployment; without bwrap the probe reports
          // unsupported and sandboxing stays off.
          const capability = probeSandboxSupport();
          if (!capability.supported || capability.mode !== "bubblewrap") {
            return null;
          }
          return compileSandboxConfig({
            workspaceDir: wsDir,
            projectDir: projectDirs[0] ?? null,
            extraProjectDirs: projectDirs.slice(1),
            secretDir,
          });
        },
        toolContextExtras: {
          browserKernel,
          browserExecutablePath: browserKernelConfig.executablePath,
          forkTaskFinalizer: async (taskId, outcome) => {
            if (outcome.completed) {
              finalizeForkForTask(taskId, {
                workspaceDir,
                workingDir,
                currentAgentId: agentId,
              });
            } else {
              markForkFailedForTask(taskId, {
                workspaceDir,
                reason: outcome.reason ?? "",
                workingDir,
                currentAgentId: agentId,
              });
            }
          },
        },
      });
      query = new WorkspaceStreamQuery({
        agentId,
        workspaceDir,
        onTurnEnd: async (identity) => {
          await browserKernel.onResponseCycleEnd(
            deriveWorkspaceId(workspaceDir),
            identity.session_id,
          );
        },
        catalog: transcriptCatalogFor(agentId, workspaceDir),
        hooks,
        builder,
        cancelTools: (sessionId) =>
          toolCoordinator.cancelRunningForSession(sessionId, agentId),
        steerRegistry,
        slashCommands: buildSlashCommands(agentId),
        modes: (() => {
          try {
            const loaded = readJsonSync(
              join(workspaceDir, "agent.json"),
            ) as Record<string, unknown>;
            return modesPluginsFor(agentId, workspaceDir, loaded).modes;
          } catch {
            return [];
          }
        })(),
        workspaceFor: async (aid, wsDir) => {
          const loaded = await loadAgentProfile(workingDir, aid).catch(
            () => null,
          );
          const profile = (loaded?.profile ?? {
            id: aid,
          }) as Record<string, unknown>;
          if (typeof profile["id"] !== "string") profile["id"] = aid;
          const chats = new ChatsStore(wsDir, {
            agentId: aid,
            shellTargetsDir: join(secretDir, "shell-targets"),
          });
          return {
            workspaceDir: wsDir,
            config: profile,
            plugins: modesPluginsFor(aid, wsDir, profile),
            memory_manager: await memoryManagerFor(aid, wsDir, profile),
            _manager: null,
            chatManager: {
              getChatIdBySession: (
                sessionId: string,
                channel: string,
                userId?: string | null,
              ) => chats.getChatIdBySession(sessionId, channel, userId),
              getChat: async (chatId: string) => chats.getChat(chatId),
              setShellBackend: (
                sessionId: string,
                userId: string,
                channel: string,
                backend: string | null,
              ) => chats.setShellBackend(sessionId, userId, channel, backend),
            },
            taskTracker: {
              requestStop: async (chatId: string) => {
                let stopped = false;
                const chat = chats.getChat(chatId);
                // Cancel foreground tools first so subprocess bridges
                // observe cancellation before the producer stops.
                if (chat) {
                  await toolCoordinator.cancelRunningForSession(
                    chat.session_id,
                    aid,
                  );
                }
                if (chat) {
                  const live = streamQueries.get(aid);
                  if (live?.requestStop(chat.session_id)) stopped = true;
                }
                if (consoleChatHub.stop(chatId)) stopped = true;
                return stopped;
              },
            },
            channelManager: {
              clearQueue: (channel: string, session: string) =>
                channelManagerFor(aid, wsDir).clearQueue(channel, session),
              getChannel: async (id: string) => ({ channel: id }),
            },
          };
        },
      });
      streamQueries.set(agentId, query);
    }
    return query;
  };

  const dispatchChannelEvent = async (
    agentId: string,
    workspaceDir: string,
    channel: string,
    event: {
      user_id: string;
      content_parts: ContentPart[];
      meta: Record<string, string>;
    },
    sessionId: string,
    reply: (parts: ContentPart[]) => Promise<void>,
  ): Promise<void> => {
    const query = streamQueryFor(agentId, workspaceDir);
    const chatId = await registerChannelChat(
      chatsStoreFor(workspaceDir),
      channel,
      event,
      sessionId,
    );
    const request = {
      session_id: sessionId,
      user_id: event.user_id,
      channel,
      input: [
        {
          id: crypto.randomUUID().replace(/-/g, ""),
          role: "user",
          content: event.content_parts.map((part) => {
            switch (part.type) {
              case "text":
                return { type: "text", text: part.text };
              case "image":
                return { type: "image", image_url: part.image_url };
              case "video":
                return { type: "video", video_url: part.video_url };
              case "file":
                return { type: "file", file_url: part.file_url };
              case "audio":
                return { type: "audio", data: part.data };
            }
          }),
        },
      ],
      request_context: {},
    };
    try {
      let parts: ContentPart[] = [];
      for await (const item of query.streamQuery(request)) {
        const rec = item as Record<string, unknown>;
        if (rec["object"] === "response" && rec["status"] === "completed") {
          const output = rec["output"];
          if (Array.isArray(output)) {
            for (let i = output.length - 1; i >= 0; i--) {
              const msg = output[i] as Record<string, unknown>;
              if (msg["role"] === "assistant") {
                parts = messageToParts(
                  msg,
                  defaultRenderStyle(
                    displayConfigFromConfig(
                      readAgentChannels(workspaceDir)[channel] ?? {},
                    ),
                  ),
                );
                break;
              }
            }
          }
        }
      }
      if (parts.length > 0) {
        // The model marks message boundaries with standalone ---
        // lines (see CHANNEL_MESSAGE_RULES in the builder). Send
        // each segment as its own message with a short typing-like
        // pause between them, then any non-text parts as one batch
        // so each platform keeps its internal ordering.
        let sentText = false;
        let segmentFailed = false;
        for (const part of parts) {
          if (segmentFailed) break;
          if (part.type === "text") {
            for (const [index, segment] of splitMessageSegments(
              part.text,
            ).entries()) {
              if (sentText) {
                await Bun.sleep(Math.min(1500, 300 + segment.length * 2)).catch(
                  () => undefined,
                );
              }
              try {
                await reply([{ type: "text", text: segment }]);
              } catch (exc) {
                console.warn(
                  `channel segment send failed channel=${channel} segment=${index}: ${exc instanceof Error ? exc.message : String(exc)}`,
                );
                segmentFailed = true;
                break;
              }
              sentText = true;
            }
          }
        }
        if (!segmentFailed) {
          const mediaParts = parts.filter((part) => part.type !== "text");
          if (mediaParts.length > 0) await reply(mediaParts);
        }
      }
    } catch (exc) {
      console.warn(
        `channel dispatch failed agent=${agentId} channel=${channel}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      await reply([
        {
          type: "text",
          text: `Error: ${exc instanceof Error ? exc.message : String(exc)}`,
        },
      ]);
    } finally {
      await markChannelChatFinished(chatsStoreFor(workspaceDir), chatId);
    }
  };

  const accessEnabledChannels = (agentId: string): Set<string> =>
    channelManagers.get(agentId)?.accessEnabledChannels() ?? new Set<string>();
  const wrappedOnAgentReload = (agentId: string): void => {
    void closeMemory(agentId);
    const ref = asRecord(
      asRecord(asRecord(readJsonSync(configPath(workingDir)).agents).profiles)[
        agentId
      ],
    );
    if (ref.enabled !== false && typeof ref.workspace_dir === "string") {
      const ws = expandHomePath(ref.workspace_dir);
      void memoryManagerFor(
        agentId,
        ws,
        readJsonSync(join(ws, "agent.json")),
      ).catch(() => console.error("Memory reload failed for " + agentId));
    }
    cronManagers.get(agentId)?.rescheduleHeartbeat();
    const monitor = mailMonitors.get(agentId);
    if (monitor !== undefined) {
      mailMonitors.delete(agentId);
      void monitor.stop().catch(() => undefined);
    }
    opts.onAgentReload?.(agentId);
  };
  const reapTimer = setInterval(() => terminalManager.reap(), 60_000);
  reapTimer.unref?.();
  const slashCommandList = ((): Array<{
    name: string;
    description: string;
    category: string;
  }> => {
    const registry = buildSlashCommands("default");
    return registry.names().map((name) => {
      const spec = registry.resolve(`/${name}`)?.[0];
      return {
        name,
        description: spec?.helpText ?? "",
        category: spec?.category ?? "",
      };
    });
  })();
  // Bun.serve's default idleTimeout is 10s: any request or stream that
  // goes quiet for that long is killed. Our SSE heartbeats are 15-30s,
  // so this must exceed the largest heartbeat interval; 255 is Bun's
  // maximum and covers all of them. Operations that can run longer
  // than that must respond with a stream early (see backup/SSE routes).
  const SERVER_IDLE_TIMEOUT_SECONDS = 255;
  // Multipart uploads are fully buffered by req.formData() before
  // route-level size checks run, so cap the body at the serve layer.
  // 512 MiB leaves headroom over the 200 MB skill-zip limit.
  const MAX_REQUEST_BODY_BYTES = 512 * 1024 * 1024;

  const fetchHandler = createFetchHandler({
    health,
    version: serverVersion(),
    staticDir,
    workingDir,
    envStore,
    secretStore,
    authStore,
    rateLimiter,
    avatarStore,
    tokenUsageStore,
    taskTrackerFor,
    terminalManager,
    providerStore,
    cronManagerFor,
    checkpointServiceFor,
    backupManager,
    mcpServiceFor,
    oauthBridge,
    channelManagerFor,
    qrcodeSessions,
    channelConflictPeers: async (excludeAgentId, channelName) => {
      // Only already-created managers count; never create one
      // here, that would
      // start a dormant agent's channels as a side effect.
      const peers = [];
      for (const [peerId, mgr] of channelManagers) {
        if (peerId === excludeAgentId) continue;
        if (mgr.channelState(channelName) === "stopped") continue;
        const loaded = await loadAgentProfile(workingDir, peerId).catch(
          () => null,
        );
        if (!loaded) continue;
        peers.push({
          agentId: peerId,
          agentName: loaded.profile.name || peerId,
          config:
            readAgentChannels(loaded.profile.workspace_dir)[channelName] ??
            null,
        });
      }
      return peers;
    },
    accessEnabledChannels,
    transcriptCatalogFor,
    steerControlFor: (identity) => steerRegistry.forIdentity(identity),
    consoleChatHub,
    consoleStreamQueryFor: streamQueryFor,
    consoleTaskStore,
    consoleTaskRuntime,
    chatStatusFor: (agentId, chatId, sessionId = chatId) => {
      const query = streamQueries.get(agentId);
      return consoleChatHub.isRunning(chatId) ||
        query?.isRunning(sessionId) ||
        steerRegistry.isRunning(agentId, sessionId)
        ? "running"
        : "idle";
    },
    inboxStore,
    notificationStore,
    slashCommands: slashCommandList,
    onOffloadPolicyChange: (offload) => {
      toolCoordinator.offloadOnDeadline = offload;
    },
    toolCalls: { coordinator: toolCoordinator },
    memory: {
      workingDir,
      memoryManagerFor: (agentId, workspaceDir, profile) =>
        memoryManagerFor(agentId, workspaceDir, profile),
    },
    loops: {
      workingDir,
      pluginsFor: (agentId, workspaceDir, profile) =>
        modesPluginsFor(agentId, workspaceDir, profile),
      saveCustomModes: async (agentId, modes) => {
        await updateAgentConfig(agentId, (doc) => {
          const record = doc as Record<string, unknown>;
          const running = (record["running"] ?? {}) as Record<string, unknown>;
          const loop = (running["loop"] ?? {}) as Record<string, unknown>;
          loop["custom_modes"] = modes.map(serializeCustomLoopModeConfig);
          running["loop"] = loop;
          record["running"] = running;
        });
      },
      onModesChanged: (agentId) => {
        reloadModePlugins(agentId);
        wrappedOnAgentReload(agentId);
      },
      getChat: async (agentId, chatId) => {
        const query = streamQueries.get(agentId);
        const wsDir =
          query !== undefined
            ? (query as unknown as { deps?: { workspaceDir?: string } }).deps
                ?.workspaceDir
            : undefined;
        if (!wsDir) return null;
        const chat = chatsStoreFor(wsDir).getChat(chatId);
        if (!chat) return null;
        return {
          id: chat.id,
          sessionId: chat.session_id,
          userId: chat.user_id,
          channel: chat.channel,
        };
      },
      getRunStatus: async (agentId, chatId) => {
        const query = streamQueries.get(agentId);
        if (query?.isRunning(chatId)) return "running";
        return steerRegistry.isRunning(agentId, chatId) ? "running" : "idle";
      },
      getSessionStateDict: async (agentId, sessionId, userId, channel) => {
        const query = streamQueries.get(agentId);
        const wsDir = (
          query as unknown as { deps?: { workspaceDir?: string } } | undefined
        )?.deps?.workspaceDir;
        if (!wsDir) return null;
        const snapshot = transcriptCatalogFor(agentId, wsDir).readRuntimeState({
          session_id: sessionId,
          user_id: userId,
          channel,
        });
        if (!snapshot) return null;
        return { agent: snapshot.state };
      },
    },
    skills: {
      workingDir,
      inboxStore,
      onAgentReload: wrappedOnAgentReload,
      optimizeStream: async function* (
        system: string,
        user: string,
      ): AsyncGenerator<string | null> {
        const slot = providerStore.loadActiveModel();
        if (!slot) {
          yield null;
          return;
        }
        const builder = new AgentBuilder({
          modelSource: providerStore,
          workingDir,
        });
        const { preset, apiKey } = builder.buildModel({}, slot);
        let accumulated = "";
        for await (const ev of streamChat(preset, apiKey, {
          model: slot.model,
          messages: [textMsg("system", system), textMsg("user", user)],
        })) {
          if (ev.type === "text_delta" && ev.text) {
            accumulated += ev.text;
            yield accumulated;
          }
        }
      },
    },
    inboxTraceStore,
    mailAccessControl: {
      listMailAgents: mailAccessControlAgents,
      storeForAgent: mailStoreForAgent,
      onApproved: (agentId) => {
        mailMonitorById(agentId)?.scheduleApprovedReplay();
      },
      listProcessingPauses: async () => {
        const out: Array<Record<string, unknown>> = [];
        for (const [agentId, monitor] of mailMonitors.entries()) {
          const pause = monitor.getProcessingPause();
          if (pause !== null) out.push({ ...pause, agent_id: agentId });
        }
        return out;
      },
      resumeProcessing: async (agentId, pauseId) => {
        const monitor = mailMonitorById(agentId);
        if (monitor === null) return false;
        return monitor.resumeProcessing(pauseId);
      },
      inboxStore,
    },
    onHeartbeatRun: (agentId) => {
      const rootDoc = readJsonSync(configPath(workingDir));
      const profiles = (rootDoc.agents as Record<string, unknown> | undefined)
        ?.profiles as Record<string, { workspace_dir?: string }> | undefined;
      const wsRaw = profiles?.[agentId]?.workspace_dir;
      if (!wsRaw) return;
      const mgr = cronManagerFor(agentId, expandHomePath(wsRaw));
      void mgr.runHeartbeatNow().catch((exc) => {
        console.warn(
          `heartbeat run failed for agent ${agentId}: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      });
    },
    onAgentReload: wrappedOnAgentReload,
  });
  const server = Bun.serve({
    hostname,
    port,
    idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    fetch: (req, srv) => {
      let pathname: string;
      try {
        pathname = new URL(req.url).pathname;
      } catch {
        pathname = "";
      }
      if (pathname && declaredBodyTooLarge(req, bodyLimitForPath(pathname))) {
        return new Response(
          JSON.stringify({ detail: "Request body too large" }),
          {
            status: 413,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return fetchHandler(req, srv);
    },
  });
  // Start mail monitors for configured agents. Failures are
  // per-agent and never block boot.
  void (async () => {
    try {
      const rootDoc = readJsonSync(configPath(workingDir));
      const profiles = (rootDoc.agents as Record<string, unknown> | undefined)
        ?.profiles as
        | Record<string, { workspace_dir?: string; enabled?: boolean }>
        | undefined;
      for (const [agentId, ref] of Object.entries(profiles ?? {})) {
        if (ref.enabled === false) continue;
        if (typeof ref.workspace_dir !== "string" || !ref.workspace_dir) {
          continue;
        }
        const workspaceDir = expandHomePath(ref.workspace_dir);
        const profile = readJsonSync(join(workspaceDir, "agent.json"));
        void memoryManagerFor(agentId, workspaceDir, profile).catch(() =>
          console.error("Memory start failed for " + agentId),
        );
        try {
          mailMonitorFor(agentId, workspaceDir, profile);
        } catch (err) {
          console.warn(
            `mail monitor start failed for agent ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      console.warn(
        `mail monitor startup sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  })();
  health.startupReady = true;
  console.log(`qwenpaw-server listening on http://${hostname}:${server.port}`);
  return {
    server,
    closeBackground,
    health,
    envStore,
    secretStore,
    authStore,
    rateLimiter,
    avatarStore,
    tokenUsageStore,
    taskTrackerFor,
    terminalManager,
    providerStore,
    cronManagerFor,
    cronManagers,
    checkpointServiceFor,
    backupManager,
    mcpServiceFor,
    oauthBridge,
    channelManagerFor,
    channelManagers,
    accessEnabledChannels,
    transcriptCatalogFor,
    transcriptCatalogs,
    streamQueryFor,
    steerRegistry,
    consoleChatHub,
  };
}
