import { TurnControl } from "../../agentscope/turn-control.ts";
import { describe, expect, test } from "bun:test";
import { Toolkit, type Tool } from "../../agentscope/toolkit.ts";
import {
  buildCatalog,
  describeCatalogText,
  makeRunCodeTool,
  type CodeModeDeps,
} from "./code-mode.ts";

function echoTool(): Tool {
  return {
    name: "echo",
    description: "Echo back the text argument.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    searchText: "回声 文本",
    async execute(input) {
      return `echo:${String(input["text"])}`;
    },
  };
}

function depsWith(extra: Partial<CodeModeDeps> = {}): CodeModeDeps {
  const toolkit = new Toolkit();
  toolkit.register(echoTool());
  return {
    toolkit,
    toolContext: { agentId: "default", sessionId: "s1" },
    ...extra,
  };
}

async function run(deps: CodeModeDeps, code: string) {
  const tool = makeRunCodeTool(deps);
  return tool.execute({ code }, deps.toolContext);
}

function texts(blocks: unknown): string[] {
  return (blocks as Array<{ type: string; text?: string }>)
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "");
}

describe("code mode catalog", () => {
  test("buildCatalog assigns js names and skips run_code", () => {
    const catalog = buildCatalog([
      { name: "run_code", description: "x", parameters: {} },
      {
        name: "web-search",
        description: "Search",
        parameters: { type: "object" },
        searchText: "网页 检索",
      },
      { name: "class", description: "Reserved", parameters: {} },
      { name: "web_search", description: "Other", parameters: {} },
    ]);
    expect(catalog.map((c) => c.name)).toEqual([
      "web-search",
      "class",
      "web_search",
    ]);
    expect(catalog[0]!.js_name).toBe("web_search");
    expect(catalog[0]!.searchText).toBe("网页 检索");
    expect(catalog[1]!.js_name).toBe("tool_class");
    // Index counts all definitions (run_code skipped at index 0),
    // matching Python _tool_catalog enumeration.
    expect(catalog[2]!.js_name).toBe("web_search_3");
  });

  test("describeCatalogText lists summaries and discovery hints", () => {
    const catalog = buildCatalog([
      {
        name: "echo",
        description: "Echo things back",
        parameters: { type: "object" },
      },
    ]);
    const text = describeCatalogText(catalog);
    expect(text).toContain("- tools.echo: Echo things back");
    expect(text).not.toContain("### tools.echo");
    expect(text).toContain("search_tools");
    expect(text).toContain("describe_tool");
  });
});

describe("run_code execution", () => {
  test("text() output and nested tool call", async () => {
    const out = await run(
      depsWith(),
      'const r = await tools.echo({text: "hi"}); text(r.state); text(r.content[0].text);',
    );
    expect(texts(out)).toEqual(["success", "echo:hi"]);
  });

  test("single expression script echoes value", async () => {
    const out = await run(depsWith(), '"hello"');
    expect(texts(out)).toEqual(["hello"]);
  });

  test("ALL_TOOLS and describe_tool/search_tools work", async () => {
    const out = await run(
      depsWith(),
      'text(ALL_TOOLS.map((t) => t.js_name).join(",")); const d = await describe_tool("echo"); text(d.js_name); const s = await search_tools({query: "回声"}); text(s[0]?.js_name ?? "");',
    );
    expect(texts(out)).toEqual(["echo", "echo", "echo"]);
  });

  test("script error keeps prior output and reports failure", async () => {
    const out = await run(
      depsWith(),
      'text("before"); throw new Error("boom");',
    );
    const joined = texts(out).join("\n");
    expect(joined).toContain("before");
    expect(joined).toContain("Script failed:");
    expect(joined).toContain("boom");
  });

  test("nested tool with two args rejects inside script", async () => {
    const out = await run(
      depsWith(),
      'try { await tools.echo({text: "a"}, {extra: 1}); text("no-throw"); } catch (e) { text("caught"); }',
    );
    expect(texts(out)).toEqual(["caught"]);
  });

  test("timeout terminates long script", async () => {
    const out = await run(
      depsWith({ timeoutMs: 300 }),
      'await new Promise((r) => setTimeout(r, 5000)); text("late");',
    );
    expect(texts(out).join("\n")).toContain("Code exceeded");
  }, 10000);

  test("metadata carries call records on first block", async () => {
    const out = (await run(
      depsWith(),
      'await tools.echo({text: "x"}); text("done");',
    )) as Array<{ metadata?: { code_mode?: { calls: unknown[] } } }>;
    expect(out[0]!.metadata?.code_mode?.calls).toEqual([
      { name: "echo", state: "success" },
    ]);
  });

  test("parallel calls settle independently", async () => {
    const out = await run(
      depsWith(),
      'const rs = await Promise.allSettled([tools.echo({text: "a"}), tools.echo("not-an-object")]); text(rs.map((r) => r.status).join(","));',
    );
    expect(texts(out)).toEqual(["fulfilled,rejected"]);
  });
});

test("code tool uses the live child dispatcher and shares the turn budget", async () => {
  const deps = depsWith();
  const turn = new TurnControl({ max_tool_calls: 1 });
  let calls = 0;
  const output = await makeRunCodeTool(deps).execute(
    {
      code: 'await tools.echo({text:"first"});await tools.echo({text:"second"});',
    },
    {
      turn,
      executeChild: async (tool, args) => {
        calls++;
        expect(tool.name).toBe("echo");
        expect(args.text).toBe("first");
        return "ok";
      },
    },
  );
  expect(calls).toBe(1);
  expect(turn.snapshot().tool_calls).toBe(1);
  expect(texts(output).join(" ")).toContain("budget");
});
