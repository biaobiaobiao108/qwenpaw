// 一键开发：前端 Bun.build --watch 到 dist/dev-client，后端
// bun --hot 跑服务端源码，CLIENT_ROOT 指向 dev-client，单端口（默认
// 8088）访问。无 HMR：改前端后刷新页面；改后端由 --hot 自动重启。
import { join } from "node:path";

const port = Number.parseInt(process.env.QWENPAW_PORT ?? "8088", 10) || 8088;
const host = process.env.QWENPAW_HOST?.trim() || "127.0.0.1";

console.log("本机访问：http://localhost:" + port);
if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
  console.log("监听地址：" + host + "（局域网设备用该地址访问同一端口）");
} else {
  console.log("仅监听本机地址。手机访问需设置 QWENPAW_HOST=0.0.0.0。");
}

const serverEnv: Record<string, string> = {
  ...process.env,
  NODE_ENV: "development",
  CLIENT_ROOT: "./dist/dev-client",
  QWENPAW_HOST: host,
  QWENPAW_PORT: String(port),
};

const root = join(import.meta.dir, "..");
const processes = [
  Bun.spawn(["bun", "run", join(root, "scripts/dev-client.ts")], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }),
  Bun.spawn(
    [
      "bun",
      "--hot",
      "run",
      join(root, "server/src/cli/main.ts"),
      "app",
      "--host",
      host,
      "--port",
      String(port),
    ],
    {
      env: serverEnv,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  ),
];

let shutdownPromise: Promise<void> | null = null;
let shuttingDown = false;
const terminate = () => {
  shuttingDown = true;
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = Promise.all(
    processes.map(async (child) => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      const forceKillTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 1_000);
      try {
        await child.exited;
      } finally {
        clearTimeout(forceKillTimer);
      }
    }),
  ).then(() => undefined);
  return shutdownPromise;
};

process.once("SIGINT", () => {
  shuttingDown = true;
  void terminate();
});
process.once("SIGTERM", () => {
  shuttingDown = true;
  void terminate();
});

const exited = await Promise.race(
  processes.map((proc, index) =>
    proc.exited.then((code) => ({
      name: index === 0 ? "dev:client" : "server",
      code,
    })),
  ),
);
const isExpectedExit =
  shuttingDown ||
  exited.code === 0 ||
  exited.code === 130 ||
  exited.code === 143;
if (!isExpectedExit && exited.code !== null) {
  console.error(
    "[dev] " + exited.name + " 异常退出 (退出码: " + exited.code + ")",
  );
}
await terminate();
