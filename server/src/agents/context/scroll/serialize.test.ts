import { describe, expect, test } from "bun:test";
import { textMsg } from "../../../agentscope/message.ts";
import type { Msg } from "../../../agentscope/message.ts";
import {
  extractHeadline,
  flushHeadlineDelta,
  msgToEntries,
  newHeadlineDeltaState,
  stripHeadline,
  stripHeadlineDelta,
} from "./serialize.ts";

describe("headline protocol", () => {
  test("extractHeadline trims and caps", () => {
    expect(extractHeadline("x\n⟦  My Headline  ⟧\ny")).toBe("My Headline");
    expect(extractHeadline("⟦ a ⟧\n⟦ b ⟧")).toBeNull();
    expect(stripHeadline("ok\n⟦ a ⟧\n⟦ b ⟧")).toBe("ok");
    expect(extractHeadline("no fence")).toBeNull();
    expect(extractHeadline("⟦   ⟧")).toBeNull();
    expect(extractHeadline(null)).toBeNull();
    const long = extractHeadline(`⟦${"x".repeat(3000)}⟧`);
    expect(long).toHaveLength(2000);
  });

  test("stripHeadline removes complete and trailing-unfinished fences", () => {
    expect(stripHeadline("text\n⟦ My Headline ⟧\n\n\n\nmore")).toBe(
      "text\n\nmore",
    );
    expect(stripHeadline("text\n⟦ unfinished protocol")).toBe("text");
    expect(stripHeadline("plain")).toBe("plain");
    expect(stripHeadline("")).toBe("");
  });

  test("delta streaming hides fence split across chunks", () => {
    let state = newHeadlineDeltaState();
    const chunks = [
      "Hello ",
      "<!-- ⟦ head",
      "line here ⟧ -->",
      " world",
      "\n⟦ second",
      " headline ⟧",
      " tail",
    ];
    const outs: string[] = [];
    for (const c of chunks) {
      const [out, s] = stripHeadlineDelta(c, state);
      outs.push(out);
      state = s;
    }
    expect(outs).toEqual(["Hello ", "", "", " world", "", "", " tail"]);
    expect(flushHeadlineDelta(state)).toBe("");
  });

  test("delta flush releases unconfirmed prefix", () => {
    let state = newHeadlineDeltaState();
    const [out, s] = stripHeadlineDelta("abc <", state);
    state = s;
    expect(out).toBe("abc ");
    expect(flushHeadlineDelta(state)).toBe("<");
    expect(state.pending).toBe("");
  });
});

describe("msgToEntries", () => {
  test("assistant turn with tool call: headline, tool refs, AS-shaped blocks", () => {
    const msg = textMsg("assistant", "answer\n⟦ milestone done ⟧");
    msg.content = [
      { type: "text", text: "answer\n⟦ milestone done ⟧" },
      {
        type: "tool_use",
        id: "c1",
        name: "shell",
        input: { cmd: "ls" },
        state: "finished",
      },
    ];
    const entries = msgToEntries(msg);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("model_turn");
    expect(entries[0]?.headline).toBe("milestone done");
    expect(entries[0]?.name).toBe("shell");
    expect(entries[0]?.toolCallId).toBe("c1");
    expect(entries[0]?.blocks?.[1]?.["type"]).toBe("tool_call");
  });

  test("user tool_result becomes its own row with flattened content", () => {
    const msg = textMsg("user", "");
    msg.content = [
      {
        type: "tool_result",
        id: "c1",
        name: "shell",
        output: "file-a\nfile-b",
        state: "success",
      },
    ];
    const entries = msgToEntries(msg);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("tool_result");
    expect(entries[0]?.content).toBe("file-a\nfile-b");
    expect(entries[0]?.toolState).toBe("success");
  });

  test("media-only turn stores media ref as content", () => {
    const msg: Msg = textMsg("user", "");
    msg.content = [
      {
        type: "image",
        source: {
          type: "url",
          url: "file:///tmp/x.png",
          media_type: "image/png",
        },
        filename: "x.png",
      },
    ];
    const entries = msgToEntries(msg);
    expect(entries[0]?.content).toBe("[image: x.png — file:///tmp/x.png]");
    expect(entries[0]?.blocks?.[0]?.["type"]).toBe("data");
  });

  test("metadata persists only tag and tool-call extras", () => {
    const msg = textMsg("user", "hi");
    msg.metadata = {
      qwenpaw_tag: "auto_continue",
      other: "drop-me",
      _qwenpaw_tool_call_extras: { c1: { signature: "s" } },
    };
    const entries = msgToEntries(msg);
    expect(entries[0]?.metadata["qwenpaw_tag"]).toBe("auto_continue");
    expect(entries[0]?.metadata["other"]).toBeUndefined();
    expect(
      (
        entries[0]?.metadata["_qwenpaw_tool_call_extras"] as Record<
          string,
          unknown
        >
      )["c1"],
    ).toEqual({ signature: "s" });
  });

  test("tool result with image output flattens to media ref", () => {
    const msg = textMsg("user", "");
    msg.content = [
      {
        type: "tool_result",
        id: "c9",
        name: "shot",
        output: [
          { type: "text", text: "captured" },
          {
            type: "image",
            source: {
              type: "url",
              url: "file:///tmp/s.png",
              media_type: "image/png",
            },
          },
        ],
        state: "success",
      },
    ];
    const entries = msgToEntries(msg);
    expect(entries[0]?.content).toContain("captured");
    expect(entries[0]?.content).toContain("[image: file:///tmp/s.png]");
  });
});
