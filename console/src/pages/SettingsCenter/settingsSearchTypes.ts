export interface SettingsSearchTarget {
  page: string;
  label: string;
  tab?: string;
  targetId?: string;
  tabId?: string;
  surface?: string;
  query?: Record<string, string>;
  hint?: string;
  channelKey?: string;
  agentId?: string | null;
}
