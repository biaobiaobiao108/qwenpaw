# Quick start

This section describes multiple ways to install or start using QwenPaw:

| Installation Method     | Best For                                      | Advantages                                                                                      | Prerequisites                           |
| ----------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------- |
| Installation Method | Best For | Advantages | Prerequisites |
| ------------------- | -------- | ---------- | ------------- |
| **Docker** | Production deployment (the only supported form) | Self-contained full-stack TypeScript/Bun image; config, memory, and secrets persisted in volumes | Docker |
| **Local development** | Contributors | Run the TypeScript server and the console dev server directly with Bun | Bun 1.5+ |

> 📖 Please read [Introduction](./intro) first. After installation and startup, check out [Console](./console).

> 💡 **Key steps after installation and startup**:
>
> 1. Access [Console](./console) in your browser (`http://127.0.0.1:8088/`)
> 2. **Configure models** (required): Settings → Models → Configure API Key or download local models
> 3. Start chatting to test
> 4. (Optional) Configure channels to chat in DingTalk, Feishu, QQ, etc. See [Channels](./channels)

---

## Option 1: Docker

Production runs only as the Docker image built from `deploy/Dockerfile` (full-stack TypeScript on Bun; no Python runtime). This repo does not publish a prebuilt image; build it yourself:

```bash
bash scripts/docker_build.sh qwenpaw:latest
```

Run it with the included Compose file, or with `docker run`:

```bash
docker compose up -d
# or:
docker run -p 127.0.0.1:8088:8088 \
  -v qwenpaw-data:/app/working \
  -v qwenpaw-secrets:/app/working.secret \
  -v qwenpaw-backups:/app/working.backups \
  qwenpaw:latest
```

Then open **http://127.0.0.1:8088/** in your browser for the Console. Config, memory, and skills are stored in the `qwenpaw-data` volume; model configurations and API keys are stored in the `qwenpaw-secrets` volume; backup archives are stored in the `qwenpaw-backups` volume. To pass API keys, add `-e DASHSCOPE_API_KEY=xxx` or `--env-file .env` to `docker run`, or uncomment the `environment` block in `docker-compose.yml`.

The container entrypoint creates the default `config.json` on first boot (`qwenpaw init --defaults`) and then starts the server on port 8088 (override with `-e QWENPAW_PORT=<port>`).

---

## Option 2: Local development

Requires [Bun](https://bun.sh) 1.5+. Development only; production is Docker.

```bash
git clone https://github.com/agentscope-ai/QwenPaw.git
cd QwenPaw
bun install
bun run server/src/cli/main.ts init --defaults   # create config.json in the working directory
bun run start:server                              # backend on http://127.0.0.1:8088
bun run dev                                     # one-command dev: frontend watch + backend hot reload
```

Then follow [What to do next](#what-to-do-next) below.



## Verify installation (optional)

After the server starts, you can call the Agent API via HTTP to confirm the environment is working. The endpoint is **POST** `/api/console/chat`, with JSON body and SSE streaming support. Single-turn example:

```bash
curl -N -X POST "http://localhost:8088/api/console/chat" \
  -H "Content-Type: application/json" \
  -d '{"input":[{"role":"user","content":[{"type":"text","text":"Hello"}]}],"session_id":"session123"}'
```

Use the same `session_id` for multi-turn conversations.

---

## What to do next?

### Required steps

#### ✅ 1. Configure models (required)

QwenPaw needs a large language model to work. You can choose either option:

**Option A: Use cloud models (requires API Key)**

1. In the Console, go to **Settings → Models**
2. Select a provider (such as DashScope, ModelScope, etc.)
3. Click the **Settings** button and enter your **API Key**
4. Click **Save**
5. Under **Default models → Chat model**, select the model. There is no separate save step.

**Option B: Run inference locally (no API key required)**

- **QwenPaw Local:** Install and enable the optional provider plugin, install its llama.cpp engine, then download or import GGUF weights and start a chat model. See [QwenPaw Local setup](./models#QwenPaw-Local-llamacpp-Configuration) for the steps and the data directory used for new installations versus upgrades.
- **Ollama or LM Studio:** Start that application's local server and load a model there. In **Settings → Models → Local & Custom**, open the provider’s model list, update it, and enable the model. Neither service needs the QwenPaw Local plugin.

#### 🎯 2. Test chat in Console

After model configuration is complete, send a message in the Console's **Chat** page to test functionality and confirm QwenPaw can reply normally.

---

### Optional extensions

After configuring models and testing successfully, you can extend as needed:

#### 📱 Connect messaging channels

Chat with QwenPaw in DingTalk, Feishu, QQ, Discord, iMessage, and other apps:

1. In the Console, go to **Control → Channels**
2. Select the channel to connect
3. Follow the [Channels](./channels) documentation to obtain credentials and fill them in
4. After saving, you can send messages to QwenPaw in the corresponding app

#### 📊 Enable Langfuse tracing

Langfuse tracing is optional. The server posts directly to the Langfuse ingestion API; no SDK or extra package is needed. Enable it with environment variables:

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

`LANGFUSE_BASE_URL` can point to Langfuse Cloud or a self-hosted Langfuse instance.

#### 🔧 Enable and extend skills

Give QwenPaw more capabilities (PDF processing, Office documents, news summaries, etc.):

- In the Console, go to **Agent → Skill Pool** or **Agent → Skills**
- Import built-in skills, import from Skill Hub, or create custom skills
- See [Skills](./skills)

#### 🔌 Connect MCP tools

Extend external tool capabilities through MCP (Model Context Protocol):

- In the Console, go to **Agent → MCP**
- Create MCP client and connect to external tool servers
- See [MCP](./mcp)

#### ⏰ Set up scheduled tasks and heartbeat

Let QwenPaw execute tasks automatically:

- **Scheduled tasks**: Create in Console **Control → Scheduled tasks**, or use `qwenpaw cron` command in [CLI](./cli)
- **Heartbeat**: Configure scheduled check-ins or digests, see [Heartbeat](./heartbeat)

#### 👥 Create multi-agent

Create multiple specialized assistants, each with their own role or collaborating:

- Create new agents in Console **Settings → Agent Management**
- Each agent has independent configuration, memory, skills, and conversation history
- Enable collaboration skills to let agents communicate with each other
- See [Multi-Agent](./multi-agent)

#### 📂 Adjust working directory

To change the location of configuration files or working directory, see [Config & working directory](./config).
