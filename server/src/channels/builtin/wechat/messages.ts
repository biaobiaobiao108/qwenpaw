// Port of wechat/messages.py: iLink native message and quoted-message
// parsing into content parts, without an Agent.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import type { ILinkClient } from "./client.ts";

const FILENAME_EXTENSIONS = [
  ".txt",
  ".doc",
  ".docx",
  ".pdf",
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".mp4",
  ".avi",
  ".mov",
  ".mp3",
  ".wav",
  ".zip",
  ".rar",
  ".xlsx",
  ".xls",
  ".ppt",
  ".pptx",
];

const MEDIA: Record<
  number,
  { name: string; defaultName: string; locator: string }
> = {
  2: { name: "image", defaultName: "image.jpg", locator: "image_url" },
  4: { name: "file", defaultName: "file.bin", locator: "file_url" },
  5: { name: "video", defaultName: "video.mp4", locator: "video_url" },
};

type JsonObj = Record<string, unknown>;

function record(value: unknown): JsonObj {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObj)
    : {};
}

export class WeChatMessageParser {
  readonly mediaDir: string;

  constructor(mediaDir: string) {
    this.mediaDir = mediaDir;
  }

  async parse(message: JsonObj, client: ILinkClient): Promise<ContentPart[]> {
    const texts: string[] = [];
    const parts: ContentPart[] = [];
    const items = Array.isArray(message.item_list)
      ? (message.item_list as JsonObj[])
      : [];
    for (const item of items) {
      await this.item(item, client, texts, parts, false);
      const ref = record(item.ref_msg);
      if (Object.keys(ref).length > 0) {
        await this.item(record(ref.message_item), client, texts, parts, true);
      }
    }
    const text = texts.join("\n").trim();
    if (text) parts.unshift({ type: "text", text });
    return parts;
  }

  private async item(
    item: JsonObj,
    client: ILinkClient,
    texts: string[],
    parts: ContentPart[],
    quoted: boolean,
  ): Promise<void> {
    const kind = typeof item.type === "number" ? item.type : 0;
    const add = (text: string) => {
      if (quoted) texts.unshift(text);
      else texts.push(text);
    };

    if (kind === 1) {
      const text = String(record(item.text_item).text ?? "").trim();
      if (
        text &&
        (quoted ||
          !FILENAME_EXTENSIONS.some((ext) => text.toLowerCase().endsWith(ext)))
      ) {
        add(quoted ? `[quoted message: ${text}]` : text);
      }
    } else if (kind === 3) {
      const voice = record(item.voice_item);
      const transcription = String(
        record(voice.text_item).text ?? voice.text ?? "",
      ).trim();
      if (transcription) {
        add(quoted ? `[quoted voice: ${transcription}]` : transcription);
      } else {
        add(
          quoted
            ? "[quoted voice: no transcription]"
            : "[voice: no transcription]",
        );
      }
    } else if (kind === 2 || kind === 4 || kind === 5) {
      const spec = MEDIA[kind] as {
        name: string;
        defaultName: string;
        locator: string;
      };
      const mediaItem = record(item[`${spec.name}_item`]);
      const media = record(mediaItem.media);
      const encrypted = String(media.encrypt_query_param ?? "");
      let key = String(media.aes_key ?? "");
      if (
        kind === 2 &&
        typeof mediaItem.aeskey === "string" &&
        mediaItem.aeskey
      ) {
        key = Buffer.from(mediaItem.aeskey, "hex").toString("base64");
      }
      const label = `${quoted ? "quoted " : ""}${spec.name}`;
      if (!encrypted) {
        console.warn(`WeChat ${label} missing media locator`);
        add(`[${label}: no url]`);
        return;
      }
      const filename = String(mediaItem.file_name ?? spec.defaultName);
      const path = await this.download(client, "", key, filename, encrypted);
      if (path) {
        const part: Record<string, unknown> = {
          type: spec.name,
          [spec.locator]: path,
        };
        parts.push(part as unknown as ContentPart);
      } else {
        add(`[${label}: download failed]`);
      }
    } else if (!quoted || kind !== 0) {
      add(
        quoted
          ? `[quoted message: unsupported type ${kind}]`
          : `[unsupported type: ${kind}]`,
      );
    }
  }

  async download(
    client: ILinkClient,
    url: string,
    aesKey = "",
    filename = "file.bin",
    encrypted = "",
  ): Promise<string | null> {
    try {
      const data = await client.downloadMedia(url, aesKey, encrypted);
      mkdirSync(this.mediaDir, { recursive: true });
      const safeName = filename.replace(/[^A-Za-z0-9._-]/g, "") || "media";
      const digest = createHash("md5")
        .update(encrypted || url)
        .digest("hex")
        .slice(0, 8);
      const path = join(this.mediaDir, `wechat_${digest}_${safeName}`);
      writeFileSync(path, data);
      return path;
    } catch (exc) {
      console.warn(
        `WeChat media error (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      return null;
    }
  }
}
