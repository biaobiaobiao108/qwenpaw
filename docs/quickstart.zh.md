# 快速开始

生产部署需要 Docker 和 Compose。以下命令在仓库根目录执行。

```bash
git clone https://github.com/biaobiaobiao108/qwenpaw.git
cd qwenpaw
docker compose pull
docker compose up -d
curl -fsS http://127.0.0.1:8088/api/healthz
```

打开 [控制台](http://127.0.0.1:8088/)，在「设置 → 模型」中配置提供商并选定对话模型，然后在聊天页发送一条消息。使用本地模型服务时，填写容器能访问的服务地址。

## 选择镜像

Compose 默认拉取 `ghcr.io/biaobiaobiao108/qwenpaw:latest`。需要固定版本时，在仓库根目录的 `.env` 中设置 `QWENPAW_IMAGE=ghcr.io/biaobiaobiao108/qwenpaw:2.4.2`，版本号以 [发布记录](https://github.com/biaobiaobiao108/qwenpaw/releases) 为准。运行 `docker compose config --images` 核对镜像。

要运行当前源码构建的镜像，执行以下命令。若后续也使用该镜像，将 `QWENPAW_IMAGE=qwenpaw:latest` 写入 `.env`。

```bash
bash scripts/docker_build.sh qwenpaw:latest
QWENPAW_IMAGE=qwenpaw:latest docker compose up -d --pull never
```

## 数据与访问

| 卷 | 容器路径 | 内容 |
| --- | --- | --- |
| `qwenpaw-data` | `/app/working` | 配置、工作区和会话 |
| `qwenpaw-secrets` | `/app/working.secret` | 模型凭据等密钥 |
| `qwenpaw-backups` | `/app/working.backups` | 备份归档 |

首次启动会创建默认配置。升级前创建并导出[备份](backup.zh.md)，再执行 `docker compose pull` 和 `docker compose up -d`。请保留全部三个卷。

默认仅监听宿主机的 `127.0.0.1:8088`。需要远程访问时，先在 Compose 服务的 `environment` 中启用 `QWENPAW_AUTH_ENABLED=true`，通过环境变量传入 `QWENPAW_AUTH_USERNAME` 和 `QWENPAW_AUTH_PASSWORD`。不要把密码提交到仓库。

## 后续配置

在控制台配置微信、Discord、飞书、Telegram 或 QQ。可为每个智能体选择 [Skills](skills.zh.md)、连接 [MCP 工具](mcp.zh.md) 或创建[定时任务](cron.zh.md)。本地开发步骤见 [README](../README_zh.md#本地开发)。
