import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import { flattenMenu } from "@/layouts/registry/adapter";
import {
  filterMenuForAgentCapabilities,
  getAgentMenuCapabilities,
} from "@/layouts/registry/capabilities";
import { partitionSidebarEntries } from "@/layouts/registry/sidebarEntries";
import { useMenuItems, useRoutes } from "@/layouts/registry/hooks";
import { useAgentStore } from "@/stores/agentStore";

export function useSidebarEntryGroups() {
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const routes = useRoutes();
  const rawAgentMenu = useMenuItems("primary.agentScoped");
  const rawSettingsMenu = useMenuItems("primary.settings");
  const { selectedAgent, agents } = useAgentStore();
  const currentAgent = agents.find((agent) => agent.id === selectedAgent);

  return useMemo(() => {
    const capabilities = getAgentMenuCapabilities(currentAgent);
    return partitionSidebarEntries(
      flattenMenu(
        filterMenuForAgentCapabilities(rawAgentMenu, capabilities),
        routes,
        18,
      ),
      flattenMenu(rawSettingsMenu, routes, 18),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- language re-runs the memo so translated labels refresh
  }, [currentAgent, rawAgentMenu, rawSettingsMenu, routes, language]);
}
