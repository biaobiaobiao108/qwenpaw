import { describe, expect, test } from "bun:test";
import {
  ensureUrlScheme,
  mediaTypeToBlockType,
  requestInputToMsgs,
  requestMessageMetadata,
} from "./message-convert.ts";

describe("message-convert", () => {
  test("ensureUrlScheme maps local paths and leaves remote urls", () => {
    expect(ensureUrlScheme("https://example.com/a.png")).toBe(
      "https://example.com/a.png",
    );
    expect(ensureUrlScheme("/tmp/a b.png")).toBe(
      "file:///tmp/a%20b.png".replace("%20", " "),
    );
    expect(ensureUrlScheme("/tmp/a%23b.png")).toBe(
      "file:///tmp/a#b.png".replace("#", "%23"),
    );
    expect(ensureUrlScheme("relative/path.png")).toBe("relative/path.png");
  });

  test("metadata strips client overrides and tags user messages", () => {
    const meta = requestMessageMetadata(
      "user",
      {
        qwenpaw_original_user_content: [{ evil: true }],
        qwenpaw_turn_state: { status: "failed" },
        keep: 1,
      },
      [{ type: "text", text: "hi" }],
    );
    expect(meta["keep"]).toBe(1);
    expect(meta["qwenpaw_original_user_content"]).toBeUndefined();
    expect(meta["qwenpaw_turn_state"]).toBeUndefined();
    expect(meta["qwenpaw_tag"]).toBe("external_user_query");
    expect(requestMessageMetadata("assistant", { a: 1 }, [])).toEqual({});
  });

  test("file content preserves original user content", () => {
    const meta = requestMessageMetadata("user", {}, [
      { type: "file", file_url: "file:///tmp/a.txt", file_name: "a.txt" },
      { type: "text", text: "see attached" },
    ]);
    const original = meta["qwenpaw_original_user_content"] as unknown[];
    expect(original).toHaveLength(2);
  });

  test("media type mapping", () => {
    expect(mediaTypeToBlockType("image/png")).toBe("image");
    expect(mediaTypeToBlockType("video/mp4")).toBe("video");
    expect(mediaTypeToBlockType("audio/mpeg")).toBe("audio");
    expect(mediaTypeToBlockType("application/pdf")).toBe("data");
    expect(mediaTypeToBlockType(null)).toBe("data");
  });

  test("request input converts text and media, drops empty", () => {
    const msgs = requestInputToMsgs([
      {
        id: "u1",
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", image_url: "https://x.test/cat.png" },
          { type: "audio", data: "https://x.test/a.mp3" },
        ],
        metadata: {},
      },
      { id: "skip", role: "user", content: [{ type: "text", text: "" }] },
      {
        id: "t1",
        role: "tool",
        content: [{ type: "text", text: "tool text" }],
      },
    ]);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.content).toHaveLength(3);
    const image = msgs[0]?.content[1] as { source?: { media_type?: string } };
    expect(image.source?.media_type).toBe("image/png");
    expect(msgs[1]?.role).toBe("assistant");
    expect((msgs[0]?.metadata as Record<string, unknown>)["qwenpaw_tag"]).toBe(
      "external_user_query",
    );
  });

  test("file blocks become octet-stream data blocks", () => {
    const msgs = requestInputToMsgs([
      {
        id: "u1",
        role: "user",
        content: [
          {
            type: "file",
            file_url: "/tmp/report.pdf",
            file_name: "report.pdf",
          },
        ],
      },
    ]);
    const block = msgs[0]?.content[0] as unknown as Record<string, unknown>;
    expect(block["type"]).toBe("file");
    expect((block["source"] as Record<string, unknown>)["media_type"]).toBe(
      "application/octet-stream",
    );
    expect((block["source"] as Record<string, unknown>)["url"]).toContain(
      "file://",
    );
  });
});
