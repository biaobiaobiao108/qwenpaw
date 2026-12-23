export * from "./types";

export { request } from "./request";

export { getApiUrl, getApiToken } from "./config";

import { rootApi } from "./modules/root";
import { channelApi } from "./modules/channel";
import { heartbeatApi } from "./modules/heartbeat";
import { cronJobApi } from "./modules/cronjob";
import { chatApi, sessionApi } from "./modules/chat";
import { envApi } from "./modules/env";
import { providerApi } from "./modules/provider";
import { skillApi } from "./modules/skill";
import { agentApi } from "./modules/agent";
import { agentsApi } from "./modules/agents";
import { workspaceApi } from "./modules/workspace";
import { localModelApi } from "./modules/localModel";
import { mcpApi } from "./modules/mcp";
import { tokenUsageApi } from "./modules/tokenUsage";
import { agentStatsApi } from "./modules/agentStats";
import { toolsApi } from "./modules/tools";
import { securityApi } from "./modules/security";
import { userTimezoneApi } from "./modules/userTimezone";
import { languageApi } from "./modules/language";
import { backupApi } from "./modules/backup";
import { consoleApi } from "./modules/console";
import { accessControlApi } from "./modules/accessControl";

export const api = {
  ...rootApi,

  ...channelApi,

  ...heartbeatApi,

  ...cronJobApi,

  ...chatApi,

  ...sessionApi,

  ...envApi,

  ...providerApi,

  ...agentApi,

  ...skillApi,

  ...workspaceApi,

  ...localModelApi,

  ...mcpApi,

  ...tokenUsageApi,
  ...agentStatsApi,
  ...toolsApi,

  ...securityApi,

  ...userTimezoneApi,

  ...languageApi,

  ...backupApi,

  ...consoleApi,

  ...accessControlApi,
};

export default api;

export { agentsApi };
