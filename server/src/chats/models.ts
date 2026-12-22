// Port of app/chats/models.py wire shapes. Persistence is chats.json
// (ChatsFile) plus one sqlite transcript database per chat; this module
// only carries types and defaults, validation lives in the store.
export const DEFAULT_CHAT_GROUP_ID = "default";
export const CRON_CHAT_GROUP_ID = "cron";
export const SUBAGENT_CHAT_GROUP_ID = "subagents";
export const CHAT_NAME_MAX_LENGTH = 500;
export const MAX_BATCH_SIZE = 500;
export type SessionSource = "chat" | "cron" | "subagent";
export const SOURCE_CHAT_GROUP_IDS: Record<SessionSource, string> = {
  chat: DEFAULT_CHAT_GROUP_ID,
  cron: CRON_CHAT_GROUP_ID,
  subagent: SUBAGENT_CHAT_GROUP_ID,
};
export function isSessionSource(value: unknown): value is SessionSource {
  return value === "chat" || value === "cron" || value === "subagent";
}
export interface ChatGroup {
  id: string;
  name: string;
  order: number;
  kind: "default" | "cron" | "subagents" | "custom";
  source: SessionSource | null;
  pinned: boolean;
}
export function defaultChatGroups(): ChatGroup[] {
  return [
    {
      id: DEFAULT_CHAT_GROUP_ID,
      name: "Uncategorized",
      order: 0,
      kind: "default",
      source: "chat",
      pinned: false,
    },
    {
      id: CRON_CHAT_GROUP_ID,
      name: "Scheduled tasks",
      order: 1,
      kind: "cron",
      source: "cron",
      pinned: false,
    },
    {
      id: SUBAGENT_CHAT_GROUP_ID,
      name: "Subagents",
      order: 2,
      kind: "subagents",
      source: "subagent",
      pinned: false,
    },
  ];
}
export interface ChatSpec {
  id: string;
  storage_id: string;
  name: string;
  session_id: string;
  user_id: string;
  channel: string;
  created_at: string;
  updated_at: string;
  last_finished_at: string | null;
  meta: Record<string, unknown>;
  status: string;
  pinned: boolean;
  archived_at: string | null;
  archived?: boolean;
  source: SessionSource;
  group_id: string | null;
  parent_session_id: string | null;
  root_session_id: string | null;
  parent_chat_id: string | null;
  fork_name_root_id: string | null;
  fork_turn_id: string | null;
  fork_turn_seq: number | null;
  [key: string]: unknown;
}
export function isArchived(chat: ChatSpec): boolean {
  return chat.archived_at !== null && chat.archived_at !== undefined;
}
export function nowIso(): string {
  return new Date().toISOString().replace(/Z$/, "+00:00");
}
export function truncateName(name: string): string {
  return name.slice(0, CHAT_NAME_MAX_LENGTH);
}
export interface ChatsFileData {
  version: number;
  chats: ChatSpec[];
  groups: ChatGroup[];
}
export function sessionStorageIdentity(
  sessionId: string,
  userId: string,
  channel: string,
): [string, string, string] {
  return [sessionId, userId || sessionId, channel];
}
export function isAppOwnedChat(chat: ChatSpec): boolean {
  const owner = chat.meta?.pawapp;
  return (
    typeof owner === "object" &&
    owner !== null &&
    !Array.isArray(owner) &&
    Boolean((owner as Record<string, unknown>).app_id)
  );
}
