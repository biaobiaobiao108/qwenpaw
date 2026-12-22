import { describe, expect, test } from "bun:test";
import type { Msg } from "../../../../agentscope/message.ts";
import { ToolResultError } from "../../../../agentscope/toolkit.ts";
import {
  chunkContent,
  contextSources,
  makeRecallContextTool,
  normalizeQueries,
  regexTokenize,
  type RecallContextDeps,
} from "./recall-tool.ts";

function fixtureMsgs(): Msg[] {
  return [
    {
      id: "1",
      role: "user",
      content: [
        {
          type: "text",
          text: "Please check the release port alpha manifest and the build settings.",
        },
      ],
    },
    {
      id: "2",
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secret pondering release" },
        {
          type: "tool_use",
          id: "c1",
          name: "run_shell",
          input: { command: "grep -r release /srv/app" },
        },
        {
          type: "text",
          text: "The release port is 8412 and the manifest hash is mentioned here.",
        },
      ],
    },
    {
      id: "3",
      role: "assistant",
      content: [
        {
          type: "tool_result",
          id: "c1",
          name: "run_shell",
          output:
            "found release notes at /srv/app/release.md with port 8412 and manifest details",
        },
      ],
    },
    {
      id: "4",
      role: "user",
      content: [
        {
          type: "text",
          text: "端口配置说明：发布端口为 8412，清单哈希见附录。",
        },
      ],
    },
    {
      id: "5",
      role: "assistant",
      content: [
        {
          type: "tool_result",
          id: "c2",
          name: "recall_history",
          output: "RECALL should be excluded secret-token",
        },
      ],
    },
    {
      id: "6",
      role: "system",
      content: [{ type: "text", text: "system release port secret" }],
    },
  ];
}

function depsWith(msgs: Msg[]): RecallContextDeps {
  return { getCurrentState: () => ({ context: msgs }) };
}

describe("RegexTokenizer port", () => {
  test("CJK chars are single tokens, words need 2+ chars, tokens lowercased", () => {
    expect(regexTokenize("Hello WORLD foo_bar x a ab")).toEqual([
      "hello",
      "world",
      "foo_bar",
      "ab",
    ]);
    expect(regexTokenize("发布端口配置 release 发布")).toEqual([
      "发",
      "布",
      "端",
      "口",
      "配",
      "置",
      "发",
      "布",
      "release",
    ]);
    expect(regexTokenize("a")).toEqual([]);
  });
});

describe("DefaultFileChunker port", () => {
  test("byte chunks with 256-byte overlap, partial multibyte char dropped", () => {
    const ascii = "a".repeat(3000);
    const chunks = chunkContent(ascii);
    expect(chunks.map((c) => [...c].length)).toEqual([2048, 1208]);
    expect(chunks[1]).toBe("a".repeat(1208));
    const cjk = "端".repeat(1000); // 3000 bytes
    const cjkChunks = chunkContent(cjk);
    // 2048 bytes = 682 full chars (2046 bytes) + 2 dropped bytes.
    expect([...(cjkChunks[0] as string)].length).toBe(682);
    expect(cjkChunks.every((c) => c.length > 0)).toBe(true);
  });
});

describe("context sources projection", () => {
  test("excludes system, thinking, data and recall-tool blocks; prefixes by role", () => {
    const sources = contextSources({ context: fixtureMsgs() });
    expect(sources.map((s) => s.prefix)).toEqual([
      "user: ",
      "assistant [tool_call name=run_shell]: ",
      "assistant: ",
      "assistant [tool_result name=run_shell]: ",
      "user: ",
    ]);
    expect(sources.some((s) => s.text.includes("secret-token"))).toBe(false);
    expect(sources.some((s) => s.text.includes("pondering"))).toBe(false);
    expect(contextSources({ context: [] })).toEqual([]);
    expect(() => contextSources(null)).toThrow(
      "Current agent context is unavailable.",
    );
  });
});

describe("normalizeQueries", () => {
  test("validates shape and deduplicates by token signature", () => {
    expect(normalizeQueries([{ query: "release port" }])).toEqual([
      "release port",
    ]);
    expect(
      normalizeQueries([{ query: "release port" }, { query: "port release" }]),
    ).toEqual(["release port"]);
    expect(() => normalizeQueries(null)).toThrow("one to four objects");
    expect(() => normalizeQueries([])).toThrow("one to four objects");
    expect(() => normalizeQueries([{ query: "  " }])).toThrow("1\u20131000");
    expect(() => normalizeQueries([{ query: "ok", extra: 1 }])).toThrow(
      "exactly one",
    );
    expect(() => normalizeQueries([{ query: "a" }])).toThrow("distinctive");
  });
});

describe("recall_context tool", () => {
  test("success returns compact JSON with ranked passages", async () => {
    const tool = makeRecallContextTool(depsWith(fixtureMsgs()));
    expect(tool.name).toBe("recall_context");
    expect(tool.parameters["required"]).toEqual(["queries"]);
    const out = await tool.execute(
      { queries: [{ query: "release port" }] },
      {} as never,
    );
    expect(typeof out).toBe("string");
    const parsed = JSON.parse(out as string) as {
      status: string;
      results: Array<{ passage: string }>;
      error: unknown;
    };
    expect(parsed.status).toBe("success");
    expect(parsed.error).toBeNull();
    expect(parsed.results.length).toBeGreaterThan(0);
    expect(parsed.results[0]?.passage).toContain(
      "Please check the release port",
    );
    expect(JSON.stringify(parsed.results)).not.toContain("secret-token");
  });

  test("no match status for absent terms; CJK query matches", async () => {
    const tool = makeRecallContextTool(depsWith(fixtureMsgs()));
    const miss = JSON.parse(
      (await tool.execute(
        { queries: [{ query: "nonexistentterm" }] },
        {} as never,
      )) as string,
    ) as { status: string; results: unknown[] };
    expect(miss.status).toBe("no_match");
    expect(miss.results).toEqual([]);
    const hit = JSON.parse(
      (await tool.execute(
        { queries: [{ query: "端口配置" }] },
        {} as never,
      )) as string,
    ) as { status: string; results: Array<{ passage: string }> };
    expect(hit.status).toBe("success");
    expect(hit.results[0]?.passage).toContain("端口配置说明");
  });

  test("errors surface as ToolResultError carrying the JSON error body", async () => {
    const noState = makeRecallContextTool({ getCurrentState: () => null });
    try {
      await noState.execute(
        { queries: [{ query: "release port" }] },
        {} as never,
      );
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ToolResultError);
      const parsed = JSON.parse((err as Error).message) as {
        status: string;
        error: { code: string; message: string };
      };
      expect(parsed.status).toBe("error");
      expect(parsed.error.code).toBe("context_unavailable");
    }
    const tool = makeRecallContextTool(depsWith(fixtureMsgs()));
    try {
      await tool.execute(
        { queries: [{ query: "release port" }], extra: 1 },
        {} as never,
      );
      expect.unreachable();
    } catch (err) {
      const parsed = JSON.parse((err as Error).message) as {
        error: { code: string; message: string };
      };
      expect(parsed.error).toEqual({
        code: "invalid_queries",
        message: "Use only queries.",
      });
    }
    try {
      await tool.execute({}, {} as never);
      expect.unreachable();
    } catch (err) {
      const parsed = JSON.parse((err as Error).message) as {
        error: { code: string };
      };
      expect(parsed.error.code).toBe("invalid_queries");
    }
  });

  test("tiny byte budget still returns the first-ranked passage within budget", async () => {
    const tool = makeRecallContextTool({
      ...depsWith(fixtureMsgs()),
      maxBytes: 400,
    });
    const out = (await tool.execute(
      { queries: [{ query: "release port" }] },
      {} as never,
    )) as string;
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(400);
    expect(JSON.parse(out).status).toBe("success");
  });
});
