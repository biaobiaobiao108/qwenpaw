import type { Toolkit, Tool } from "./toolkit.ts";
import { ToolResultError } from "./toolkit.ts";

const interests: [RegExp, RegExp][] = [
  [/文件|目录|代码|项目|file|folder|project|code|repo|path/i, /file|grep|glob/],
  [/终端|命令|运行|测试|构建|shell|terminal|run|test|build/i, /shell|run_code/],
  [/浏览器|打开网页|网站|browser|website|https?:/i, /^browser$/],
  [/图片|视频|音频|image|video|audio/i, /^view_|image/],
  [/协作|子代理|委派|agent|delegate/i, /agent/],
  [/记忆|之前|上次|remember|previous|history/i, /memory|recall/],
];
export function enableDiscovery(kit: Toolkit, wrap?: (t: Tool) => Tool) {
  const names = kit.list().map((t) => t.name);
  if (names.length < 8 || kit.get("load_tools")) return;
  const loaded = new Set<string>();
  const loader: Tool = {
    name: "load_tools",
    description:
      "Load missing tool schemas for this reply before use. Select exact names from the enum. Existing approval rules still apply.",
    parameters: {
      type: "object",
      properties: {
        names: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: { type: "string", enum: names },
        },
      },
      required: ["names"],
    },
    execute(input) {
      const list = input.names;
      if (
        !Array.isArray(list) ||
        !list.length ||
        list.length > 8 ||
        list.some((n) => !names.includes(n))
      )
        throw new ToolResultError("Select 1–8 available tool names");
      for (const name of list) loaded.add(name);
      return JSON.stringify({ loaded: list });
    },
  };
  kit.register(wrap ? wrap(loader) : loader);
  kit.selectForReply = (text) => {
    loaded.clear();
    for (const name of names) {
      if (
        /^(update_plan|recall_history|read_file|wait_agent_tasks|check_agent_task)$/.test(
          name,
        ) ||
        interests.some(([query, tool]) => query.test(text) && tool.test(name))
      )
        loaded.add(name);
    }
    return (name) => loaded.has(name) || name === "load_tools";
  };
}
