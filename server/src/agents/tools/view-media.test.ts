import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock } from "../../agentscope/message.ts";
import type { ToolContext } from "../../agentscope/toolkit.ts";
import {
  freezeImageBytes,
  freezeLocalImage,
  validateImageBytes,
} from "../utils/image-freezing.ts";
import {
  isGlobalIp,
  remoteImageDownloadMaxBytes,
  resolveRemoteImageTarget,
  viewAudioTool,
  viewImageTool,
  viewVideoTool,
} from "./view-media.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

let dir: string;
let ctx: ToolContext;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-viewmedia-"));
  ctx = { workspaceDir: dir, projectDirs: [dir] };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function blocks(out: string | ContentBlock[]): ContentBlock[] {
  expect(Array.isArray(out)).toBe(true);
  return out as ContentBlock[];
}

describe("image freezing (Bun.Image)", () => {
  test("validates and freezes PNG as base64", async () => {
    const [mediaType, err] = await validateImageBytes(PNG_1X1, "x.png");
    expect(err).toBeNull();
    expect(mediaType).toBe("image/png");
    const [frozen, freezeErr] = await freezeImageBytes(PNG_1X1, "x.png");
    expect(freezeErr).toBeNull();
    expect(frozen?.source).toEqual({
      type: "base64",
      data: PNG_1X1.toString("base64"),
      media_type: "image/png",
    });
  });

  test("invalid bytes and oversized inputs error like Python", async () => {
    const [m1, e1] = await validateImageBytes(
      Buffer.from("not an image at all"),
      "bad.png",
    );
    expect(m1).toBeNull();
    expect(e1).toContain("is not a valid image");
    const [f2, e2] = await freezeImageBytes(PNG_1X1, "x.png", 10);
    expect(f2).toBeNull();
    expect(e2).toBe("Error: x.png exceeds the 10-byte image limit.");
  });

  test("BMP converts to PNG", async () => {
    // Minimal 1x1 24-bit BMP (54-byte header + one BGR pixel + padding).
    const bmp = Buffer.alloc(58);
    bmp.write("BM", 0, "ascii");
    bmp.writeUInt32LE(58, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(1, 18);
    bmp.writeInt32LE(1, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(4, 34);
    bmp[54] = 0x11;
    bmp[55] = 0x22;
    bmp[56] = 0x33;
    expect(bmp.subarray(0, 2).toString("ascii")).toBe("BM");
    const path = join(dir, "img.bmp");
    writeFileSync(path, bmp);
    const [frozen, err] = await freezeLocalImage(path);
    expect(err).toBeNull();
    expect(frozen?.source.type).toBe("base64");
    if (frozen?.source.type === "base64") {
      expect(frozen.source.media_type).toBe("image/png");
      const decoded = Buffer.from(frozen.source.data, "base64");
      expect(
        decoded.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
      ).toBe(true);
    }
  });
});

describe("view_image local", () => {
  test("loads PNG with base64 block and text", async () => {
    writeFileSync(join(dir, "shot.png"), PNG_1X1);
    const out = blocks(await viewImageTool({ image_path: "shot.png" }, ctx));
    expect(out[0]?.type).toBe("image");
    expect(out[1]).toEqual({ type: "text", text: "Image loaded: shot.png" });
  });

  test("missing file and unsupported format texts", async () => {
    expect(await viewImageTool({ image_path: "nope.png" }, ctx)).toBe(
      "Error: nope.png does not exist or is not a file.",
    );
    writeFileSync(join(dir, "notes.txt"), "hello");
    expect(await viewImageTool({ image_path: "notes.txt" }, ctx)).toBe(
      "Error: notes.txt is not a supported image format.",
    );
    writeFileSync(join(dir, "fake.png"), "not really png");
    const out = await viewImageTool({ image_path: "fake.png" }, ctx);
    expect(String(out)).toContain("is not a valid image");
  });

  test("multimodal hints: explicit unsupported vs unknown+probe-failed", async () => {
    writeFileSync(join(dir, "shot.png"), PNG_1X1);
    const explicit = blocks(
      await viewImageTool(
        { image_path: "shot.png" },
        { ...ctx, multimodalStatus: () => false },
      ),
    );
    expect(JSON.stringify(explicit[1])).toContain(
      "the current model does not support multimodal input",
    );
    const unknown = blocks(
      await viewImageTool(
        { image_path: "shot.png" },
        {
          ...ctx,
          multimodalStatus: () => null,
          probeMultimodal: async () => false,
        },
      ),
    );
    expect(JSON.stringify(unknown[1])).toContain(
      "does not appear to support multimodal",
    );
    const probed = blocks(
      await viewImageTool(
        { image_path: "shot.png" },
        {
          ...ctx,
          multimodalStatus: () => null,
          probeMultimodal: async () => true,
        },
      ),
    );
    expect(probed[1]).toEqual({ type: "text", text: "Image loaded: shot.png" });
  });

  test("remote URL to localhost is rejected before download", async () => {
    const out = await viewImageTool(
      { image_path: "http://localhost:9/secret.png" },
      ctx,
    );
    expect(out).toBe(
      "Error: failed to load remote image: remote image URL targets a non-public address",
    );
  });
});

describe("view_video", () => {
  test("local file stages a video block; URL passes through", async () => {
    writeFileSync(join(dir, "clip.mp4"), Buffer.from([0, 0, 0, 1]));
    const local = blocks(await viewVideoTool({ video_path: "clip.mp4" }, ctx));
    expect(local[0]?.type).toBe("video");
    expect(local[1]).toEqual({ type: "text", text: "Video loaded: clip.mp4" });

    const remote = blocks(
      await viewVideoTool(
        { video_path: "https://cdn.example.com/clip.mp4" },
        ctx,
      ),
    );
    expect(remote[0]).toMatchObject({
      type: "video",
      source: {
        type: "url",
        url: "https://cdn.example.com/clip.mp4",
        media_type: "video/mp4",
      },
    });
    expect(remote[1]).toEqual({
      type: "text",
      text: "Video loaded from URL: https://cdn.example.com/clip.mp4",
    });
  });

  test("unsupported extension rejected", async () => {
    writeFileSync(join(dir, "song.mp3"), Buffer.from([1, 2, 3]));
    expect(await viewVideoTool({ video_path: "song.mp3" }, ctx)).toBe(
      "Error: song.mp3 is not a supported video format.",
    );
  });
});

describe("view_audio", () => {
  test("auto mode without transcription seam gives disabled guidance", async () => {
    writeFileSync(join(dir, "voice.mp3"), Buffer.from([1, 2, 3]));
    const out = await viewAudioTool({ audio_path: "voice.mp3" }, ctx);
    expect(String(out)).toContain("audio transcription is not configured");
    expect(String(out)).toContain("audio_mode=native");
  });

  test("auto mode with transcript seam returns transcript text", async () => {
    writeFileSync(join(dir, "voice.mp3"), Buffer.from([1, 2, 3]));
    const out = await viewAudioTool(
      { audio_path: "voice.mp3" },
      {
        ...ctx,
        transcribeAudio: async () => "hello from audio",
      },
    );
    expect(out).toBe("[Audio transcript of voice.mp3]:\nhello from audio");
  });

  test("auto mode failure with configured provider names it", async () => {
    writeFileSync(join(dir, "voice.mp3"), Buffer.from([1, 2, 3]));
    const out = await viewAudioTool(
      { audio_path: "voice.mp3" },
      {
        ...ctx,
        transcriptionProviderType: "whisper_api",
        transcribeAudio: async () => null,
      },
    );
    expect(String(out)).toContain("(whisper_api) is working correctly");
  });

  test("native mode: wav direct, conversion seam, conversion failure", async () => {
    writeFileSync(join(dir, "a.wav"), Buffer.from([1]));
    const wav = blocks(
      await viewAudioTool(
        { audio_path: "a.wav" },
        { ...ctx, audioMode: "native" },
      ),
    );
    expect(wav[0]?.type).toBe("audio");
    expect(wav[1]).toEqual({
      type: "text",
      text: "Audio loaded in native mode: a.wav",
    });

    writeFileSync(join(dir, "a.flac"), Buffer.from([2]));
    const failed = await viewAudioTool(
      { audio_path: "a.flac" },
      {
        ...ctx,
        audioMode: "native",
        convertAudioToWav: async () => null,
      },
    );
    expect(String(failed)).toContain("audio conversion failed for a.flac");

    const convertedPath = join(dir, "a-converted.wav");
    writeFileSync(convertedPath, Buffer.from([3]));
    const converted = blocks(
      await viewAudioTool(
        { audio_path: "a.flac" },
        {
          ...ctx,
          audioMode: "native",
          convertAudioToWav: async () => convertedPath,
        },
      ),
    );
    expect(converted[0]?.type).toBe("audio");
    expect(converted[1]).toEqual({
      type: "text",
      text: "Audio loaded in native mode: a.flac",
    });
  });
});

describe("remote image target validation", () => {
  test("isGlobalIp matches Python ipaddress.is_global for common ranges", () => {
    expect(isGlobalIp("93.184.216.34")).toBe(true);
    expect(isGlobalIp("10.0.0.1")).toBe(false);
    expect(isGlobalIp("127.0.0.1")).toBe(false);
    expect(isGlobalIp("192.168.1.1")).toBe(false);
    expect(isGlobalIp("172.16.0.5")).toBe(false);
    expect(isGlobalIp("169.254.1.1")).toBe(false);
    expect(isGlobalIp("100.64.0.1")).toBe(false);
    expect(isGlobalIp("8.8.8.8")).toBe(true);
    expect(isGlobalIp("::1")).toBe(false);
    expect(isGlobalIp("fe80::1")).toBe(false);
    expect(isGlobalIp("2606:4700:4700::1111")).toBe(true);
  });

  test("credentials, scheme and private resolution rejected; public pinned", async () => {
    const fakeLookup = async (host: string): Promise<string[]> => {
      if (host === "example.com") return ["93.184.216.34"];
      if (host === "internal.example.com") return ["10.0.0.9"];
      throw new Error("ENOTFOUND");
    };
    expect(
      await resolveRemoteImageTarget(
        "https://user:pw@example.com/a.png",
        fakeLookup,
      ),
    ).toEqual([null, "remote image URL must not contain credentials"]);
    expect(
      await resolveRemoteImageTarget("ftp://example.com/a.png", fakeLookup),
    ).toEqual([null, "remote image URL must use HTTP or HTTPS"]);
    expect(
      await resolveRemoteImageTarget(
        "https://internal.example.com/a.png",
        fakeLookup,
      ),
    ).toEqual([null, "remote image URL targets a non-public address"]);
    expect(
      await resolveRemoteImageTarget(
        "https://missing.invalid/a.png",
        fakeLookup,
      ),
    ).toEqual([null, "remote image host could not be resolved"]);

    const [target, err] = await resolveRemoteImageTarget(
      "https://example.com:8443/a/b.png?x=1",
      fakeLookup,
    );
    expect(err).toBeNull();
    expect(target?.requestUrl).toBe("https://93.184.216.34:8443/a/b.png?x=1");
    expect(target?.hostHeader).toBe("example.com:8443");
    expect(target?.serverHostname).toBe("example.com");
  });

  test("download limit env parsing follows Python defaults", () => {
    expect(remoteImageDownloadMaxBytes({})).toBe(50 * 1024 * 1024);
    expect(
      remoteImageDownloadMaxBytes({
        QWENPAW_REMOTE_IMAGE_DOWNLOAD_MAX_MB: "2",
      }),
    ).toBe(2 * 1024 * 1024);
    expect(
      remoteImageDownloadMaxBytes({
        QWENPAW_REMOTE_IMAGE_DOWNLOAD_MAX_MB: "0",
      }),
    ).toBe(50 * 1024 * 1024);
    expect(
      remoteImageDownloadMaxBytes({
        QWENPAW_REMOTE_IMAGE_DOWNLOAD_MAX_MB: "junk",
      }),
    ).toBe(50 * 1024 * 1024);
  });
});
