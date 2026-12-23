import { expect, test } from "bun:test";
import { Toolkit } from "./toolkit.ts";
import { enableDiscovery } from "./tool-discovery.ts";
test("only authorized names can be discovered and loaded schemas reset", () => {
  const kit = new Toolkit();
  for (const name of [
    "read_file",
    "write_file",
    "browser",
    "view_image",
    "run_tool_batch",
    "view_audio",
    "get_current_time",
    "get_token_usage",
  ])
    kit.register({
      name,
      description: name,
      parameters: {},
      execute: () => "",
    });
  enableDiscovery(kit);
  kit.startReply("hello");
  const names = () => kit.definitions().map((t) => t.name);
  expect(names()).toEqual(["read_file", "load_tools"]);
  const load = kit.get("load_tools")!;
  expect(() => load.execute({ names: ["browser", "denied"] }, {})).toThrow();
  expect(names()).not.toContain("browser");
  load.execute({ names: ["browser"] }, {});
  expect(names()).toContain("browser");
  kit.startReply("编辑文件");
  expect(names()).toContain("write_file");
  expect(names()).not.toContain("browser");
});
