import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  prepareConsoleRegeneration,
  repairInvalidHistoryImages,
  stampConsoleTurn,
} from "./console-turn-state.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function contextData() {
  return {
    state: {
      context: [
        {
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "first" }],
          metadata: { qwenpaw_client_message_id: "c1" },
        },
        {
          id: "a1",
          role: "assistant",
          content: [{ type: "text", text: "answer" }],
          metadata: {},
        },
        {
          id: "u2",
          role: "user",
          content: [{ type: "text", text: "second" }],
          metadata: { qwenpaw_client_message_id: "c2" },
        },
        {
          id: "a2",
          role: "assistant",
          content: [{ type: "text", text: "answer2" }],
          metadata: {},
        },
      ] as Array<Record<string, unknown>>,
      scroll: { index: { session_id: "s" } },
    },
  };
}

describe("console-turn-state", () => {
  test("stampConsoleTurn stamps terminal status on matching user turn", () => {
    const data = contextData();
    stampConsoleTurn(
      data,
      {
        channel: "console",
        input: [{ metadata: { qwenpaw_client_message_id: "c2" } }],
      },
      "failed",
      new Error("boom"),
    );
    const msg = data.state.context[2] as Record<string, unknown>;
    const meta = msg["metadata"] as Record<string, unknown>;
    expect(meta["qwenpaw_turn_state"]).toEqual({
      status: "failed",
      error: { code: "Error", message: "boom" },
    });
    // non-console channels are untouched
    const data2 = contextData();
    stampConsoleTurn(
      data2,
      {
        channel: "telegram",
        input: [{ metadata: { qwenpaw_client_message_id: "c1" } }],
      },
      "completed",
    );
    const meta2 = (data2.state.context[0] as Record<string, unknown>)[
      "metadata"
    ] as Record<string, unknown>;
    expect(meta2["qwenpaw_turn_state"]).toBeUndefined();
  });

  test("regeneration rewinds only the last user turn", () => {
    const data = contextData();
    prepareConsoleRegeneration(data, {
      channel: "console",
      request_context: { qwenpaw_regenerate_from: "c2" },
    });
    expect(data.state.context.map((m) => m["id"])).toEqual(["u1", "a1"]);
    expect((data.state as Record<string, unknown>)["scroll"]).toBeUndefined();

    // not the last user turn anymore
    const data2 = contextData();
    expect(() =>
      prepareConsoleRegeneration(data2, {
        channel: "console",
        request_context: { qwenpaw_regenerate_from: "c1" },
      }),
    ).toThrow("no longer the last turn");

    // dict target by message id
    const data3 = contextData();
    prepareConsoleRegeneration(data3, {
      channel: "console",
      request_context: { qwenpaw_regenerate_from: { message_id: "u2" } },
    });
    expect(data3.state.context).toHaveLength(2);

    // unknown target: the last user turn does not match (Python raises
    // "no longer the last turn" for any non-last target)
    const data4 = contextData();
    expect(() =>
      prepareConsoleRegeneration(data4, {
        channel: "console",
        request_context: { qwenpaw_regenerate_from: "nope" },
      }),
    ).toThrow("no longer the last turn");
    expect(() =>
      prepareConsoleRegeneration(
        { state: { context: [], scroll: {} } },
        {
          channel: "console",
          request_context: { qwenpaw_regenerate_from: "c1" },
        },
      ),
    ).toThrow("not found");
    expect(() =>
      prepareConsoleRegeneration(data4, {
        channel: "telegram",
        request_context: { qwenpaw_regenerate_from: "c2" },
      }),
    ).toThrow("only supported for console");
  });

  test("repairInvalidHistoryImages quarantines corrupt local images", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-img-"));
    dirs.push(dir);
    const goodPath = join(dir, "good.png");
    const badPath = join(dir, "bad.png");
    // 1x1 PNG
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64",
    );
    writeFileSync(goodPath, png);
    writeFileSync(badPath, Buffer.from("not an image"));
    const badBlock = {
      type: "image",
      source: {
        type: "url",
        url: `file://${badPath}`,
        media_type: "image/png",
      },
    };
    const goodBlock = {
      type: "image",
      source: {
        type: "url",
        url: `file://${goodPath}`,
        media_type: "image/png",
      },
    };
    const remoteBlock = {
      type: "image",
      source: {
        type: "url",
        url: "https://x.test/a.png",
        media_type: "image/png",
      },
    };
    const data = {
      state: {
        context: [
          {
            id: "u1",
            role: "user",
            content: [badBlock, goodBlock, remoteBlock],
            metadata: {},
          },
        ],
      },
    };
    await repairInvalidHistoryImages(data);
    const message = data.state.context[0] as Record<string, unknown>;
    const content = message["content"] as Array<Record<string, unknown>>;
    expect(content[0]?.["text"]).toContain("damaged");
    expect(content[1]).toBe(goodBlock);
    expect(content[2]).toBe(remoteBlock);
    const meta = message["metadata"] as Record<string, unknown>;
    expect(meta["qwenpaw_invalid_images"]).toEqual([badBlock]);
  });
});
