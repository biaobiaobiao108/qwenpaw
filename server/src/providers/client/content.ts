import { readFileSync } from "node:fs";
import type { DataBlock, Msg } from "../../agentscope/message.ts";
import { toolResultText } from "../../agentscope/message.ts";
import type { ToolDef } from "./types.ts";

export function toOpenAIContent(msg: Msg): unknown {
  const parts: unknown[] = [];
  for (const b of msg.content) {
    switch (b.type) {
      case "text":
        parts.push({ type: "text", text: b.text });
        break;
      case "thinking":
        break;
      case "hint":
        parts.push({ type: "text", text: b.hint });
        break;
      case "image":
        parts.push({
          type: "image_url",
          image_url: {
            url:
              b.source.type === "url"
                ? b.source.url
                : `data:${b.source.media_type ?? "image/png"};base64,${b.source.data}`,
          },
        });
        break;
      case "tool_use":
      case "tool_result":
      case "audio":
      case "video":
      case "file":
        break;
    }
  }
  if (parts.length === 1 && (parts[0] as { type: string }).type === "text") {
    return (parts[0] as { text: string }).text;
  }
  return parts;
}

export interface ToolResultParts {
  tool_call_id: string;
  content: string;
  media: DataBlock[];
}

export function toolResults(msg: Msg): ToolResultParts[] {
  const out: ToolResultParts[] = [];
  for (const b of msg.content) {
    if (b.type !== "tool_result") continue;
    const media: DataBlock[] = [];
    if (Array.isArray(b.output)) {
      for (const block of b.output) {
        if (
          block.type === "image" ||
          block.type === "audio" ||
          block.type === "video" ||
          block.type === "file"
        ) {
          media.push(block);
        }
      }
    }
    out.push({
      tool_call_id: b.id,
      content: toolResultText(b.output),
      media,
    });
  }
  return out;
}

// OpenAI promotion of tool-result media, mirroring AgentScope's
// formatter: image blocks become a following user message. Local
// file:// images are inlined as base64 data URLs. Audio/video/file
// blocks are skipped here (Python formats audio/pdf per model
// support, which TS provider presets do not declare yet).
export function promoteToolMedia(media: DataBlock[]): unknown[] {
  const parts: unknown[] = [];
  for (const block of media) {
    if (block.type !== "image") continue;
    const source = block.source;
    if (source.type === "base64") {
      parts.push({
        type: "image_url",
        image_url: {
          url: `data:${source.media_type ?? "image/png"};base64,${source.data}`,
        },
      });
      continue;
    }
    let url = source.url;
    if (url.startsWith("file://")) {
      try {
        const path = decodeURIComponent(url.slice("file://".length));
        const bytes = readFileSync(path);
        const mediaType = source.media_type ?? "image/png";
        url = `data:${mediaType};base64,${bytes.toString("base64")}`;
      } catch {
        // Keep the file URL; the API call will surface any failure.
      }
    }
    parts.push({ type: "image_url", image_url: { url } });
  }
  return parts;
}

export function openAITools(tools?: ToolDef[]) {
  return tools?.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description ?? "",
      parameters: t.parameters,
    },
  }));
}
