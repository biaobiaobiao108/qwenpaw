# 仓库指南

QwenPaw 是部署在用户自己环境中的个人 AI 助理，容器部署是唯一生产形态。用户在 Console 或内置频道（微信、Discord、飞书、Telegram、QQ）里对话，用 Skills、定时任务、MCP 工具和记忆完成工作。全栈 TypeScript + Bun 运行在单个容器中，不使用 Python，也不做插件系统。

## 项目结构

单包结构见根 `package.json`（前端、后端共用一套依赖与构建）：

- `server/src/`：Bun 后端，入口为 `server/src/index.ts`，领域目录包括 `agents/`、`channels/`、`providers/`、`chats/`、`mcp/`。内置频道在进程内运行，位于 `server/src/channels/builtin/<key>/`，现有频道为 `wechat`、`discord`、`feishu`、`telegram`、`qq`。
- `console/src/`：`console/` 下的 React 19 前端，`Bun.build` 打包（无 Vite）。修改 UI 前先读 `design.md`，样式 token 以 `console/src/styles/tokens.css` 为准。
- `server/src/mail/mcp/`：邮箱 MCP 服务源码，同时作为 stdio 子进程 bundle 入口。
- `docs/*.en.md`、`docs/*.zh.md`：中英文成对文档。
- `deploy/Dockerfile`、`deploy/entrypoint.sh`、`docker-compose.yml`：容器部署。本仓库不使用 Python，不另建插件系统。

## 构建、测试与开发命令

```bash
bun install                        # 安装全部依赖
bun run dev                        # 一键开发：前端 watch + 后端热重载，单端口 8088
bun run build                      # 生产构建：dist/client + dist/server
bun run start                      # 运行 dist/server/cli.js
bun run check                      # 类型检查（bun check）
bun run lint                       # 检查 console/src、server/src、scripts
bun run fmt:check                  # 格式检查（bun fmt）
bun run test:server                # 后端测试（bun test）
bun run test:console               # 前端测试（jsdom，模块隔离）
bash scripts/docker_build.sh qwenpaw:latest  # 构建多阶段 Docker 镜像
```

CI 在 push 与 pull request 时运行（`.github/workflows/ci.yml`：三种时区全量测试 + audit/format/lint/typecheck/build + Docker 镜像构建与 smoke）。推送 `v*.*.*` tag 触发 `.github/workflows/docker.yml`，发布 GHCR 多架构镜像并创建 Release；本地 Docker 构建仅作调试。

## 代码风格与命名

- TypeScript 严格模式、ESM、2 空格缩进、双引号、分号结尾。用 `bun fmt` 格式化，lint 规则写在 `bunfig.toml`。
- 服务端文件用 kebab-case，如 `health.ts`；React 组件用 PascalCase。代码放在所属的 `server/src/<领域>/` 目录；前端复用现有 token 和组件，不要在组件里硬编码样式。
- 注释只写非显而易见的约束、原因和取舍。错误必须显式处理，不静默吞异常。
- 前端首要适配 Safari。新增 CSS 或 Web API（剪贴板、文件、弹窗、全屏、滚动、日期、`backdrop-filter` 等）前，先确认 Safari 的行为；修改 `console/` 后要在真实 Safari 中检查布局、交互、控制台和网络请求，不能只依赖 jsdom 或 Chromium。macOS 上用 Safari MCP 实测；无法实测时在提交说明中写明未验证项，不要默认兼容。

## 测试规范

测试用 Bun test 运行器，前端另用 Testing Library。测试文件放在被测代码旁边，命名为 `*.test.ts` 或 `*.test.tsx`。行为变更必须补测试。提交前运行 `bun run check`、`bun run lint`、`bun run fmt:check` 和受影响的测试集；前端变更另按上一节在 Safari 中验证。

## 提交与拉取请求规范

- 每次改完进行一次中文提交：一个完整改动对应一次提交，不混入无关改动。保留 Conventional Commits 前缀，主题用中文，如 `fix(channels): 限定频道配置重载范围`。类型包括 `feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`chore`、`build`、`revert`；scope 用小写 `[a-z0-9_-]+`。
- PR 标题用同一格式，并填写 `.github/PULL_REQUEST_TEMPLATE.md`：改动说明、`Fixes #...`、受影响组件、**Evidence** 中的测试结果；涉及认证、频道或配置时写安全说明。
- 用户可见变更同步更新 `docs/*.en.md` 和 `docs/*.zh.md`。

## 安全与配置

不要提交凭据。密钥放在 `qwenpaw-secrets` 卷（`/app/working.secret`），不要写进 `working/` 数据卷或镜像。认证由 `QWENPAW_AUTH_ENABLED`、`QWENPAW_AUTH_USERNAME`、`QWENPAW_AUTH_PASSWORD` 控制，见 `docker-compose.yml`。漏洞报告按 `SECURITY.md`。
