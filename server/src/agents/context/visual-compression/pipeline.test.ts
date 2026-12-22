import { describe, expect, test } from "bun:test";
import type { ContentBlock, Msg } from "../../../agentscope/message.ts";
import { effortPreset } from "./config.ts";
import {
  countTextTokens,
  estimateImageTokens,
  profitable,
  RequestBudget,
} from "./pipeline/budget.ts";
import { compressHistory, planHistory } from "./pipeline/history.ts";
import {
  blockText,
  dataBlocks,
  inspectMedia,
  messageSegments,
} from "./pipeline/messages.ts";
import { extractFactEntries, factsheetText } from "./pipeline/precision.ts";
import { CompressionReceipt, recordPages } from "./pipeline/receipt.ts";
import { transformModelRequest } from "./pipeline/request.ts";
import { applyVisualCompression } from "./runtime/middleware.ts";
import { renderTextPages } from "./renderer.ts";

describe("budget", () => {
  test("countTextTokens uses UTF-8 bytes with round-half-up and min 1", () => {
    expect(countTextTokens("")).toBe(0);
    expect(countTextTokens("a")).toBe(1);
    expect(countTextTokens("abcd")).toBe(1);
    expect(countTextTokens("abcde")).toBe(1);
    expect(countTextTokens("héllo wörld")).toBe(3);
    expect(countTextTokens("中文中文")).toBe(3);
  });

  test("estimateImageTokens prices patches with the 1.10 safety margin", () => {
    expect(
      estimateImageTokens([
        { width: 1568, height: 728 },
        { width: 100, height: 100 },
      ]),
    ).toBe(1620);
    expect(estimateImageTokens([])).toBe(0);
  });

  test("profitable requires replacement below 90 percent of baseline", () => {
    expect(
      profitable(1000, "x".repeat(100), [{ width: 1568, height: 100 }]),
    ).toBe(true);
    expect(
      profitable(100, "x".repeat(100), [{ width: 1568, height: 728 }]),
    ).toBe(false);
  });

  test("RequestBudget.fromImageCount clamps generated allowance at zero", () => {
    const budget = RequestBudget.fromImageCount(64, 3);
    expect(budget.generatedImages).toBe(61);
    expect(RequestBudget.fromImageCount(64, 100).generatedImages).toBe(0);
  });

  test("recordPages accumulates code-point chars and clamps tokens at zero", () => {
    const receipt = new CompressionReceipt();
    recordPages(receipt, 2, "héllo", "history", {
      sourceEstimatedTokens: -5,
      replacementEstimatedTokens: 7,
    });
    expect(receipt.compressedChars).toBe(5);
    expect(receipt.imageCount).toBe(2);
    expect(receipt.sourceEstimatedTokens).toBe(0);
    expect(receipt.replacementEstimatedTokens).toBe(7);
    expect(receipt.regions).toEqual({ history: 1 });
  });
});

describe("precision lane", () => {
  test("extracts exact identifiers in priority order", () => {
    const text =
      "Set FOO_BAR=secret42 and run --output=/tmp/a/b.py at version v1.2.3, ticket ABC-1234, email ops@example.com, $12.50, uuid 123e4567-e89b-12d3-a456-426614174000, IBANDE DE89370400440532013000";
    expect(factsheetText(text)).toBe(
      "[Exact identifiers from the rendered context above (paths, ids, versions, numbers) \u2014 quote these verbatim instead of transcribing them from the image: 123e4567-e89b-12d3-a456-426614174000 \u00b7 DE89370400440532013000 \u00b7 FOO_BAR=secret42 \u00b7 ops@example.com \u00b7 --output \u00b7 ABC-1234 \u00b7 $12.50 \u00b7 /tmp/a/b.py \u00b7 v1.2.3]",
    );
  });

  test("repeated tokens get the xN count note", () => {
    const text =
      "repeat ABC-1234 ABC-1234 ABC-1234 and someCamelCaseLongToken plus CONST_VALUE_X and hex deadbeef42 and number 12,345 and ratio 3.14159";
    const sheet = factsheetText(text);
    expect(sheet).toContain("ABC-1234 \u00d73");
    expect(sheet).toContain("imaged content: ");
    expect(extractFactEntries("").length).toBe(0);
    expect(factsheetText("plain words only here")).toBe("");
  });

  test("URL entries are capped at 8 and chunks over 512 chars are skipped", () => {
    const urls =
      Array.from({ length: 12 }, (_, i) => `https://example.com/p${i}`).join(
        " ",
      ) + " tail";
    const entries = extractFactEntries(urls);
    expect(entries.filter((e) => e.value.startsWith("http"))).toHaveLength(8);
    const afterLong = "x".repeat(600) + " ABC-9999 after long chunk";
    expect(factsheetText(afterLong)).toContain("ABC-9999");
    expect(factsheetText(afterLong)).not.toContain("xxx");
  });
});

describe("message serialization", () => {
  const assistant: Msg = {
    id: "m1",
    role: "assistant",
    content: [
      { type: "thinking", thinking: "ponder" },
      { type: "text", text: "hello" },
      {
        type: "tool_use",
        id: "c1",
        name: "run_shell",
        input: { command: "ls" },
      },
      {
        type: "tool_result",
        id: "c1",
        name: "run_shell",
        output:
          "done (file state is current in your context \u2014 no need to Read it back)",
        state: "running",
      },
    ],
  };

  test("blockText renders tool calls with Python JSON spacing and drops thinking", () => {
    expect(blockText(assistant.content[0] as ContentBlock)).toBe("");
    expect(blockText(assistant.content[2] as ContentBlock)).toBe(
      '[tool_call id=c1 name=run_shell state=pending]\n{"command": "ls"}',
    );
    expect(blockText(assistant.content[3] as ContentBlock)).toContain(
      "(state as of this PRIOR turn \u2014 the file may have changed since; Read it again before editing)",
    );
  });

  test("messageSegments splits assistant and tool-result ownership with role slots", () => {
    const [text, slot] = messageSegments(assistant);
    expect(text).toContain("<assistant>\nhello");
    expect(text).toContain("<user>\n[tool_result id=c1");
    expect(slot).toContain(
      "\u0002\u0002\u0002\u0002\u0002\u0002\u0002\u0002\u0002\u0002\u0002\nhello",
    );
    expect(slot).toContain(
      "\u0001\u0001\u0001\u0001\u0001\u0001\n[tool_result",
    );
    expect(slot).not.toContain("<assistant>");
  });

  test("inspectMedia counts top-level and tool-result data blocks", () => {
    const withAudio: Msg = {
      id: "m2",
      role: "user",
      content: [
        {
          type: "audio",
          source: { type: "base64", data: "AA==", media_type: "audio/mpeg" },
          filename: "note.mp3",
        },
      ],
    };
    expect(inspectMedia([assistant, withAudio])).toEqual({
      images: 0,
      audio: 1,
      video: 0,
      files: 0,
      unknown: 0,
    });
  });

  test("dataBlocks produces base64 PNG image blocks", () => {
    const pages = renderTextPages("hello world", effortPreset("low"), 1);
    const blocks = dataBlocks(pages);
    expect(blocks).toHaveLength(1);
    const block = blocks[0] as ContentBlock;
    expect(block.type).toBe("image");
    if (block.type === "image") {
      expect(block.filename).toBe("visual-context-1.png");
      expect(block.source.type).toBe("base64");
      const png = Buffer.from(
        block.source.type === "base64" ? block.source.data : "",
        "base64",
      );
      expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    }
  });
});

function turnText(tag: string, lines: number, perLine: number): string {
  const rows: string[] = [];
  for (let i = 0; i < lines; i += 1) {
    const filler = "lorem ipsum dolor sit amet ".repeat(8).slice(0, perLine);
    rows.push(
      `${tag} line ${String(i).padStart(3, "0")} TICKET-${tag.slice(1)}-${String(i).padStart(4, "0")} CONFIG_${tag}_${i}=value-${tag}-${i} ${filler}`,
    );
  }
  return rows.join("\n");
}

function buildTurnMessages(): Msg[] {
  const msgs: Msg[] = [
    {
      id: "m0",
      role: "system",
      name: "system",
      content: [{ type: "text", text: "You are QwenPaw." }],
    },
  ];
  for (let t = 1; t <= 6; t += 1) {
    msgs.push({
      id: `u${t}`,
      role: "user",
      name: "user",
      content: [{ type: "text", text: turnText(`T${t}`, 34, 130) }],
    });
    const blocks: ContentBlock[] = [];
    if (t === 2) {
      blocks.push({
        type: "tool_use",
        id: "call-t2",
        name: "run_shell",
        input: { command: "ls -la /srv/app" },
      });
    }
    blocks.push({ type: "text", text: turnText(`A${t}`, 30, 120) });
    if (t === 2) {
      blocks.push({
        type: "tool_result",
        id: "call-t2",
        name: "run_shell",
        output: "exit 0\nfile listing done",
      });
    }
    if (t === 3)
      blocks.unshift({ type: "thinking", thinking: "considering options" });
    if (t === 6) {
      blocks.push({
        type: "audio",
        source: { type: "base64", data: "AA==", media_type: "audio/mpeg" },
        filename: "note.mp3",
      });
    }
    msgs.push({
      id: `a${t}`,
      role: "assistant",
      name: "assistant",
      content: blocks,
    });
  }
  return msgs;
}

describe("history planning and compression", () => {
  test("planHistory skips synthetic, scroll and visual_history user messages", () => {
    const mk = (
      id: string,
      role: Msg["role"],
      name: string,
      tag?: string,
    ): Msg => ({
      id,
      role,
      name,
      ...(tag ? { metadata: { qwenpaw_tag: tag } } : {}),
      content: [{ type: "text", text: id }],
    });
    const msgs: Msg[] = [
      mk("m0", "system", "system"),
      mk("u1", "user", "user"),
      mk("a1", "assistant", "assistant"),
      mk("s1", "user", "user", "task_notification"),
      mk("u2", "user", "user"),
      mk("a2", "assistant", "assistant"),
      mk("sc", "user", "user", "scroll_memory"),
      mk("u3", "user", "user"),
      mk("a3", "assistant", "assistant"),
      mk("vh", "user", "visual_history"),
      mk("u4", "user", "user"),
    ];
    const plan = planHistory(msgs, new Set(msgs.map((m) => m.id)));
    expect(plan?.first).toBe(1);
    expect(plan?.ends).toEqual([4]);
  });

  test("compressHistory replaces sealed early turns with visual pages", () => {
    const msgs = buildTurnMessages();
    const preset = effortPreset("high");
    const receipt = new CompressionReceipt();
    const [out, left] = compressHistory(
      msgs,
      receipt,
      64,
      preset,
      new Set(msgs.map((m) => m.id)),
    );
    expect(left).toBe(62);
    expect(receipt.compressedChars).toBe(45577);
    expect(receipt.imageCount).toBe(2);
    expect(receipt.sourceEstimatedTokens).toBe(11364);
    expect(receipt.replacementEstimatedTokens).toBe(3527);
    expect(receipt.regions).toEqual({ history: 1 });
    expect(out.map((m) => m.id)).toEqual([
      "m0",
      (out[1] as Msg).id,
      "u5",
      "a5",
      "u6",
      "a6",
    ]);
    const collapsed = out[1] as Msg;
    expect(collapsed.name).toBe("visual_history");
    expect(collapsed.role).toBe("user");
    const firstBlock = collapsed.content[0] as ContentBlock;
    expect(firstBlock.type).toBe("text");
    if (firstBlock.type === "text")
      expect(firstBlock.text).toContain("EARLIER TURNS");
    const images = collapsed.content.filter((b) => b.type === "image");
    expect(images).toHaveLength(2);
    const texts = collapsed.content
      .filter(
        (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text",
      )
      .map((b) => b.text);
    expect(texts.some((t) => t.includes("CONFIG_A1_10=value-A1-10"))).toBe(
      true,
    );
    expect(texts[texts.length - 1]).toContain("END EARLIER VISUAL HISTORY");
  });

  test("transformModelRequest preserves native audio and enforces image allowance", () => {
    const msgs = buildTurnMessages();
    const [out, receipt] = transformModelRequest(msgs, {
      contextMessageIds: new Set(msgs.map((m) => m.id)),
      effortPreset: effortPreset("high"),
    });
    expect(receipt.imageCount).toBe(2);
    expect(inspectMedia(out).audio).toBe(1);
    expect(inspectMedia(out).images).toBe(2);
    // Original messages are not mutated (deep copy semantics).
    expect(msgs.some((m) => m.name === "visual_history")).toBe(false);
  });
});

describe("middleware gates", () => {
  const preset = effortPreset("high");

  test("disabled or image-incapable models pass messages through unchanged", () => {
    const msgs = buildTurnMessages();
    const ids = new Set(msgs.map((m) => m.id));
    const disabled = applyVisualCompression(msgs, ids, {
      enabled: false,
      effortPreset: preset,
      modelSupportsImage: () => true,
    });
    expect(disabled).toBe(msgs);
    const noImage = applyVisualCompression(msgs, ids, {
      enabled: true,
      effortPreset: preset,
      modelSupportsImage: () => false,
    });
    expect(noImage).toBe(msgs);
    const rejects = applyVisualCompression(msgs, ids, {
      enabled: true,
      effortPreset: preset,
      modelSupportsImage: () => true,
      modelRejectsMedia: () => true,
    });
    expect(rejects).toBe(msgs);
  });

  test("image-capable model receives the transformed request", () => {
    const msgs = buildTurnMessages();
    const out = applyVisualCompression(msgs, new Set(msgs.map((m) => m.id)), {
      enabled: true,
      effortPreset: preset,
      modelSupportsImage: () => true,
      modelKey: "openai:gpt-4o",
    });
    expect(out.some((m) => m.name === "visual_history")).toBe(true);
    expect(out).not.toBe(msgs);
  });

  test("transform failure fails open with the original messages", () => {
    const broken = [
      {
        id: "b1",
        role: "user",
        content: [{ type: "text", text: "x", bad: () => 1 }],
      },
    ] as unknown as Msg[];
    const out = applyVisualCompression(broken, new Set(["b1"]), {
      enabled: true,
      effortPreset: preset,
      modelSupportsImage: () => true,
    });
    expect(out).toBe(broken);
  });
});
