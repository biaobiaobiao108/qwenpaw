/**
 * Built-in routes as data. Lazy components use `lazyImportWithRetry`
 * inline. The `/` redirect is a named route with a tiny
 * DefaultRedirect component so the registry has a single uniform shape.
 *
 * Naming mirrors builtinMenu: `core.<key>`.
 */
import { Suspense } from "react";
import { Navigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import i18next from "../../i18n";
import { lazyImportWithRetry } from "../../utils/lazyWithRetry";
import ChatPage from "../../pages/Chat/ChatRouteGate";
import type {
  Route,
  RouteDomain,
  RouteLayout,
  RouteMeta,
  RouteNavigation,
  RouteScope,
} from "./types";

const ChannelsPage = lazyImportWithRetry("../../pages/Control/Channels");
const SessionsPage = lazyImportWithRetry("../../pages/Control/Sessions");
const InboxPage = lazyImportWithRetry("../../pages/Inbox");
const CronJobsPage = lazyImportWithRetry("../../pages/Control/CronJobs");
const HeartbeatPage = lazyImportWithRetry("../../pages/Control/Heartbeat");
const AgentConfigPage = lazyImportWithRetry("../../pages/Agent/Config");
const SkillsPage = lazyImportWithRetry("../../pages/Agent/Skills");
const SkillPoolPage = lazyImportWithRetry("../../pages/Settings/SkillPool");
const ToolsPage = lazyImportWithRetry("../../pages/Agent/Tools");
const CheckpointsPage = lazyImportWithRetry("../../pages/Agent/Checkpoints");
const MCPPage = lazyImportWithRetry("../../pages/Agent/MCP");
const ModelsPage = lazyImportWithRetry("../../pages/Settings/Models");
const EnvironmentsPage = lazyImportWithRetry(
  "../../pages/Settings/Environments",
);
const OffloadPolicyPage = lazyImportWithRetry(
  "../../pages/Settings/OffloadPolicy",
);
const SecurityPage = lazyImportWithRetry("../../pages/Settings/Security");
const TokenUsagePage = lazyImportWithRetry("../../pages/Settings/TokenUsage");
const AgentStatsPage = lazyImportWithRetry("../../pages/Settings/AgentStats");
const VoiceTranscriptionPage = lazyImportWithRetry(
  "../../pages/Settings/VoiceTranscription",
);
const AgentsPage = lazyImportWithRetry("../../pages/Settings/Agents");
const DebugPage = lazyImportWithRetry("../../pages/Settings/Debug");
const BackupsPage = lazyImportWithRetry("../../pages/Settings/Backups");
const FilesPage = lazyImportWithRetry("../../pages/Files");
const SettingsCenterPage = lazyImportWithRetry("../../pages/SettingsCenter");

/**
 * "/" always lands on the canonical Chat workspace.
 */
function DefaultRedirect() {
  return <Navigate to="/chat" replace />;
}

function NotFoundPage() {
  const { t } = useTranslation();
  return (
    <div
      style={{
        minHeight: "50vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        textAlign: "center",
        padding: "0 24px",
      }}
    >
      <h1 style={{ margin: 0, fontSize: 20, color: "var(--app-text)" }}>
        {t("common.notFoundTitle")}
      </h1>
      <p
        style={{
          margin: 0,
          color: "var(--app-text-secondary)",
          maxWidth: 420,
        }}
      >
        {t("common.notFoundDescription")}
      </p>
      <Link
        to="/chat"
        style={{
          marginTop: 8,
          padding: "8px 18px",
          borderRadius: "var(--app-radius-md, 8px)",
          background: "var(--app-accent)",
          color: "var(--app-text-inverse)",
          textDecoration: "none",
          fontWeight: 600,
        }}
      >
        {t("common.notFoundBackToChat")}
      </Link>
    </div>
  );
}

function routeMeta(
  titleKey: string,
  fallback: string,
  domain: RouteDomain,
  scope: RouteScope,
  layout: RouteLayout = "standard",
  navigation: RouteNavigation = "context",
): RouteMeta {
  return {
    domain,
    title: (locale) =>
      i18next.t(titleKey, { defaultValue: fallback, lng: locale }),
    scope,
    layout,
    navigation,
  };
}

export const BUILTIN_ROUTES: Route[] = [
  {
    id: "core.root",
    path: "/",
    component: DefaultRedirect,
    meta: routeMeta(
      "nav.chat",
      "Chat",
      "chat",
      "global",
      "standard",
      "search-only",
    ),
  },
  {
    id: "core.chat",
    path: "/chat/*",
    component: ChatPage,
    meta: routeMeta("nav.chat", "Chat", "chat", "session", "workbench", "rail"),
  },
  {
    id: "core.settings-center",
    path: "/settings/*",
    component: SettingsCenterPage,
    meta: routeMeta(
      "nav.settings",
      "Settings",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.files",
    path: "/files",
    component: FilesPage,
    meta: routeMeta("nav.files", "Files", "workspace", "agent", "workbench"),
  },
  {
    id: "core.channels",
    path: "/channels",
    component: ChannelsPage,
    meta: routeMeta(
      "nav.channels",
      "Channels",
      "settings",
      "agent",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.sessions",
    path: "/sessions",
    component: SessionsPage,
    meta: routeMeta("nav.sessions", "Sessions", "tasks", "agent"),
  },
  {
    id: "core.inbox",
    path: "/inbox",
    component: InboxPage,
    meta: routeMeta("nav.inbox", "Inbox", "tasks", "agent"),
  },
  {
    id: "core.cron-jobs",
    path: "/cron-jobs",
    component: CronJobsPage,
    meta: routeMeta("nav.cronJobs", "Cron Jobs", "tasks", "agent"),
  },
  {
    id: "core.heartbeat",
    path: "/heartbeat",
    component: HeartbeatPage,
    meta: routeMeta("nav.heartbeat", "Heartbeat", "tasks", "agent"),
  },
  {
    id: "core.skills",
    path: "/skills",
    component: SkillsPage,
    meta: routeMeta("nav.skills", "Skills", "workspace", "agent"),
  },
  {
    id: "core.skill-pool",
    path: "/skill-pool",
    component: SkillPoolPage,
    meta: routeMeta(
      "nav.skillPool",
      "Skill Pool",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.tools",
    path: "/tools",
    component: ToolsPage,
    meta: routeMeta("nav.tools", "Tools", "workspace", "agent"),
  },
  {
    id: "core.mcp",
    path: "/mcp",
    component: MCPPage,
    meta: routeMeta("nav.mcp", "MCP", "workspace", "agent"),
  },
  {
    id: "core.checkpoints",
    path: "/checkpoints",
    component: CheckpointsPage,
    meta: routeMeta("checkpoints.nav", "Checkpoints", "workspace", "agent"),
  },
  {
    id: "core.agents",
    path: "/agents",
    component: AgentsPage,
    meta: routeMeta(
      "nav.agents",
      "Agent Management",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.models",
    path: "/models",
    component: ModelsPage,
    meta: routeMeta(
      "nav.models",
      "Models",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.environments",
    path: "/environments",
    component: EnvironmentsPage,
    meta: routeMeta(
      "nav.environments",
      "Environments",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.offload-policy",
    path: "/offload-policy",
    component: OffloadPolicyPage,
    meta: routeMeta(
      "nav.offloadPolicy",
      "Tool Offload",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.agent-config",
    path: "/agent-config",
    component: AgentConfigPage,
    meta: routeMeta("nav.agentConfig", "Configuration", "workspace", "agent"),
  },
  {
    id: "core.security",
    path: "/security",
    component: SecurityPage,
    meta: routeMeta(
      "nav.security",
      "Security",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.token-usage",
    path: "/token-usage",
    component: TokenUsagePage,
    meta: routeMeta(
      "nav.tokenUsage",
      "Token Usage",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.agent-stats",
    path: "/agent-stats",
    component: AgentStatsPage,
    meta: routeMeta("nav.agentStats", "Agent Statistics", "workspace", "agent"),
  },
  {
    id: "core.voice-transcription",
    path: "/voice-transcription",
    component: VoiceTranscriptionPage,
    meta: routeMeta(
      "nav.voiceTranscription",
      "Voice Transcription",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.debug",
    path: "/debug",
    component: DebugPage,
    meta: routeMeta(
      "nav.debug",
      "Debug",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.backups",
    path: "/backups",
    component: BackupsPage,
    meta: routeMeta(
      "nav.backups",
      "Backups",
      "settings",
      "global",
      "standard",
      "settings",
    ),
  },
  {
    id: "core.not-found",
    path: "*",
    component: NotFoundPage,
    meta: routeMeta(
      "common.notFoundTitle",
      "Page not found",
      "chat",
      "global",
      "standard",
      "search-only",
    ),
  },
];

// Suspense imported above is used by lazyImportWithRetry consumers; ref keeps
// TS from tree-shaking the import in older bundler configs.
void Suspense;
