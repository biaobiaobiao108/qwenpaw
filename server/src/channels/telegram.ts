// Compatibility re-export: the Telegram platform now lives under
// builtin/telegram/. Approval cards/streaming arrive with the agent
// runtime.
export {
  TelegramChannel,
  normalizeUpdate,
  chunkTextByUtf16,
  utf16Units,
  messageMeta,
  telegramSessionId,
  type TelegramUpdate,
  type TelegramMessage,
  type InboundNormalized,
} from "./builtin/telegram/platform.ts";
