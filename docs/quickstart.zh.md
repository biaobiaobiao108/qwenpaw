# 快速开始

本节介绍多种方式安装或开始使用 QwenPaw：

| 安装方式                | 适用场景                 | 优势                                                             | 前置要求                      |
| ----------------------- | ------------------------ | ---------------------------------------------------------------- | ----------------------------- |
| 安装方式 | 适用场景 | 优势 | 前置条件 |
| -------- | -------- | ---- | -------- |
| **Docker** | 生产部署（唯一支持形态） | 自包含的全栈 TypeScript/Bun 镜像；配置、记忆、密钥以卷持久化 | Docker |
| **本地开发** | 贡献者 | 用 Bun 直跑 TypeScript 后端与前端开发服务器 | Bun 1.5+ |

> 📖 阅读前请先了解 [项目介绍](./intro)，完成安装与启动后可查看 [控制台](./console)。

> 💡 **安装并启动后的关键步骤**：
>
> 1. 在浏览器访问 [控制台](./console)（`http://127.0.0.1:8088/`）
> 2. **配置模型**（必需）：设置 → 模型 → 配置 API Key 或下载本地模型
> 3. 开始对话测试
> 4. （可选）配置频道以在钉钉、飞书、QQ 等 app 里对话，详见 [频道配置](./channels)

---

## 方式一：Docker

生产只以 `deploy/Dockerfile` 构建的 Docker 镜像运行（全栈 TypeScript 运行于 Bun，无 Python 运行时）。本仓库不发布预构建镜像，请自行构建：

```bash
bash scripts/docker_build.sh qwenpaw:latest
```

用仓库自带的 Compose 文件启动，或用 `docker run`：

```bash
docker compose up -d
# 或：
docker run -p 127.0.0.1:8088:8088 \
  -v qwenpaw-data:/app/working \
  -v qwenpaw-secrets:/app/working.secret \
  -v qwenpaw-backups:/app/working.backups \
  qwenpaw:latest
```

然后在浏览器中打开 **http://127.0.0.1:8088/** 使用控制台。配置、记忆和技能存放在 `qwenpaw-data` 卷；模型配置与 API 密钥存放在 `qwenpaw-secrets` 卷；备份归档存放在 `qwenpaw-backups` 卷。传入 API 密钥：`docker run` 加 `-e DASHSCOPE_API_KEY=xxx` 或 `--env-file .env`，或取消 `docker-compose.yml` 中 `environment` 段的注释。

容器入口在首次启动时生成默认 `config.json`（`qwenpaw init --defaults`），随后在 8088 端口启动服务（用 `-e QWENPAW_PORT=<端口>` 覆盖）。

---

## 方式二：本地开发

需要 [Bun](https://bun.sh) 1.5+。仅供开发；生产用 Docker。

```bash
git clone https://github.com/agentscope-ai/QwenPaw.git
cd QwenPaw
bun install
bun run server/src/cli/main.ts init --defaults   # 在工作目录生成 config.json
bun run start:server                              # 后端，http://127.0.0.1:8088
bun run dev                                     # 一键开发：前端 watch + 后端热重载
```

然后看下文的[接下来做什么](#接下来做什么)。



## 验证安装（可选）

服务启动后,可通过 HTTP 调用 Agent 接口以确认环境正常。接口为 **POST** `/api/console/chat`,请求体为 JSON,支持 SSE 流式响应。单轮请求示例:

```bash
curl -N -X POST "http://localhost:8088/api/console/chat" \
  -H "Content-Type: application/json" \
  -d '{"input":[{"role":"user","content":[{"type":"text","text":"你好"}]}],"session_id":"session123"}'
```

同一 `session_id` 可进行多轮对话。

---

## 接下来做什么？

### 必要步骤

#### ✅ 1. 配置模型（必需）

QwenPaw 需要大语言模型才能工作。你可以选择以下任一方式：

**选项 A：使用云端模型（需要 API Key）**

1. 在控制台进入 **设置 → 模型**
2. 选择一个提供商（如 DashScope、ModelScope 等）
3. 点击 **设置** 按钮，输入你的 **API Key**
4. 点击 **保存**
5. 在 **默认模型 → 对话模型** 中选择要使用的模型，无需再次点击保存。

**选项 B：本地推理（无需 API Key）**

- **QwenPaw Local**：安装并启用可选的提供商插件，安装它管理的 llama.cpp 引擎，再下载或导入 GGUF 权重并启动对话模型。操作步骤以及全新安装与旧版升级的数据目录差异见[QwenPaw Local 配置](./models#QwenPaw-Local-llamacpp-配置)。
- **Ollama 或 LM Studio**：在相应应用中启动本地服务并加载模型。在 **设置 → 模型 → 本地 & 自定义** 中打开该提供商的模型列表，更新列表并启用模型。两者均不依赖 QwenPaw Local 插件。

#### 🎯 2. 在控制台测试对话

模型配置完成后，在控制台的 **聊天** 页面发送消息测试功能，确认 QwenPaw 可以正常回复。

---

### 可选扩展

配置模型并测试成功后，可以根据需要进行以下扩展：

#### 📱 接入消息频道

在钉钉、飞书、QQ、Discord、iMessage 等 app 里与 QwenPaw 对话：

1. 在控制台进入 **控制 → 频道**
2. 选择要接入的频道
3. 按照 [频道配置](./channels) 文档获取凭据并填写
4. 保存后即可在对应 app 中发消息给 QwenPaw

#### 📊 启用 Langfuse tracing

Langfuse tracing 是可选功能。服务端直接向 Langfuse ingestion API 发送数据，不需要 SDK 或额外依赖。用环境变量启用：

```bash
docker run -p 127.0.0.1:8088:8088 \
  -e LANGFUSE_SECRET_KEY=sk-lf-... \
  -e LANGFUSE_PUBLIC_KEY=pk-lf-... \
  -e LANGFUSE_BASE_URL=https://your-langfuse.example.com \
  -v qwenpaw-data:/app/working \
  -v qwenpaw-secrets:/app/working.secret \
  -v qwenpaw-backups:/app/working.backups \
  qwenpaw:latest
```

`LANGFUSE_BASE_URL` 可指向 Langfuse Cloud 或自托管的 Langfuse 实例。

#### 🔧 启用和扩展技能

赋予 QwenPaw 更多能力（PDF 处理、Office 文档、新闻摘要等）：

- 在控制台进入 **智能体 → 技能池** 或 **智能体 → 技能**
- 导入内置技能、从 Skill Hub 导入、或创建自定义技能
- 详见 [Skills](./skills)

#### 🔌 接入 MCP 工具

通过 MCP（Model Context Protocol）扩展外部工具能力：

- 在控制台进入 **智能体 → MCP**
- 创建 MCP 客户端，连接外部工具服务器
- 详见 [MCP](./mcp)

#### ⏰ 设置定时任务与心跳

让 QwenPaw 自动执行任务：

- **定时任务**：在控制台 **控制 → 定时任务** 中创建，或使用 [CLI](./cli) 的 `qwenpaw cron` 命令
- **心跳**：配置定时自检或摘要，详见 [心跳](./heartbeat)

#### 👥 创建多智能体

创建多个专用助手，各司其职或互相协作：

- 在控制台 **设置 → 智能体管理** 中创建新智能体
- 每个智能体拥有独立的配置、记忆、技能和对话历史
- 启用协作技能让智能体间可以互相通信
- 详见 [多智能体](./multi-agent)

#### 📂 调整工作目录

如需更改配置文件或工作目录的位置，详见 [配置与工作目录](./config)。
