# QwenPaw

[简体中文](README_zh.md) · [Deployment guide](docs/quickstart.en.md) · [Releases](https://github.com/biaobiaobiao108/qwenpaw/releases)

QwenPaw is a self-hosted personal AI assistant. Chat in the web Console or connect WeChat, Discord, Feishu, Telegram or QQ. Each agent has its own workspace and conversation history.

This repository adapts [AgentScope QwenPaw](https://github.com/agentscope-ai/QwenPaw). A single Bun service hosts the React Console and TypeScript backend. Production deployments run in one Docker container.

## Start the service

Install Docker and Compose, then run these commands from the repository root.

```bash
docker compose pull
docker compose up -d
docker compose logs --tail 50 qwenpaw
```

Open the [Console](http://127.0.0.1:8088/). Configure a provider and chat model in **Settings → Models**, then send your first message. The model endpoint must be reachable from the container.

Compose uses `ghcr.io/biaobiaobiao108/qwenpaw:latest` by default and publishes the port only on the host loopback address. Enable authentication before allowing remote access. See the [deployment guide](docs/quickstart.en.md) for version pinning, local builds and volume paths.

## Common tasks

| Goal | Guide |
| --- | --- |
| Send and receive messages in chat apps | [Configure channels](docs/channels.en.md) |
| Teach an agent a workflow | [Manage Skills](docs/skills.en.md) |
| Connect external tools | [Configure MCP](docs/mcp.en.md) |
| Run recurring tasks or send reminders | [Schedule tasks](docs/cron.en.md) |
| Upgrade or migrate an instance | [Back up and restore](docs/backup.en.md) |

## Local development

Use the Bun version specified in `package.json`. The development server serves both the Console and the API on one port.

```bash
bun install --frozen-lockfile
bun run dev
```

Run these checks after making changes.

```bash
bun run check
bun run lint
bun run fmt:check
bun run test:server
bun run test:console
bun run build
```

[Contributing](CONTRIBUTING.md) · [Release process](RELEASING.md) · [Report a security issue](SECURITY.md) · [Apache License 2.0](LICENSE)
