# QwenPaw

[English](README.md) · [部署指南](docs/quickstart.zh.md) · [发布记录](https://github.com/biaobiaobiao108/qwenpaw/releases)

QwenPaw 是自托管的个人 AI 助理。你可以在 Web 控制台里对话，也可以接入微信、Discord、飞书、Telegram 或 QQ。每个智能体拥有独立的工作区和会话记录。

本仓库基于 [AgentScope QwenPaw](https://github.com/agentscope-ai/QwenPaw) 改造。React 控制台与 TypeScript 后端共用一个 Bun 服务，生产环境使用单个 Docker 容器。

## 启动

安装 Docker 和 Compose 后，在仓库根目录执行以下命令。

```bash
docker compose pull
docker compose up -d
docker compose logs --tail 50 qwenpaw
```

打开 [控制台](http://127.0.0.1:8088/)，在「设置 → 模型」中配置提供商和对话模型，再发送第一条消息。模型服务需要能从容器内访问。

Compose 默认使用 `ghcr.io/biaobiaobiao108/qwenpaw:latest`，只向宿主机回环地址发布端口。请在开放远程访问前启用认证。固定版本、本地构建和卷路径见[部署指南](docs/quickstart.zh.md)。

## 常用操作

| 目标 | 操作 |
| --- | --- |
| 在聊天软件中收发消息 | [配置频道](docs/channels.zh.md) |
| 让智能体执行特定工作流程 | [管理 Skills](docs/skills.zh.md) |
| 连接外部工具服务 | [配置 MCP](docs/mcp.zh.md) |
| 定期运行任务或发送提醒 | [设置定时任务](docs/cron.zh.md) |
| 升级或迁移实例 | [备份与恢复](docs/backup.zh.md) |

## 本地开发

使用 `package.json` 指定的 Bun 版本。开发服务器在同一端口提供前端资源和后端 API。

```bash
bun install --frozen-lockfile
bun run dev
```

修改后运行以下检查。

```bash
bun run check
bun run lint
bun run fmt:check
bun run test:server
bun run test:console
bun run build
```

[贡献指南](CONTRIBUTING_zh.md) · [发布流程](RELEASING_zh.md) · [安全问题报告](SECURITY.md) · [Apache License 2.0](LICENSE)
