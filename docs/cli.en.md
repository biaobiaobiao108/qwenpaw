# CLI

QwenPaw ships one CLI with two subcommands. Agents, channels, models,
Skills and MCP servers are managed in the Console UI or through the
`config.json` and `agent.json` files it writes; there are no per-domain
CLI subcommands.

## Usage

```text
qwenpaw app [--host <host>] [--port <port>]   Start the server
qwenpaw init [--defaults] [--accept-security] [--force]
                                              Create config.json if missing
qwenpaw --help                                Show this help
```

### qwenpaw init

Creates `config.json` under the working directory if it does not exist.
If the file already exists, `init` prints its path and does nothing;
pass `--force` to overwrite it. `--defaults` writes default values
without prompting, and `--accept-security` records acceptance of the
security notice.

### qwenpaw app

Starts the server (Console UI plus API) in the foreground. Defaults:
listen on `127.0.0.1:8088`. Use `--host 0.0.0.0` to also accept
connections from other devices on the network.

## Environment variables

| Variable              | Default       | Meaning                          |
|-----------------------|---------------|----------------------------------|
| `QWENPAW_HOST`        | `127.0.0.1`   | Listen host                      |
| `QWENPAW_PORT`        | `8088`        | Listen port                      |
| `QWENPAW_WORKING_DIR` | `~/.qwenpaw`  | Working directory (config, data) |

Authentication is configured separately through `QWENPAW_AUTH_ENABLED`,
`QWENPAW_AUTH_USERNAME` and `QWENPAW_AUTH_PASSWORD`; see
[docker-compose.yml](../docker-compose.yml) and [Security](./security).

## Then what

After `qwenpaw app` is running, open the Console in your browser and:

1. Add a model provider (Settings → Models).
2. Optionally connect a channel (wechat, Discord, Feishu, Telegram, QQ).
3. Chat with the agent; install Skills and configure MCP servers from
   the Agent settings pages.

For user-visible behavior of each setting, see the other pages in this
documentation set.
