# Introduction

QwenPaw runs in your Docker environment. Open the [Console](http://127.0.0.1:8088/) to configure a model and start chatting. Cloud models receive requests through your chosen provider. For local inference, run a separate model service that the container can reach.

## Start a conversation

1. Follow the [quick start](quickstart.en.md) and select a [chat model](models.en.md) in **Settings → Models**.
2. Send a message in the Console and check the reply. To chat in other apps, connect [WeChat, Discord, Feishu, Telegram or QQ](channels.en.md).
3. To keep projects separate, [create agents](multi-agent.en.md). Each agent manages its own workspace, memory and conversation history.

## Configure automation

[Skills](skills.en.md) describe workflows. [MCP](mcp.en.md) connects external tool services. Enable the capabilities each agent needs.

Create [scheduled tasks](cron.en.md) in the Console to send messages or run agent requests on a schedule. Configure a [heartbeat](heartbeat.en.md) for periodic checks.

[Create and export a backup](backup.en.md) before upgrading. Only one instance should write to a working directory at a time.
