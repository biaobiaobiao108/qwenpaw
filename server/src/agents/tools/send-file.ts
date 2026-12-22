// Port of agents/tools/send_file.py. Returns a DataBlock plus a text
// block on success; all error texts are SUCCESS strings in Python and
// stay plain returned strings here.
import { existsSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import type { ContentBlock } from "../../agentscope/message.ts";
import type { Tool, ToolContext } from "../../agentscope/toolkit.ts";
import { resolveWorkingDir } from "../../config/root-config.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";
import { percentDecode } from "../../utils/media-paths.ts";
import { stageOutboundFileSync } from "../../utils/outbound-media.ts";
import { pathToFileUrl, resolveFilePath } from "./file-io.ts";

const MIME_TYPES: Record<string, string> = {
  ".txt": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".csv": "text/csv",
  ".md": "text/markdown",
  ".json": "application/json",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".bz2": "application/x-bzip2",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".js": "text/javascript",
  ".ts": "text/typescript",
  ".py": "text/x-python",
  ".log": "text/plain",
};

export function guessMimeType(filePath: string): string {
  return (
    MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream"
  );
}

export function mediaBlockType(
  mimeType: string,
): "image" | "audio" | "video" | "file" {
  const major = mimeType.split("/")[0];
  if (major === "image" || major === "audio" || major === "video") {
    return major;
  }
  return "file";
}

export async function sendFileToUserTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string | ContentBlock[]> {
  const raw = typeof input.file_path === "string" ? input.file_path : "";
  const decoded = percentDecode(raw).normalize("NFC");
  if (decoded.includes("\u0000")) {
    return "Error: embedded null byte";
  }
  const resolved = resolveFilePath(decoded, ctx);

  if (!existsSync(resolved)) {
    return `Error: The file ${resolved} does not exist.`;
  }
  let isFile: boolean;
  try {
    isFile = statSync(resolved).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    return `Error: The path ${resolved} is not a file.`;
  }

  const mimeType = guessMimeType(resolved);
  try {
    const workspaceDir = ctx.workspaceDir ?? resolveWorkingDir();
    const snapshot = stageOutboundFileSync(resolved, workspaceDir);
    const fileUrl = pathToFileUrl(snapshot);
    const dataBlock: ContentBlock = {
      type: mediaBlockType(mimeType),
      source: { type: "url", url: fileUrl, media_type: mimeType },
      filename: basename(resolved),
    };
    return [dataBlock, { type: "text", text: "File sent successfully." }];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Error: Send file failed due to \n${message}`;
  }
}

export const sendFileToUserToolDef: Tool = {
  name: "send_file_to_user",
  description: "Send a file to the user.",
  parameters: {
    type: "object",
    properties: { file_path: { type: "string" } },
    required: ["file_path"],
  },
  execute: sendFileToUserTool,
};

defineToolDescriptor(sendFileToUserTool, {
  name: "send_file_to_user",
  module: "server/src/agents/tools/send-file.ts",
  tool_type: "file",
  target_param: "file_path",
  policy_name: "SendFileToUser",
  default_policy: "allow",
  policy_reason: "File send to user (global)",
  requires_sandbox: ["file_read"],
  async_execution: true,
  ui_description: "Send files to user",
  ui_icon: "📤",
});
