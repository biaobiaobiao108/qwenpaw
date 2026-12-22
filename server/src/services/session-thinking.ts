// Port of the model-selection half of services/session_thinking.py
// (thinking-preference application lands with the builder slice).
import {
  resolveModelSlotOverride,
  type ProviderManagerSlotLike,
} from "../providers/model-selection.ts";
import type { ModelSlot } from "../providers/store.ts";

export interface ChatLike {
  meta?: Record<string, unknown> | null;
  session_id?: string;
  channel?: string;
  user_id?: string | null;
  [key: string]: unknown;
}

export interface ChatManagerLike {
  getChatIdBySession(
    sessionId: string,
    channel: string,
    userId?: string | null,
  ): Promise<string | null>;
  getChat(chatId: string): Promise<ChatLike | null>;
}

export function sessionModel(
  meta: Record<string, unknown> | null | undefined,
): ModelSlot | null {
  const runtimeContext = meta?.["runtime_context"] as
    Record<string, unknown> | undefined;
  const raw = runtimeContext?.["model"];
  if (raw === null || raw === undefined) return null;
  return resolveModelSlotOverride(raw);
}

export function selectChatModel(
  meta?: Record<string, unknown> | null,
  opts: { modelOverride?: unknown } = {},
): [ModelSlot | null, string | null] {
  const selected = resolveModelSlotOverride(opts.modelOverride);
  if (selected && selected.provider_id && selected.model) {
    return [selected, "request"];
  }
  const fromSession = sessionModel(meta ?? null);
  return [fromSession, fromSession ? "session" : null];
}

function requestValues(source: unknown): Record<string, unknown> {
  if (source !== null && typeof source === "object" && !Array.isArray(source)) {
    if (
      "request_context" in source ||
      "channel" in source ||
      "meta" in source
    ) {
      return source as Record<string, unknown>;
    }
    return {
      request_context: (source as Record<string, unknown>)["request_context"],
      channel: (source as Record<string, unknown>)["channel"],
      user_id: (source as Record<string, unknown>)["user_id"],
    };
  }
  return {};
}

export async function getSessionChat(
  ctx: {
    workspace?: { chatManager?: ChatManagerLike | null } | null;
    request?: unknown;
    payload?: unknown;
    sessionId?: string;
    session_id?: string;
    userId?: string | null;
    user_id?: string | null;
  },
  chat?: ChatLike | null,
): Promise<ChatLike | null> {
  const manager = ctx.workspace?.chatManager ?? null;
  const request = ctx.request ?? ctx.payload;
  const values = requestValues(request);
  const meta = values["meta"] as Record<string, unknown> | undefined;
  const requestContext =
    (values["request_context"] as Record<string, unknown> | undefined) ??
    (meta?.["request_context"] as Record<string, unknown> | undefined) ??
    {};
  const spawned = requestContext["_spawn_subagent"];
  if (chat && !spawned) return chat;
  let sessionId =
    ctx.sessionId ?? ctx.session_id ?? chat?.session_id ?? undefined;
  if (!manager || !sessionId) return null;
  let channel =
    (values["channel"] as string | undefined) ??
    (values["channel_id"] as string | undefined) ??
    chat?.channel ??
    "console";
  let userId =
    (values["user_id"] as string | undefined) ??
    (values["sender_id"] as string | undefined) ??
    ctx.userId ??
    ctx.user_id ??
    chat?.user_id ??
    null;
  if (spawned) {
    sessionId =
      (requestContext["parent_session_id"] as string | undefined) ?? sessionId;
    channel = (requestContext["channel"] as string | undefined) ?? channel;
    userId = (requestContext["user_id"] as string | undefined) ?? userId;
  }
  const chatId = await manager.getChatIdBySession(
    String(sessionId),
    String(channel),
    userId ?? undefined,
  );
  if (!chatId) return null;
  return manager.getChat(chatId);
}

export type { ProviderManagerSlotLike };
