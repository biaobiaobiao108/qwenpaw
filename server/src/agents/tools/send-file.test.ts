import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock } from "../../agentscope/message.ts";
import { Toolkit, type ToolContext } from "../../agentscope/toolkit.ts";
import { textMsg } from "../../agentscope/message.ts";
import { AgentLoop } from "../../agentscope/agent-loop.ts";
import { BUILTIN_PROVIDERS } from "../../providers/provider-catalog.ts";
import { collectChat } from "../../providers/client.ts";
import { guessMimeType, sendFileToUserTool } from "./send-file.ts";
import { buildToolkit, buildBuiltinToolRegistry } from "./index.ts";

let dir: string;
let workspace: string;
let ctx: ToolContext;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-sendfile-"));
  workspace = join(dir, "ws");
  mkdirSync(workspace, { recursive: true });
  ctx = { workspaceDir: workspace, projectDirs: [workspace] };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("send_file_to_user", () => {
  test("in-workspace file passes through with a file DataBlock", async () => {
    writeFileSync(join(workspace, "a.png"), Buffer.from([0x89, 0x50]));
    const out = await sendFileToUserTool({ file_path: "a.png" }, ctx);
    expect(Array.isArray(out)).toBe(true);
    const blocks = out as ContentBlock[];
    expect(blocks[0]).toEqual({
      type: "image",
      source: {
        type: "url",
        url: `file://${join(workspace, "a.png")}`,
        media_type: "image/png",
      },
      filename: "a.png",
    });
    expect(blocks[1]).toEqual({
      type: "text",
      text: "File sent successfully.",
    });
  });

  test("outside file is snapshotted under media/outbound", async () => {
    const outside = join(dir, "outside.bin");
    writeFileSync(outside, "payload");
    const out = await sendFileToUserTool({ file_path: outside }, ctx);
    const blocks = out as ContentBlock[];
    const first = blocks[0] as { source: { url: string } };
    expect(first.source.url).toContain("/media/outbound/");
    expect(first.source.url).toContain("outside.bin");
  });

  test("missing, directory, unknown extension, percent-encoded path", async () => {
    expect(await sendFileToUserTool({ file_path: "nope.txt" }, ctx)).toBe(
      `Error: The file ${join(workspace, "nope.txt")} does not exist.`,
    );
    mkdirSync(join(workspace, "sub"));
    expect(await sendFileToUserTool({ file_path: "sub" }, ctx)).toBe(
      `Error: The path ${join(workspace, "sub")} is not a file.`,
    );
    writeFileSync(join(workspace, "sp ace.txt"), "x");
    const out = await sendFileToUserTool({ file_path: "sp%20ace.txt" }, ctx);
    expect(Array.isArray(out)).toBe(true);
    expect(guessMimeType("x.unknownext")).toBe("application/octet-stream");
    expect(guessMimeType("a.PNG")).toBe("image/png");
  });
});

describe("block output through AgentLoop and providers", () => {
  test("loop emits DATA_DELTA and stores block output in context", async () => {
    writeFileSync(join(workspace, "pic.png"), Buffer.from([0x89, 0x50, 0x4e]));
    const openai = BUILTIN_PROVIDERS.find((p) => p.id === "openai")!;
    const toolkit = buildToolkit({ registry: buildBuiltinToolRegistry() });
    let call = 0;
    const fetchFn = (async () => {
      call += 1;
      const body =
        call === 1
          ? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"send_file_to_user","arguments":"{\\"file_path\\":\\"pic.png\\"}"}}]}}]}\n\ndata: [DONE]\n\n'
          : 'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n';
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk-test",
      model: "gpt-5",
      toolkit,
      fetchFn,
      context: { workspaceDir: workspace, projectDirs: [workspace] },
    });
    const events: Array<Record<string, unknown>> = [];
    for await (const ev of loop.replyStream([textMsg("user", "send it")])) {
      events.push(ev as Record<string, unknown>);
    }
    const dataDelta = events.find((e) => e.type === "TOOL_RESULT_DATA_DELTA");
    expect(dataDelta).toBeDefined();
    expect(String(dataDelta?.url)).toContain("pic.png");
    expect(dataDelta?.media_type).toBe("image/png");
    const textDelta = events.find((e) => e.type === "TOOL_RESULT_TEXT_DELTA");
    expect(textDelta?.delta).toBe("File sent successfully.");

    const resultMsg = loop.state.context[loop.state.context.length - 2];
    const toolResult = resultMsg?.content.find((b) => b.type === "tool_result");
    expect(toolResult?.type).toBe("tool_result");
    if (toolResult?.type === "tool_result") {
      expect(Array.isArray(toolResult.output)).toBe(true);
    }
    void ctx;
  });

  test("OpenAI formatting promotes file:// image to base64 user reminder", async () => {
    const pngPath = join(workspace, "pic.png");
    writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const openai = BUILTIN_PROVIDERS.find((p) => p.id === "openai")!;
    let seenBody = "";
    const fetchFn = (async (
      _url: string | URL | Request,
      init: RequestInit = {},
    ) => {
      seenBody = String(init.body);
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    }) as unknown as typeof fetch;
    await collectChat(
      openai,
      "sk-test",
      {
        model: "gpt-5",
        messages: [
          {
            id: "1",
            role: "user",
            content: [
              {
                type: "tool_result",
                id: "c1",
                name: "send_file_to_user",
                output: [
                  {
                    type: "image",
                    source: {
                      type: "url",
                      url: `file://${pngPath}`,
                      media_type: "image/png",
                    },
                    filename: "pic.png",
                  },
                  { type: "text", text: "File sent successfully." },
                ],
              },
            ],
          },
        ],
      },
      fetchFn,
    );
    const body = JSON.parse(seenBody) as {
      messages: Array<Record<string, unknown>>;
    };
    const toolMsg = body.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toBe("File sent successfully.");
    const reminder = body.messages.find((m) => m.name === "system-reminder");
    expect(reminder).toBeDefined();
    const content = JSON.stringify(reminder?.content);
    expect(content).toContain("data:image/png;base64,iVBORw==");
  });

  test("toolkit from catalog includes send_file_to_user", () => {
    const toolkit = buildToolkit({ registry: buildBuiltinToolRegistry() });
    expect(toolkit.get("send_file_to_user")).toBeDefined();
    expect(new Toolkit()).toBeDefined();
  });
});
