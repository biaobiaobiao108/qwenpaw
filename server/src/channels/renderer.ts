// Port of app/channels/renderer.py MessageRenderer.message_to_parts
// (non-semantic presented parts) plus blocks_to_semantic_parts for
// tool outputs. Internal tools default to empty here; Python reads
// them from cfg.tools.builtin_tools display_to_user at channel
// construction, which lands with the channel config port.
import type { ContentPart } from "../channel-protocol/content-part.ts";
import { stripHeadline } from "../utils/strip-headline.ts";
import { normalizeCjkEmphasis } from "../utils/markdown-cjk.ts";

export interface ChannelDisplayConfigValues {
  showToolDetails: boolean;
  showThinking: boolean;
  showToolCalls: boolean;
  showToolResults: boolean;
  toolCallMaxLength: number;
  toolResultMaxLength: number;
}

export function displayConfigFromConfig(
  config: unknown,
  opts: { showToolDetails?: boolean } = {},
): ChannelDisplayConfigValues {
  const read = (key: string, fallback: unknown): unknown => {
    if (config !== null && typeof config === "object" && !Array.isArray(config))
      return (config as Record<string, unknown>)[key] ?? fallback;
    return fallback;
  };
  const readBool = (key: string, fallback: boolean): boolean => {
    const value = read(key, fallback);
    if (typeof value === "boolean") return value;
    if (value === 0 || value === 1) return value === 1;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (["true", "1", "yes", "on"].includes(normalized)) return true;
      if (["false", "0", "no", "off"].includes(normalized)) return false;
    }
    return fallback;
  };
  const readLength = (key: string, fallback: number): number => {
    const value = read(key, fallback);
    if (typeof value === "boolean") return fallback;
    const num =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
          ? Number(value)
          : Number.NaN;
    return Number.isFinite(num) ? Math.max(0, Math.trunc(num)) : fallback;
  };
  return {
    showToolDetails:
      opts.showToolDetails ?? readBool("show_tool_details", true),
    showThinking: readBool("show_thinking", true),
    showToolCalls: readBool("show_tool_calls", true),
    showToolResults: readBool("show_tool_results", true),
    toolCallMaxLength: readLength("tool_call_max_length", 200),
    toolResultMaxLength: readLength("tool_result_max_length", 500),
  };
}

export interface RenderStyle {
  display: ChannelDisplayConfigValues;
  supportsMarkdown: boolean;
  supportsCodeFence: boolean;
  useEmoji: boolean;
  internalTools: ReadonlySet<string>;
}

export function defaultRenderStyle(
  display?: ChannelDisplayConfigValues,
): RenderStyle {
  return {
    display: display ?? displayConfigFromConfig(null),
    supportsMarkdown: true,
    supportsCodeFence: true,
    useEmoji: true,
    internalTools: new Set<string>(),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function truncateToolText(value: unknown, limit: number): string {
  const text = value === null || value === undefined ? "" : String(value);
  if (limit <= 0 || text.length <= limit) return text;
  return text.slice(0, limit) + "...";
}

function fmtToolCall(
  name: string,
  argsPreview: string,
  style: RenderStyle,
): string {
  if (style.supportsMarkdown && style.useEmoji)
    return `🔧 **${name}**\n\`\`\`\n${argsPreview}\n\`\`\``;
  if (style.supportsMarkdown)
    return `**${name}**\n\`\`\`\n${argsPreview}\n\`\`\``;
  if (style.supportsCodeFence) return `${name}\n\`\`\`\n${argsPreview}\n\`\`\``;
  return `${name}: ${argsPreview}`;
}

function fmtToolOutputLabel(name: string, style: RenderStyle): string {
  if (style.useEmoji) return `✅ **${name}**:`;
  if (style.supportsMarkdown) return `**${name}**:`;
  return `${name}:`;
}

function fmtCodeBlock(preview: string, style: RenderStyle): string {
  if (style.supportsCodeFence) return `\n\`\`\`\n${preview}\n\`\`\``;
  return `\n${preview}`;
}

interface SemanticPart {
  part: ContentPart;
  role: string;
}

const MEDIA_TYPES = new Set(["image", "audio", "video", "file"]);

export function blocksToParts(
  blocks: unknown[],
  display: ChannelDisplayConfigValues,
): SemanticPart[] {
  const result: SemanticPart[] = [];
  for (const raw of blocks) {
    const b = asRecord(raw);
    if (raw === null || typeof raw !== "object") continue;
    let btype = typeof b["type"] === "string" ? b["type"] : "";
    if (btype === "data") {
      const src = asRecord(b["source"]);
      const mt = typeof src["media_type"] === "string" ? src["media_type"] : "";
      btype = "file";
      for (const prefix of ["image", "audio", "video"]) {
        if (mt.startsWith(`${prefix}/`)) {
          btype = prefix;
          break;
        }
      }
    }
    if (btype === "text" && typeof b["text"] === "string" && b["text"]) {
      result.push({ part: { type: "text", text: b["text"] }, role: "message" });
      continue;
    }
    if (MEDIA_TYPES.has(btype)) {
      const src = asRecord(b["source"]);
      const stype = src["type"];
      let url: string | null = null;
      if (stype === "url" && typeof src["url"] === "string" && src["url"])
        url = src["url"];
      else if (
        stype === "base64" &&
        typeof src["data"] === "string" &&
        src["data"]
      ) {
        const mt =
          typeof src["media_type"] === "string"
            ? src["media_type"]
            : "application/octet-stream";
        url = `data:${mt};base64,${src["data"]}`;
      }
      if (url) {
        if (btype === "image")
          result.push({
            part: { type: "image", image_url: url },
            role: "message",
          });
        else if (btype === "video")
          result.push({
            part: { type: "video", video_url: url },
            role: "message",
          });
        else if (btype === "audio")
          result.push({
            part: {
              type: "audio",
              data: url,
              ...(typeof b["media_type"] === "string"
                ? { format: b["media_type"] }
                : {}),
            },
            role: "message",
          });
        else {
          const filename =
            typeof b["filename"] === "string"
              ? b["filename"]
              : typeof b["name"] === "string"
                ? b["name"]
                : undefined;
          result.push({
            part: {
              type: "file",
              file_url: url,
              ...(filename ? { filename } : {}),
            },
            role: "message",
          });
        }
      }
    }
    if (
      btype === "thinking" &&
      typeof b["thinking"] === "string" &&
      b["thinking"]
    ) {
      if (display.showThinking)
        result.push({
          part: { type: "text", text: b["thinking"] },
          role: "reasoning",
        });
    }
  }
  return result;
}

export function messageToPresentedParts(
  message: Record<string, unknown>,
  style: RenderStyle,
  semantic = false,
): SemanticPart[] {
  const msgType = typeof message["type"] === "string" ? message["type"] : null;
  const content = Array.isArray(message["content"]) ? message["content"] : [];
  const display = style.display;

  if (!display.showThinking && msgType === "reasoning") return [];

  if (semantic && msgType === "reasoning") {
    const out: SemanticPart[] = [];
    for (const item of content) {
      const text = stripHeadline(
        typeof asRecord(item)["text"] === "string"
          ? (asRecord(item)["text"] as string)
          : null,
      );
      if (text) out.push({ part: { type: "text", text }, role: "reasoning" });
    }
    return out;
  }

  const partsForToolCall = (list: unknown[]): SemanticPart[] => {
    const out: SemanticPart[] = [];
    for (const item of list) {
      const c = asRecord(item);
      if (c["type"] !== "data") continue;
      const data = asRecord(c["data"]);
      const name =
        typeof data["name"] === "string" && data["name"]
          ? data["name"]
          : "tool";
      if (!display.showToolCalls) continue;
      const args = data["arguments"] ?? "{}";
      const argsPreview = !display.showToolDetails
        ? "..."
        : truncateToolText(args, display.toolCallMaxLength);
      out.push({
        part: { type: "text", text: fmtToolCall(name, argsPreview, style) },
        role: "rendered",
      });
    }
    return out;
  };

  const partsForToolOutput = (list: unknown[]): SemanticPart[] => {
    const out: SemanticPart[] = [];
    for (const item of list) {
      const c = asRecord(item);
      if (c["type"] !== "data") continue;
      const data = asRecord(c["data"]);
      const name =
        typeof data["name"] === "string" && data["name"]
          ? data["name"]
          : "tool";
      let output: unknown = data["output"] ?? "";
      if (typeof output === "string") {
        try {
          output = JSON.parse(output);
        } catch {
          output = data["output"];
        }
      }
      if (Array.isArray(output)) {
        const blockParts = blocksToParts(output, display);
        const mediaParts =
          !display.showToolResults && style.internalTools.has(name)
            ? []
            : blockParts.filter((p) => MEDIA_TYPES.has(p.part.type));
        out.push(...mediaParts);
        if (display.showToolResults) {
          if (!display.showToolDetails) {
            out.push({
              part: {
                type: "text",
                text:
                  fmtToolOutputLabel(name, style) + fmtCodeBlock("...", style),
              },
              role: "rendered",
            });
          } else {
            out.push({
              part: { type: "text", text: fmtToolOutputLabel(name, style) },
              role: "rendered",
            });
            const text = blockParts
              .filter((p) => p.part.type === "text" && p.part.text)
              .map((p) => (p.part.type === "text" ? p.part.text : ""))
              .join("\n");
            if (text) {
              out.push({
                part: {
                  type: "text",
                  text: truncateToolText(text, display.toolResultMaxLength),
                },
                role: "rendered",
              });
            }
          }
        }
        continue;
      }
      if (typeof output === "string") {
        if (display.showToolResults) {
          const preview = !display.showToolDetails
            ? "..."
            : truncateToolText(output, display.toolResultMaxLength);
          out.push({
            part: {
              type: "text",
              text:
                fmtToolOutputLabel(name, style) + fmtCodeBlock(preview, style),
            },
            role: "rendered",
          });
        }
        continue;
      }
      if (output !== null && output !== undefined) {
        if (display.showToolResults) {
          const preview = !display.showToolDetails
            ? "..."
            : truncateToolText(String(output), display.toolResultMaxLength);
          out.push({
            part: {
              type: "text",
              text:
                fmtToolOutputLabel(name, style) + fmtCodeBlock(preview, style),
            },
            role: "rendered",
          });
        }
      }
    }
    return out;
  };

  if (
    msgType === "function_call" ||
    msgType === "plugin_call" ||
    msgType === "mcp_tool_call"
  ) {
    const parts = partsForToolCall(content);
    if (parts.length === 0 && display.showToolCalls)
      parts.push({
        part: { type: "text", text: `[MessageType.${msgType.toUpperCase()}]` },
        role: "rendered",
      });
    return parts;
  }
  if (
    msgType === "function_call_output" ||
    msgType === "plugin_call_output" ||
    msgType === "mcp_tool_call_output"
  ) {
    const parts = partsForToolOutput(content);
    if (parts.length === 0 && display.showToolResults)
      parts.push({
        part: { type: "text", text: `[MessageType.${msgType.toUpperCase()}]` },
        role: "rendered",
      });
    return parts;
  }

  const result: SemanticPart[] = [];
  let suppressedToolData = false;
  for (const item of content) {
    const c = asRecord(item);
    const ctype = typeof c["type"] === "string" ? c["type"] : null;
    if (ctype === "text" && typeof c["text"] === "string" && c["text"]) {
      let text = stripHeadline(c["text"]) ?? "";
      if (text) {
        if (style.supportsMarkdown) text = normalizeCjkEmphasis(text);
        result.push({ part: { type: "text", text }, role: "message" });
      }
    } else if (
      ctype === "refusal" &&
      typeof c["refusal"] === "string" &&
      c["refusal"]
    ) {
      result.push({
        part: { type: "text", text: c["refusal"] },
        role: "refusal",
      });
    } else if (
      ctype === "image" &&
      typeof c["image_url"] === "string" &&
      c["image_url"]
    ) {
      result.push({
        part: { type: "image", image_url: c["image_url"] },
        role: "message",
      });
    } else if (
      ctype === "video" &&
      typeof c["video_url"] === "string" &&
      c["video_url"]
    ) {
      result.push({
        part: { type: "video", video_url: c["video_url"] },
        role: "message",
      });
    } else if (ctype === "audio") {
      const data = c["data"];
      if (typeof data === "string" && data) {
        result.push({
          part: {
            type: "audio",
            data,
            ...(typeof c["format"] === "string" ? { format: c["format"] } : {}),
          },
          role: "message",
        });
      }
    } else if (ctype === "file") {
      const url =
        typeof c["file_url"] === "string"
          ? c["file_url"]
          : typeof c["file_id"] === "string"
            ? c["file_id"]
            : "";
      result.push({
        part: {
          type: "file",
          file_url: url,
          ...(typeof c["filename"] === "string"
            ? { filename: c["filename"] }
            : {}),
        },
        role: "message",
      });
    } else if (ctype === "data" && c["data"]) {
      const data = asRecord(c["data"]);
      if (semantic && display.showThinking) {
        const blocks = Array.isArray(data["blocks"]) ? data["blocks"] : [];
        for (const block of blocks) {
          const b = asRecord(block);
          if (b["type"] === "thinking") {
            const text = stripHeadline(
              typeof b["thinking"] === "string" ? b["thinking"] : "",
            );
            if (text)
              result.push({ part: { type: "text", text }, role: "reasoning" });
          }
        }
      }
      const name = data["name"];
      const output = data["output"];
      const args = data["arguments"];
      if (
        typeof name === "string" &&
        ((output !== null && output !== undefined) ||
          (args !== null && args !== undefined))
      ) {
        const isCall =
          args !== null &&
          args !== undefined &&
          (output === null || output === undefined);
        const allowed = isCall
          ? display.showToolCalls
          : display.showToolResults;
        if (!allowed) {
          suppressedToolData = true;
          continue;
        }
        const previewLimit =
          output !== null && output !== undefined
            ? display.toolResultMaxLength
            : display.toolCallMaxLength;
        const preview = !display.showToolDetails
          ? "..."
          : truncateToolText(
              output !== null && output !== undefined ? output : args,
              previewLimit,
            );
        result.push({
          part: {
            type: "text",
            text:
              fmtToolOutputLabel(name, style) + fmtCodeBlock(preview, style),
          },
          role: "rendered",
        });
      }
    }
  }
  if (result.length === 0 && msgType && !suppressedToolData) {
    result.push({
      part: {
        type: "text",
        text: `[Message type: MessageType.${msgType.toUpperCase()}]`,
      },
      role: "rendered",
    });
  }
  return result;
}

export function messageToParts(
  message: Record<string, unknown>,
  style: RenderStyle,
): ContentPart[] {
  return messageToPresentedParts(message, style, false).map((p) => p.part);
}

export function partsToText(parts: ContentPart[], prefix = ""): string {
  const textParts: string[] = [];
  for (const part of parts) {
    if (part.type === "text" && part.text) textParts.push(part.text);
  }
  let body = textParts.length ? textParts.join("\n") : "";
  if (prefix && body) body = `${prefix}  ${body}`;
  for (const part of parts) {
    if (part.type === "image") body += `\n[Image: ${part.image_url}]`;
    else if (part.type === "video") body += `\n[Video: ${part.video_url}]`;
    else if (part.type === "file") body += `\n[File: ${part.file_url}]`;
    else if (part.type === "audio" && part.data) body += "\n[Audio]";
  }
  return body.trim();
}
