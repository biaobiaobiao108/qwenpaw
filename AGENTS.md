# QwenPaw 仓库指令

本文件只写代码与工具无法表达的仓库约束。通用编程知识、框架用法、格式与命名规范不写在这里，分别由模型知识、`pyproject.toml`、`.flake8`、`.pre-commit-config.yaml`、`console/eslint.config.js` 和 CI 强制执行。冲突时以代码与测试为准，并修正本文。

## 仓库形态

- 自托管容器部署为生产形态：`deploy/Dockerfile`、`docker-compose.yml`。本地开发保留：后端在 `src/qwenpaw/`，前端在 `console/`。
- 已删除且不得重新引入：桌面/Tauri、网站、插件市场与社区系统、Hub、PawApp、Creator、ACP 外部 agent 模式。不要恢复其路径（`console/src-tauri/`、`website/`、`e2e/`、`plugins/`、`scripts/pack/`）。
- 内置频道只有 5 个：`telegram`、`discord`、`feishu`、`qq`、`wechat`，加 Web Console。定义在 `src/qwenpaw/app/channels/inprocess.py` 的 `BUILTIN_CHANNEL_KEYS_TUPLE`，实现在 `src/qwenpaw/app/channels/builtin/<key>/`。新增内置频道须同步该元组、catalog 与契约测试（`scripts/check_channel_contracts.py`）。
- 模型层保留 OpenAI Chat/Responses 与 DeepSeek、MiniMax（含 `-cn`）、SiliconFlow（含 `-cn`）预设，见 `src/qwenpaw/providers/provider_catalog.py`。自定义 provider 经 `ProviderManager` 的 provider registry 注册。
- i18n 只保留中文与英文。

## 架构边界

- 一次安装托管多个 agent；每个 agent 有且只有一个隔离 workspace（文件、记忆、会话互不可见）。跨 agent 只能经显式消息传递。
- 运行时按 `workspace → runtime → agent loop` 组装：workspace 提供资源与服务，runtime 路由请求并装配模型、工具、记忆、技能与频道，治理与沙箱层管控访问。细节见 `docs/architecture.en.md` / `docs/architecture.zh.md`，该文档只描述稳定边界，不列易变模块。
- 记忆与上下文是两个概念：记忆是跨会话持久化（默认 ReMe 后端，工作区 Markdown）；上下文是窗口内管理（默认摘要压缩，可选 Scroll 策略）。不要混写。
- 频道用统一契约：原生载荷 → `content_parts` → `AgentRequest` → 频道发送路径。子进程隔离已改为进程内队列，线协议不变；不要改回子进程托管。

## 不可自动验证的规则

- 改动用户可见行为时同步中英文文档：`docs/` 下成对的 `*.en.md` / `*.zh.md`。只改一侧语言视为未完成。
- `src/qwenpaw/agents/md_files/{en,zh}/`（AGENTS.md、SOUL.md 等）是运行时发往用户 workspace 的人设模板，不是仓库开发指令；`src/qwenpaw/agents/skills/<name>-{en,zh}/` 是运行时技能。同名技能的中英文目录文件集必须一致，`scripts/` 必须逐字一致（`tests/unit/test_agent_instructions_contract.py` 强制）。新增技能须同时建双语目录。
- 前端一个设计系统：语义 token 在 `console/src/styles/tokens.css`（`--app-*`），组件禁写字面颜色与内联样式表色值，禁第二套图标库（仅 `lucide-react`），禁 emoji 作控件。详见 `design.md`。
- 禁止宽泛订阅与重复提交：异步操作以最新用户意图为准，旧结果不得覆盖新选择；乐观更新须有确认边界与回滚路径，失败保留已输入内容。这类约束无 lint 覆盖，靠测试与评审。
- 破坏性操作先确认；不提交密钥；日志调用沿用所在文件既有风格（树内 `%-args` 与 f-string 并存，pylint `W1309` 被禁用）；不要为风格统一批量改写日志，也不要新引入第三种风格。
