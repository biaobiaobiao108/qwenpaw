import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const srcDir = join(fileURLToPath(new URL("../src/", import.meta.url)));

async function startupMessages(): Promise<unknown> {
  const languages = ["en", "zh"];
  return Object.fromEntries(
    await Promise.all(
      languages.map(async (language) => {
        const locale = JSON.parse(
          await readFile(join(srcDir, "locales", language + ".json"), "utf8"),
        );
        const {
          startup,
          reload,
          reloadFailed,
          details,
          copy,
          copied,
          copyFailed,
          checking,
          serverReadiness,
          recheckNote,
          observations,
        } = locale.chunkError;
        return [
          language,
          {
            startup,
            reload,
            reloadFailed,
            details,
            copy,
            copied,
            copyFailed,
            checking,
            serverReadiness,
            recheckNote,
            observations,
          },
        ];
      }),
    ),
  );
}

// Bun.build 无 stdin 入口：用虚拟命名空间喂一段调用 installStartupMonitor
// 的入口代码，相对导入从 console/src 解析。
function virtualEntryPlugin(contents: string) {
  return {
    name: "startup-monitor-entry",
    setup(build: {
      onResolve: (
        args: { filter: RegExp },
        cb: (a: { path: string }) => { path: string; namespace: string } | undefined,
      ) => void;
      onLoad: (
        args: { filter: RegExp; namespace?: string },
        cb: (a: { path: string }) => { contents: string; loader: string },
      ) => void;
    }) {
      build.onResolve({ filter: /^console-startup-monitor$/ }, () => ({
        path: join(srcDir, "console-startup-monitor.ts"),
        namespace: "startup-monitor",
      }));
      build.onLoad(
        { filter: /.*/, namespace: "startup-monitor" },
        () => ({ contents, loader: "ts" }),
      );
    },
  };
}

/** 内联到 index.html head 的启动监控脚本：经典脚本在模块入口执行前运行。 */
export async function buildStartupMonitorScript(
  apiBaseUrl = "",
): Promise<string> {
  const messages = await startupMessages();
  const contents =
    'import { installStartupMonitor } from "./startup/monitor";\n' +
    "installStartupMonitor(" +
    JSON.stringify(messages) +
    ");";
  const result = await Bun.build({
    entrypoints: ["console-startup-monitor"],
    plugins: [virtualEntryPlugin(contents) as never],
    define: {
      VITE_API_BASE_URL: JSON.stringify(apiBaseUrl),
    },
    target: "browser",
    format: "iife",
    minify: true,
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("Startup monitor bundle failed");
  }
  const output = result.outputs.find((o) => o.kind === "entry-point");
  if (!output) throw new Error("Startup monitor bundle has no entry output");
  return (await output.text()).replace(/<\/script/gi, "<\\/script");
}
