# Quick start

Production deployments use Docker and Compose. Run the Compose commands from the repository root.

```bash
git clone https://github.com/biaobiaobiao108/qwenpaw.git
cd qwenpaw
docker compose pull
docker compose up -d
curl -fsS http://127.0.0.1:8088/api/healthz
```

Open the [Console](http://127.0.0.1:8088/). In **Settings → Models**, configure a provider and select a chat model. Send a message in Chat. For a local inference service, enter an address reachable from the container.

## Select an image

Compose defaults to `ghcr.io/biaobiaobiao108/qwenpaw:latest`. To pin a version, set `QWENPAW_IMAGE=ghcr.io/biaobiaobiao108/qwenpaw:2.4.2` in the repository's `.env` file. Choose a version from [Releases](https://github.com/biaobiaobiao108/qwenpaw/releases). Check the effective image with `docker compose config --images`.

To run the current source, build and start a local image. Set `QWENPAW_IMAGE=qwenpaw:latest` in `.env` to keep using it.

```bash
bash scripts/docker_build.sh qwenpaw:latest
QWENPAW_IMAGE=qwenpaw:latest docker compose up -d --pull never
```

## Data and access

| Volume | Container path | Contents |
| --- | --- | --- |
| `qwenpaw-data` | `/app/working` | Configuration, workspaces and conversations |
| `qwenpaw-secrets` | `/app/working.secret` | Model credentials and other secrets |
| `qwenpaw-backups` | `/app/working.backups` | Backup archives |

The first start creates the default configuration. Before upgrading, create and export a [backup](backup.en.md), then run `docker compose pull` and `docker compose up -d`. Keep all three volumes.

By default, the host publishes the service only on `127.0.0.1:8088`. Before allowing remote access, set `QWENPAW_AUTH_ENABLED=true` in the Compose service environment and pass in `QWENPAW_AUTH_USERNAME` and `QWENPAW_AUTH_PASSWORD` from the environment. Keep passwords out of version control.

## Next steps

Connect WeChat, Discord, Feishu, Telegram or QQ in the Console. Choose [Skills](skills.en.md), connect [MCP tools](mcp.en.md) or create [scheduled tasks](cron.en.md) for each agent. For development, see the [README](../README.md#local-development).
