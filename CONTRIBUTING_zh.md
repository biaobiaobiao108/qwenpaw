# 为 QwenPaw 贡献

QwenPaw 是运行在你自己环境中的个人 AI 助手（容器部署为生产形态），可连接聊天频道、定时任务与 Skills。[仓库](https://github.com/agentscope-ai/QwenPaw) · [文档](https://qwenpaw.agentscope.io/) · [Apache 2.0 许可证](LICENSE)

## 开始之前

- 先查[开放的 Issue](https://github.com/agentscope-ai/QwenPaw/issues)与路线图标签。已有 Issue 先留言认领；没有则新建 Issue 说明提案。
- 大型或设计敏感的改动先在 Issue 里讨论。不要未经讨论就提交超大 PR。
- 不要无迁移说明地破坏现有 API；不要未经讨论给核心安装加重量级依赖。

## 提交信息与 PR 标题

遵循约定式提交：`<type>(<scope>): <subject>`，scope 仅小写字母、数字、`-`、`_`。type：`feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`chore`、`build`、`revert`。PR 标题同此格式。

```bash
feat(channels): add Telegram channel support
fix(skills): correct SKILL.md front matter parsing
```

## 本地门禁

```bash
bun install                       # 根工作区：server、console、packages
bun run check                     # 类型检查（bun check）
bun run lint                      # lint（允许 warning，不允许 error）
bun run fmt:check                 # 格式检查（bun fmt）
bun run test:server               # 后端测试
bun run --cwd console test        # 前端测试
```

用 `bun fmt --write <文件>` 格式化（`console/` 用 `bun run --cwd console format`）。格式化改文件后把修改一并提交并重跑至干净。用户可见行为变化须同步 `docs/` 下成对的中英文文档（`*.en.md` 与 `*.zh.md`）。

## 新增模型提供商

1. 强制要求：原生兼容 OpenAI `chat.completions` API 或 Anthropic `messages` API，否则先开 Issue 讨论。
2. 建议支持 `/model/list` 自动发现模型列表。
3. 在 `server/src/providers/` 下实现提供商（参考 `provider-catalog.ts` 的预设与 `ProviderManager`），至少包含一个已测试的模型与连接测试，并预设能力标签（如是否支持图片/视频）。
4. 在 `docs/models.en.md` 与 `docs/models.zh.md` 的提供商列表中增加该提供商；配置与众不同时单独成节。

## 新增内置频道

- 内置频道为进程内运行：`telegram`、`discord`、`feishu`、`qq`、`wechat`（见 `server/src/channels/registry.ts` 的 `BUILTIN_CHANNEL_KEYS`）。在 `server/src/channels/builtin/<key>/` 下按统一契约实现：原生载荷 → `content_parts` → `AgentRequest` → 频道发送路径。
- 在 `BUILTIN_CHANNEL_KEYS` 与频道目录中注册，使其出现在 Console。契约由 `server/src/channels/channels.test.ts` 强制（`bun run test:server`），并在 `docs/channels.en.md` / `docs/channels.zh.md` 记录鉴权与 webhook。
- 插件系统已随自托管精简删除；不要通过插件注册频道或提供商，也不要重新引入插件/市场/社区代码路径。

## 新增基础 Skill

- 一个 Skill 是 `server/src/agents/skills/<name>-en/` 与 `<name>-zh/` 双目录（两者必填，文件集须一致，`scripts/` 须逐字一致，由 `server/src/agents/skills-parity.test.ts` 强制）。`SKILL.md` 需带 YAML 头，至少含 `name` 与 `description`；`references/`、`scripts/` 可选。无需额外注册。
- 应用会把内置技能与工作区 `customized_skills` 合并为 `active_skills`。
- `description` 要让模型能正确触发：写清使用时机、触发关键词与范围边界。优先写「用户要求读取或总结本地文本文件时使用；PDF 与 Office 文档不在范围内」，不要写「读文件」。
- 面向多数人的通用能力（效率、文档、沟通、自动化）适合入库；小众或个人工作流做自定义 Skill。在 `docs/skills.en.md` / `docs/skills.zh.md` 的表格中加一行。

## 平台支持

支持 Windows、Linux、macOS。平台兼容修复（路径、换行、shell 命令、系统差异依赖）不得破坏其他平台；用运行时检查或可选依赖。在受影响系统上测试并在 PR 中说明。

## 该做与不该做

- 该做：小而聚焦的改动、为变更行为补测试、用户可见变更同步双语文档、标题合规。
- 不该做：在一个 PR 混入无关改动、忽视 CI、未经讨论超出 diff 范围重构。

## 获取帮助

[讨论区](https://github.com/agentscope-ai/QwenPaw/discussions) · [Issue](https://github.com/agentscope-ai/QwenPaw/issues) · 社区入口见 [README](README_zh.md)。
