# CLI

QwenPaw 只有一个 CLI，包含两个子命令。Agent、频道、模型、Skill 和
MCP 服务在 Console 界面中管理（或修改其写入的 `config.json` 与
`agent.json` 文件）；CLI 不提供按领域拆分的子命令。

## 用法

```text
qwenpaw app [--host <host>] [--port <port>]   启动服务
qwenpaw init [--defaults] [--accept-security] [--force]
                                              配置缺失时创建 config.json
qwenpaw --help                                显示帮助
```

### qwenpaw init

在工作目录下创建 `config.json`（已存在时只打印路径、不做修改，加
`--force` 才覆盖）。`--defaults` 表示使用默认值且不交互询问，
`--accept-security` 表示已接受安全提示。

### qwenpaw app

在前台启动服务（Console 界面 + API）。默认监听 `127.0.0.1:8088`；加
`--host 0.0.0.0` 后局域网其他设备也能访问。

## 环境变量

| 变量                  | 默认值       | 含义                 |
|-----------------------|--------------|----------------------|
| `QWENPAW_HOST`        | `127.0.0.1`  | 监听地址             |
| `QWENPAW_PORT`        | `8088`       | 监听端口             |
| `QWENPAW_WORKING_DIR` | `~/.qwenpaw` | 工作目录（配置与数据）|

认证通过 `QWENPAW_AUTH_ENABLED`、`QWENPAW_AUTH_USERNAME` 和
`QWENPAW_AUTH_PASSWORD` 单独配置，见
[docker-compose.yml](../docker-compose.yml) 与[安全](./security)。

## 接下来做什么

`qwenpaw app` 运行后，在浏览器打开 Console：

1. 添加模型提供商（设置 → 模型）。
2. 按需接入频道（微信、Discord、飞书、Telegram、QQ）。
3. 与 Agent 对话；在 Agent 设置页面安装 Skill、配置 MCP 服务。

各设置的实际行为见本套文档的其他页面。
