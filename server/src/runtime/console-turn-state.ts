// Port of runtime/console_turn_state.py. PIL image verification
// becomes Bun.Image decoding (full decode, like PIL verify);
// file URL handling mirrors urllib's url2pathname for POSIX and
// Windows drive shapes this code path receives.
import { existsSync, readFileSync } from "node:fs";

export const CLIENT_ID = "qwenpaw_client_message_id";
export const TURN_STATE = "qwenpaw_turn_state";
export const REGENERATE_FROM = "qwenpaw_regenerate_from";

type JsonObj = Record<string, unknown>;

function fileUrlToPath(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;
  let uriPath = decodeURIComponent(parsed.pathname);
  const host = parsed.hostname;
  if (host && host.toLowerCase() !== "localhost") {
    uriPath = `//${host}${uriPath}`;
  }
  // Windows drive letters arrive as /C:/...; strip the leading slash.
  if (/^\/[A-Za-z]:\//.test(uriPath)) uriPath = uriPath.slice(1);
  return uriPath;
}

export async function repairInvalidHistoryImages(data: {
  state?: JsonObj | null;
}): Promise<void> {
  const context =
    ((data.state ?? {})["context"] as JsonObj[] | undefined) ?? [];
  for (const message of context) {
    const content = message["content"];
    if (message["role"] !== "user" || !Array.isArray(content)) continue;
    for (let index = 0; index < content.length; index++) {
      const block = content[index] as JsonObj;
      const source = (block["source"] as JsonObj | undefined) ?? {};
      const mediaType = String(source["media_type"] ?? "");
      if (!mediaType.startsWith("image/")) continue;
      const url = String(source["url"] ?? "");
      const path = fileUrlToPath(url);
      if (path === null || !existsSync(path)) continue;
      let valid = true;
      try {
        const bytes = readFileSync(path);
        await new Bun.Image(bytes).bytes();
      } catch {
        valid = false;
      }
      if (!valid) {
        const metadata = (message["metadata"] as JsonObj | undefined) ?? {};
        message["metadata"] = metadata;
        const quarantine = (metadata["qwenpaw_invalid_images"] ??=
          []) as unknown[];
        quarantine.push(block);
        content[index] = {
          type: "text",
          text: "[An earlier image attachment is damaged. Ask the user to upload it again.]",
        };
      }
    }
  }
}

export function stampConsoleTurn(
  data: { state?: JsonObj | null },
  request: {
    channel?: string | null;
    input?: Array<{ metadata?: Record<string, unknown> | null }> | null;
  },
  status: string,
  error?: Error | null,
): void {
  if (request.channel !== "console") return;
  const inputs = request.input ?? [];
  const metadata = inputs.length > 0 ? inputs[0]?.metadata : null;
  const clientId = metadata?.[CLIENT_ID];
  if (!clientId) return;
  const context =
    ((data.state ?? {})["context"] as JsonObj[] | undefined) ?? [];
  for (let i = context.length - 1; i >= 0; i--) {
    const message = context[i] as JsonObj;
    const meta = (message["metadata"] as JsonObj | undefined) ?? {};
    if (message["role"] === "user" && meta[CLIENT_ID] === clientId) {
      const terminal: JsonObj = { status };
      if (status === "failed" && error) {
        terminal["error"] = {
          code: error.constructor.name,
          message: String(error.message ?? error),
        };
      }
      message["metadata"] = { ...meta, [TURN_STATE]: terminal };
      return;
    }
  }
}

export function prepareConsoleRegeneration(
  data: { state?: JsonObj | null },
  request: {
    channel?: string | null;
    request_context?: Record<string, unknown> | null;
  },
): void {
  const target = (request.request_context ?? {})[REGENERATE_FROM];
  if (!target) return;
  if (request.channel !== "console") {
    throw new Error("Regeneration is only supported for console chats");
  }
  const state = (data.state ?? {}) as JsonObj;
  const context = (state["context"] as JsonObj[] | undefined) ?? [];
  for (let index = context.length - 1; index >= 0; index--) {
    const message = context[index] as JsonObj;
    if (message["role"] !== "user") continue;
    const matches =
      typeof target === "object" && target !== null
        ? message["id"] === (target as JsonObj)["message_id"]
        : ((message["metadata"] as JsonObj | undefined) ?? {})[CLIENT_ID] ===
          target;
    if (!matches) {
      throw new Error("The regeneration target is no longer the last turn");
    }
    state["context"] = context.slice(0, index);
    delete data.state?.["scroll"];
    return;
  }
  throw new Error("The regeneration target was not found");
}
