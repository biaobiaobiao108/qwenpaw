import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Msg } from "../../agentscope/message.ts";
import { textMsg } from "../../agentscope/message.ts";
import {
  downloadFileFromBase64,
  formatUploadedFileHint,
  localFileUrl,
  mediaTypeFromPath,
  processFileAndMediaBlocksInMessage,
  quoteDisplayFilename,
  resolveLocalPath,
} from "./message-processing.ts";

let dir: string;
let downloads: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-msgproc-"));
  downloads = join(dir, "downloads");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function userMsgWith(blocks: Msg["content"]): Msg {
  const msg = textMsg("user", "");
  msg.content = blocks;
  return msg;
}

describe("download helpers", () => {
  test("base64 download writes bytes and hash fallback name", async () => {
    const data = Buffer.from("hello file").toString("base64");
    const path = await downloadFileFromBase64({
      data,
      filename: "note.txt",
      downloadDir: downloads,
    });
    expect(readFileSync(path, "utf8")).toBe("hello file");
    const path2 = await downloadFileFromBase64({
      data,
      downloadDir: downloads,
    });
    expect(path2).toMatch(/file_[0-9a-f]{32}$/);
  });

  test("resolveLocalPath: file url, plain path, remote null, empty throws", () => {
    const file = join(dir, "x.bin");
    writeFileSync(file, "data");
    expect(resolveLocalPath(`file://${file}`)).toBe(file);
    expect(resolveLocalPath(file)).toBe(file);
    expect(resolveLocalPath("https://example.com/x.bin")).toBeNull();
    const empty = join(dir, "empty.bin");
    writeFileSync(empty, "");
    expect(() => resolveLocalPath(`file://${empty}`)).toThrow(
      "Local file is empty",
    );
  });

  test("mediaTypeFromPath mapping and defaults", () => {
    expect(mediaTypeFromPath("a.MP3")).toBe("audio/mp3");
    expect(mediaTypeFromPath("a.m4a")).toBe("audio/mp4");
    expect(mediaTypeFromPath("a.xyz")).toBe("audio/octet-stream");
  });

  test("quoteDisplayFilename mirrors Python quoting", () => {
    expect(quoteDisplayFilename("report.pdf")).toBe('"report.pdf"');
    expect(quoteDisplayFilename("a/b/c.txt")).toBe('"c.txt"');
    expect(quoteDisplayFilename("..")).toBeNull();
    expect(quoteDisplayFilename(42)).toBeNull();
    expect(quoteDisplayFilename("ab.txt")).toContain("\\u0001");
  });

  test("hint formatting zh/en with filename suffix", () => {
    expect(formatUploadedFileHint("/tmp/f.pdf", "f.pdf", "zh")).toBe(
      '用户上传文件 "f.pdf"，已经下载到 /tmp/f.pdf',
    );
    expect(formatUploadedFileHint("/tmp/f.pdf", null, "en")).toBe(
      "User uploaded a file, downloaded to /tmp/f.pdf",
    );
  });

  test("localFileUrl escapes hash", () => {
    expect(localFileUrl(join(dir, "a#b.txt"))).toContain("a%23b.txt");
  });
});

describe("processFileAndMediaBlocksInMessage", () => {
  test("base64 image block downloads, rewrites to file://, inserts hint after block", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const msg = userMsgWith([
      { type: "text", text: "look" },
      {
        type: "image",
        source: {
          type: "base64",
          data: png.toString("base64"),
          media_type: "image/png",
        },
        filename: "pic.png",
      },
      { type: "text", text: "end" },
    ]);
    await processFileAndMediaBlocksInMessage([msg], {
      downloadDir: downloads,
      language: "en",
      freezeImages: async () => 0,
    });
    const image = msg.content[1] as { source: { type: string; url?: string } };
    expect(image.source.type).toBe("url");
    expect(image.source.url).toContain("file://");
    const localPath = image.source.url!.replace("file://", "");
    expect(readFileSync(localPath)).toEqual(png);
    const hint = msg.content[2] as { type: string; text?: string };
    expect(hint.type).toBe("text");
    expect(hint.text).toContain("User uploaded a file");
    expect(msg.content[3]).toEqual({ type: "text", text: "end" });
  });

  test("file:// image block gets filename hint without re-download", async () => {
    const file = join(dir, "shot.png");
    writeFileSync(file, Buffer.from([1, 2, 3]));
    const msg = userMsgWith([
      {
        type: "image",
        source: { type: "url", url: `file://${file}` },
        filename: "shot.png",
      },
    ]);
    await processFileAndMediaBlocksInMessage([msg], {
      downloadDir: downloads,
      language: "zh",
      freezeImages: async () => 0,
    });
    expect(msg.content).toHaveLength(2);
    const hint = msg.content[1] as { text?: string };
    expect(hint.text).toContain('"shot.png"');
    expect(hint.text).toContain("用户上传文件");
  });

  test("audio auto mode: transcription replaces block, no hint", async () => {
    const b64 = Buffer.from("fake-audio").toString("base64");
    const msg = userMsgWith([
      {
        type: "audio",
        source: { type: "base64", data: b64, media_type: "audio/mp3" },
        filename: "voice.mp3",
      },
    ]);
    await processFileAndMediaBlocksInMessage([msg], {
      downloadDir: downloads,
      audioMode: "auto",
      transcribeAudio: async () => "hello transcript",
      freezeImages: async () => 0,
    });
    expect(msg.content).toEqual([
      { type: "text", text: "[Voice message]: hello transcript" },
    ]);
  });

  test("audio auto mode without transcription keeps placeholder plus hint", async () => {
    const b64 = Buffer.from("fake-audio").toString("base64");
    const msg = userMsgWith([
      {
        type: "audio",
        source: { type: "base64", data: b64, media_type: "audio/mp3" },
        filename: "voice.mp3",
      },
    ]);
    await processFileAndMediaBlocksInMessage([msg], {
      downloadDir: downloads,
      language: "en",
      audioMode: "auto",
      transcribeAudio: async () => null,
      freezeImages: async () => 0,
    });
    expect(msg.content[0]).toEqual({
      type: "text",
      text: "[Voice message]: (audio file received)",
    });
    expect(msg.content).toHaveLength(2);
    expect((msg.content[1] as { text?: string }).text).toContain(
      "User uploaded a file",
    );
  });

  test("audio native mode with mp3 keeps url block with media_type", async () => {
    const b64 = Buffer.from("fake-audio").toString("base64");
    const msg = userMsgWith([
      {
        type: "audio",
        source: { type: "base64", data: b64, media_type: "audio/mp3" },
        filename: "voice.mp3",
      },
    ]);
    await processFileAndMediaBlocksInMessage([msg], {
      downloadDir: downloads,
      audioMode: "native",
      convertAudioToWav: async () => null,
      freezeImages: async () => 0,
    });
    const block = msg.content[0] as {
      type: string;
      source: { type: string; url?: string; media_type?: string };
    };
    expect(block.type).toBe("audio");
    expect(block.source.media_type).toBe("audio/mp3");
    expect(block.source.url).toContain("file://");
  });

  test("audio native unsupported format yields conversion placeholder", async () => {
    const b64 = Buffer.from("fake-audio").toString("base64");
    const msg = userMsgWith([
      {
        type: "audio",
        source: { type: "base64", data: b64, media_type: "audio/amr" },
        filename: "voice.amr",
      },
    ]);
    await processFileAndMediaBlocksInMessage([msg], {
      downloadDir: downloads,
      audioMode: "native",
      convertAudioToWav: async () => null,
      freezeImages: async () => 0,
    });
    expect(msg.content).toEqual([
      {
        type: "text",
        text: "[Voice message]: (audio conversion failed, install ffmpeg to enable native audio)",
      },
    ]);
  });

  test("file block with unknown source becomes error text block", async () => {
    const msg = userMsgWith([
      {
        type: "file",
        source: { type: "base64", data: "" },
        filename: "empty.bin",
      },
    ]);
    await processFileAndMediaBlocksInMessage([msg], {
      downloadDir: downloads,
      freezeImages: async () => 0,
    });
    expect(msg.content[0]).toEqual({
      type: "text",
      text: "[Error: Unknown file source type or empty data]",
    });
  });

  test("remote url downloads via fetch and .file suffix replaced by content type", async () => {
    const pdf = Buffer.from("%PDF-1.7 fake");
    const fetchFn = (async () =>
      new Response(pdf, {
        headers: { "content-type": "application/pdf" },
      })) as unknown as typeof fetch;
    const msg = userMsgWith([
      {
        type: "file",
        source: { type: "url", url: "https://example.com/download.file" },
      },
    ]);
    await processFileAndMediaBlocksInMessage([msg], {
      downloadDir: downloads,
      fetchFn,
      freezeImages: async () => 0,
    });
    const block = msg.content[0] as {
      source: { url?: string };
      filename?: string;
    };
    expect(block.source.url).toContain("download.pdf");
    expect(block.filename).toBe("download.pdf");
    expect(existsSync(block.source.url!.replace("file://", ""))).toBe(true);
  });
});
