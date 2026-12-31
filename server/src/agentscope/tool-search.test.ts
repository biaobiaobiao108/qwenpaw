import { describe, expect, test } from "bun:test";
import { Toolkit, type Tool } from "./toolkit.ts";
import {
  configureToolDiscovery,
  CORE_DIRECT_TOOLS,
  forgetToolDiscoverySession,
  forgetToolDiscoverySessionBySessionId,
  LOADED_TOOL_BUDGET_BYTES,
  preloadToolsMentioned,
  TOOL_SEARCH_NAME,
  ToolSearchIndex,
  toolCatalogBytes,
  toolDiscoveryState,
  toolDiscoverySessionKey,
  tokenizeSearchText,
} from "./tool-search.ts";

function makeTool(
  name: string,
  description: string,
  parameters: Record<string, unknown> = { type: "object", properties: {} },
  searchText?: string,
): Tool {
  return {
    name,
    description,
    parameters,
    ...(searchText ? { searchText } : {}),
    execute: () => "ok",
  };
}

function baseKit(extra: Tool[] = []): Toolkit {
  const kit = new Toolkit();
  kit.register(makeTool("read_file", "Read a local file"));
  kit.register(makeTool("write_file", "Write a local file"));
  for (const tool of extra) kit.register(tool);
  return kit;
}

describe("tool search index", () => {
  test("tokenizes English identifiers and Chinese text", () => {
    const tokens = tokenizeSearchText("calendar_create 读取文件");
    expect(tokens).toContain("calendar");
    expect(tokens).toContain("create");
    expect(tokens).toContain("读");
    expect(tokens).toContain("读取");
    expect(tokens).toContain("文件");
  });

  test("ranks exact names and schema fields", () => {
    const items = [
      {
        name: "mail_send",
        description: "Send an email message",
        parameters: {
          type: "object",
          properties: {
            recipient: { type: "string", description: "Email address" },
          },
        },
      },
      {
        name: "mail_search",
        description: "Search mail by sender",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
        },
      },
    ];
    const index = new ToolSearchIndex(items, { extract: (item) => item });
    expect(index.search("mail_send", 8)[0]?.name).toBe("mail_send");
    expect(index.search("recipient", 8)[0]?.name).toBe("mail_send");
    expect(index.search("搜索邮件", 8)).toEqual([]);
  });

  test("matches Chinese descriptions", () => {
    const items = [
      {
        name: "notes_search",
        description: "读取并搜索本地笔记",
        parameters: { type: "object", properties: {} },
      },
      {
        name: "mail_send",
        description: "发送邮件",
        parameters: { type: "object", properties: {} },
      },
    ];
    const index = new ToolSearchIndex(items, { extract: (item) => item });
    expect(index.search("读取笔记", 8).map((item) => item.name)).toEqual([
      "notes_search",
    ]);
  });
});

describe("tool discovery configuration", () => {
  test("direct mode exposes every tool and does not add tool_search", () => {
    const kit = baseKit([makeTool("calendar_create", "Create an event")]);
    expect(configureToolDiscovery(kit, { mode: "off" })).toBe(false);
    kit.startReply("hello");
    expect(kit.definitions().map((tool) => tool.name)).toEqual([
      "read_file",
      "write_file",
      "calendar_create",
    ]);
  });

  test("auto mode keeps a small catalog direct and defers large catalogs", () => {
    const small = baseKit([makeTool("calendar_create", "Create an event")]);
    expect(
      configureToolDiscovery(small, {
        mode: "auto",
        budgetBytes: 1024 * 1024,
      }),
    ).toBe(false);

    const large = baseKit([
      makeTool("calendar_create", "Create an event"),
      makeTool("mail_send", "Send an email message"),
    ]);
    expect(
      configureToolDiscovery(large, { mode: "auto", budgetBytes: 10 }),
    ).toBe(true);
  });

  test("web_fetch stays direct in a large catalog", () => {
    expect(CORE_DIRECT_TOOLS.has("web_fetch")).toBe(true);
    const kit = baseKit([
      makeTool("web_fetch", "Fetch a web page as Markdown"),
      makeTool("calendar_create", "Create an event"),
    ]);
    expect(configureToolDiscovery(kit, { mode: "auto", budgetBytes: 10 })).toBe(
      true,
    );
    kit.startReply("hello");
    const names = kit.definitions().map((tool) => tool.name);
    expect(names).toContain("web_fetch");
    expect(names).not.toContain("calendar_create");
  });

  test("auto mode defers only the largest schemas over budget", () => {
    const small = makeTool("small_tool", "tiny");
    const big = makeTool("big_tool", "x".repeat(3000));
    const kit = baseKit([small, big]);
    // Budget must also cover the tool_search loader definition itself.
    const budget =
      toolCatalogBytes(kit.list().filter((t) => t.name !== "big_tool")) + 1000;
    expect(
      configureToolDiscovery(kit, { mode: "auto", budgetBytes: budget }),
    ).toBe(true);
    kit.startReply("hello");
    const names = kit.definitions().map((tool) => tool.name);
    expect(names).toContain("small_tool");
    expect(names).not.toContain("big_tool");
    expect(toolDiscoveryState(kit)?.deferred).toEqual(["big_tool"]);
  });

  test("loaded tools persist across replies for the same session", () => {
    const sessionKey = "tool-search-test-session";
    forgetToolDiscoverySession(sessionKey);
    try {
      const first = baseKit([makeTool("calendar_create", "Create an event")]);
      expect(configureToolDiscovery(first, { mode: "on", sessionKey })).toBe(
        true,
      );
      first.startReply("one");
      const search = first.get(TOOL_SEARCH_NAME)!;
      search.execute({ query: "calendar_create" }, {});
      expect(first.definitions().map((tool) => tool.name)).toContain(
        "calendar_create",
      );

      const second = baseKit([makeTool("calendar_create", "Create an event")]);
      expect(configureToolDiscovery(second, { mode: "on", sessionKey })).toBe(
        true,
      );
      second.startReply("two");
      expect(second.definitions().map((tool) => tool.name)).toContain(
        "calendar_create",
      );

      const other = baseKit([makeTool("calendar_create", "Create an event")]);
      expect(
        configureToolDiscovery(other, {
          mode: "on",
          sessionKey: "tool-search-test-other",
        }),
      ).toBe(true);
      other.startReply("three");
      expect(other.definitions().map((tool) => tool.name)).not.toContain(
        "calendar_create",
      );
    } finally {
      forgetToolDiscoverySession(sessionKey);
      forgetToolDiscoverySession("tool-search-test-other");
    }
  });

  test("loads deferred tools for the next request and resets on the next reply", () => {
    const kit = baseKit([
      makeTool(
        "calendar_create",
        "Create a calendar event",
        { type: "object", properties: { title: { type: "string" } } },
        "日程 日历",
      ),
      makeTool("mail_send", "Send an email message"),
    ]);
    expect(configureToolDiscovery(kit, { mode: "on" })).toBe(true);
    kit.startReply("安排日程");
    expect(kit.definitions().map((tool) => tool.name)).toEqual([
      "read_file",
      "write_file",
      TOOL_SEARCH_NAME,
    ]);

    const search = kit.get(TOOL_SEARCH_NAME)!;
    expect(
      JSON.parse(String(search.execute({ query: "创建日程" }, {}))),
    ).toEqual({
      loaded: ["calendar_create"],
    });
    expect(kit.definitions().map((tool) => tool.name)).toContain(
      "calendar_create",
    );
    expect(kit.definitions().map((tool) => tool.name)).not.toContain(
      "mail_send",
    );
    expect(kit.get("calendar_create")).toBeDefined();

    kit.startReply("下一轮");
    expect(kit.definitions().map((tool) => tool.name)).not.toContain(
      "calendar_create",
    );
  });

  test("validates query and limit and returns an empty result for no match", () => {
    const kit = baseKit([makeTool("calendar_create", "Create an event")]);
    configureToolDiscovery(kit, { mode: "on" });
    const search = kit.get(TOOL_SEARCH_NAME)!;
    expect(() =>
      search.execute({ query: "event", queries: ["event"] }, {}),
    ).toThrow("invalid_argument");
    expect(() => search.execute({ query: "   " }, {})).toThrow(
      "query must not be empty",
    );
    expect(() => search.execute({ query: "event", limit: 0 }, {})).toThrow(
      "limit must be an integer",
    );
    expect(() => search.execute({ query: "event", limit: 9 }, {})).toThrow(
      "limit must be an integer",
    );
    expect(
      JSON.parse(String(search.execute({ query: "unmatched-token" }, {}))),
    ).toEqual({ loaded: [] });
  });

  test("respects an existing tool_search registration", () => {
    const kit = baseKit([
      makeTool("calendar_create", "Create an event"),
      makeTool(TOOL_SEARCH_NAME, "Custom search"),
    ]);
    expect(configureToolDiscovery(kit, { mode: "on" })).toBe(false);
    expect(kit.get(TOOL_SEARCH_NAME)?.description).toBe("Custom search");
  });

  test("does not add tool_search when every authorized tool is core", () => {
    const kit = baseKit();
    expect(configureToolDiscovery(kit, { mode: "on" })).toBe(false);
  });
});

test("exact lookup distinguishes direct, missing and newly loaded tools", () => {
  const kit = baseKit([makeTool("calendar_create", "create event")]);
  configureToolDiscovery(kit, { mode: "on" });
  kit.startReply("test");
  const find = (query: string) =>
    JSON.parse(String(kit.get(TOOL_SEARCH_NAME)!.execute({ query }, {})));
  expect(find("read_file").available).toEqual(["read_file"]);
  // A name-shaped miss falls back to fuzzy search instead of not_found.
  expect(find("calender_create").loaded).toEqual(["calendar_create"]);
  expect(find("calendar_create").available).toEqual(["calendar_create"]);
});

test("exact lookup is case-insensitive and forget-by-session clears loaded tools", () => {
  const sessionKey = toolDiscoverySessionKey({
    agentId: "agent1",
    channel: "console",
    userId: "u1",
    sessionId: "chat-1",
  });
  forgetToolDiscoverySession(sessionKey);
  try {
    const kit = baseKit([makeTool("calendar_create", "Create an event")]);
    configureToolDiscovery(kit, { mode: "on", sessionKey });
    kit.startReply("one");
    const find = (query: string) =>
      JSON.parse(String(kit.get(TOOL_SEARCH_NAME)!.execute({ query }, {})));
    expect(find("Calendar_Create").loaded).toEqual(["calendar_create"]);

    forgetToolDiscoverySessionBySessionId("chat-1");
    const again = baseKit([makeTool("calendar_create", "Create an event")]);
    configureToolDiscovery(again, { mode: "on", sessionKey });
    again.startReply("two");
    expect(again.definitions().map((t) => t.name)).not.toContain(
      "calendar_create",
    );
  } finally {
    forgetToolDiscoverySession(sessionKey);
  }
});

test("auto budget accounting includes the tool_search loader itself", () => {
  const defBytes = (t: Tool) =>
    Buffer.byteLength(
      JSON.stringify({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }),
      "utf8",
    );
  const coreBytes =
    defBytes(makeTool("read_file", "Read a local file")) +
    defBytes(makeTool("write_file", "Write a local file"));
  const bigParams = {
    type: "object",
    properties: { note: { type: "string", description: "y".repeat(1900) } },
  };
  const toolA = makeTool("alpha_tool", "alpha", bigParams);
  const toolB = makeTool("beta_tool", "beta", bigParams);
  const budget = coreBytes + defBytes(toolA) + 400;
  const kit = baseKit([toolA, toolB]);
  expect(
    configureToolDiscovery(kit, { mode: "auto", budgetBytes: budget }),
  ).toBe(true);
  kit.startReply("hello");
  const sent = Buffer.byteLength(JSON.stringify(kit.definitions()), "utf8");
  expect(sent).toBeLessThanOrEqual(budget);
});

test("discovery sessions refresh LRU position instead of expiring FIFO-style", () => {
  const firstKey = "lru-first:sess";
  const keys = [firstKey];
  try {
    const loadInto = (key: string) => {
      const kit = baseKit([makeTool("calendar_create", "Create an event")]);
      configureToolDiscovery(kit, { mode: "on", sessionKey: key });
      kit.startReply("x");
      return kit;
    };
    const first = loadInto(firstKey);
    first.get(TOOL_SEARCH_NAME)!.execute({ query: "calendar_create" }, {});
    for (let i = 0; i < 255; i += 1) {
      const key = `lru-${i}:sess`;
      keys.push(key);
      loadInto(key);
    }
    // Refresh the first session, then add one more distinct session.
    expect(
      loadInto(firstKey)
        .definitions()
        .map((t) => t.name),
    ).toContain("calendar_create");
    loadInto("lru-new:sess");
    keys.push("lru-new:sess");
    expect(
      loadInto(firstKey)
        .definitions()
        .map((t) => t.name),
    ).toContain("calendar_create");
  } finally {
    for (const key of keys) forgetToolDiscoverySession(key);
    forgetToolDiscoverySession("lru-new:sess");
  }
});

test("provider prefixes never replace registered names or expose absent tools", () => {
  const kit = baseKit([
    makeTool("client_write_file", "literal"),
    makeTool("server__publish", "namespace"),
  ]);
  configureToolDiscovery(kit, { mode: "on" });
  const find = (query: string) =>
    JSON.parse(
      String(kit.get(TOOL_SEARCH_NAME)!.execute({ mode: "exact", query }, {})),
    );
  expect(find("client_read_file")).toEqual({
    loaded: [],
    not_found: "client_read_file",
  });
  expect(find("client_write_file").loaded).toEqual(["client_write_file"]);
  expect(find("server__publish").loaded).toEqual(["server__publish"]);
  expect(find("run_mcp").not_found).toBe("run_mcp");
});

describe("tool preload and loaded budget", () => {
  test("preloadToolsMentioned loads exact deferred names only", () => {
    const kit = baseKit([
      makeTool("calendar_create", "Create an event"),
      makeTool("mail_send", "Send mail"),
    ]);
    configureToolDiscovery(kit, { mode: "on" });
    kit.startReply("hi");
    expect(kit.isVisible("calendar_create")).toBe(false);
    expect(
      preloadToolsMentioned(
        kit,
        "Call `calendar_create`, then mail_send_extra and xmail_send.",
      ),
    ).toEqual(["calendar_create"]);
    expect(kit.isVisible("calendar_create")).toBe(true);
    expect(kit.isVisible("mail_send")).toBe(false);
    expect(preloadToolsMentioned(kit, "nothing mentioned")).toEqual([]);
  });

  test("loaded tools evict oldest first once the loaded budget is exceeded", () => {
    const filler = "x".repeat(300);
    const kit = baseKit([
      makeTool("tool_a", filler),
      makeTool("tool_b", filler),
      makeTool("tool_c", filler),
    ]);
    configureToolDiscovery(kit, {
      mode: "on",
      loadedBudgetBytes: 450,
    });
    kit.startReply("hi");
    const find = (query: string) =>
      JSON.parse(String(kit.get(TOOL_SEARCH_NAME)!.execute({ query }, {})));
    expect(find("tool_a").loaded).toEqual(["tool_a"]);
    expect(kit.isVisible("tool_a")).toBe(true);
    expect(find("tool_b").loaded).toEqual(["tool_b"]);
    // Each filler tool is roughly 380 bytes: loading the second one
    // pushes the total past 450, so the oldest (tool_a) is evicted.
    expect(kit.isVisible("tool_a")).toBe(false);
    expect(kit.isVisible("tool_b")).toBe(true);
    expect(find("tool_c").loaded).toEqual(["tool_c"]);
    expect(kit.isVisible("tool_b")).toBe(false);
    expect(kit.isVisible("tool_c")).toBe(true);
  });

  test("default loaded budget is twice the first-turn budget", () => {
    expect(LOADED_TOOL_BUDGET_BYTES).toBe(48 * 1024);
  });
});
