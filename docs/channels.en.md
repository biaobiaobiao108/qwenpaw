# Channels

A **channel** is where you talk to QwenPaw: connect Feishu and it replies in Feishu; same for QQ, WeChat, Discord and Telegram. If that term is new, see [Introduction](./intro).

Two ways to configure channels:

- **Console** (recommended) — In the [Console](./console) under **Settings → Channels**, click a channel card, enable it and fill in credentials in the drawer. Changes take effect when you save.
- **Edit `agent.json` directly** — Agent workspace config at `~/.qwenpaw/workspaces/{agent_id}/agent.json`, set `enabled: true` and fill in that platform's credentials. Saving triggers a reload without restarting the app.

Send a test message from the platform after saving to verify delivery and replies.

Below is how to get credentials and fill config for each channel.

---

## Feishu (Lark)

The Feishu channel receives messages via **WebSocket long connection** (no public IP or webhook). Sending uses the Feishu Open API. It supports text, image, and file in both directions. For group chats, `chat_id` and `message_id` are included in the request message metadata for downstream deduplication and context.

### Create a Feishu app and get credentials

1. Open the [Feishu Open Platform](https://open.feishu.cn/app) and create an enterprise app

![Feishu](https://img.alicdn.com/imgextra/i4/O1CN01pb7WtO1Zvl6rlQllk_!!6000000003257-2-tps-4082-2126.png)

![Build](https://img.alicdn.com/imgextra/i4/O1CN018o4NsY1Q0fC22LtRv_!!6000000001914-2-tps-4082-2126.png)

2. In **Credentials & Basic Info**, copy **App ID** and **App Secret**

![ID & Secret](https://img.alicdn.com/imgextra/i2/O1CN01XISo4K2A9nPrMUT4f_!!6000000008161-2-tps-4082-2126.png)

3. Fill **App ID** and **App Secret** in `agent.json` (see "Fill agent.json" below) and save

4. Run **`qwenpaw app`** to start QwenPaw

5. Back in the Feishu console, enable **Bot** under **Add Features**

![Bot](https://img.alicdn.com/imgextra/i3/O1CN01kqWyqE1mM7IAlSf8k_!!6000000004939-2-tps-4082-2126.png)

6. Under **Permissions & Scopes**, select **Batch import/export scopes** and paste the following JSON:

```json
{
  "scopes": {
    "tenant": [
      "aily:file:read",
      "aily:file:write",
      "aily:message:read",
      "aily:message:write",
      "corehr:file:download",
      "im:chat",
      "im:message",
      "im:message.group_msg",
      "im:message.p2p_msg:readonly",
      "im:message.reactions:read",
      "im:resource",
      "contact:user.base:readonly"
    ],
    "user": []
  }
}
```

![Import/Export](https://img.alicdn.com/imgextra/i1/O1CN01mrXvWI1tiHm1tm9BE_!!6000000005935-2-tps-4082-2126.png)

![JSON](https://img.alicdn.com/imgextra/i4/O1CN01YJPgEg20OmDC1SfEa_!!6000000006840-2-tps-4082-2126.png)

![Confirm](https://img.alicdn.com/imgextra/i3/O1CN01J37Aq41GH1B7NgLYi_!!6000000000596-2-tps-4082-2126.png)

![Confirm](https://img.alicdn.com/imgextra/i1/O1CN01N0ZPMt1LM7fi35WAn_!!6000000001284-2-tps-4082-2126.png)

7. Under **Events & Callbacks**, click **Event configuration**, and choose **Receive events through persistent connection** as the subscription mode (no public IP needed)

> **Note:** Follow this order: Configure App ID/Secret → start `qwenpaw app` → then configure the long connection in the Feishu console. If errors persist, try stopping the qwenpaw service and restarting `qwenpaw app`.

![WebSocket](https://img.alicdn.com/imgextra/i3/O1CN01XdU7hK1fVY8gIDhZK_!!6000000004012-2-tps-4082-2126.png)

8. Select **Add Events**, search for **Message received**, and subscribe to **Message received v2.0**

![Receive](https://img.alicdn.com/imgextra/i1/O1CN01EE4iZf1CnIdDDeli6_!!6000000000125-2-tps-4082-2126.png)

![Click](https://img.alicdn.com/imgextra/i2/O1CN01PlzsFU1JhWx9EcuPc_!!6000000001060-2-tps-4082-2126.png)

![Result](https://img.alicdn.com/imgextra/i2/O1CN01fiMjkp24mN51TyWcI_!!6000000007433-2-tps-4082-2126.png)

<div id="feishu-callback-config"></div>

9. Under **Events & Callbacks**, click **Callback configuration**, and choose **Receive events through persistent connection** as the subscription mode (no public IP needed)

![WebSocket](https://img.alicdn.com/imgextra/i4/O1CN015r6kS71DLBxFDJQWe_!!6000000000199-2-tps-1671-848.png)

10. Select **Add Callback**, search for **Card callback interaction**, and subscribe to **Card callback interaction** (`card.action.trigger`)

![Receive](https://img.alicdn.com/imgextra/i3/O1CN017s7lz724GJMzKKKnC_!!6000000007363-2-tps-1685-855.png)

![Click](https://img.alicdn.com/imgextra/i4/O1CN01CcGGmW1K0JCp7cQQV_!!6000000001101-2-tps-1679-847.png)

![Result](https://img.alicdn.com/imgextra/i3/O1CN01V9kzMj1CbqkBnSI0x_!!6000000000100-2-tps-1682-847.png)

11. Under **App Versions** → **Version Management & Release**, **Create a version**, fill in basic info, **Save** and **Publish**

![Create](https://img.alicdn.com/imgextra/i3/O1CN01mzOHs11cdO4MnZMcX_!!6000000003623-2-tps-4082-2126.png)

![Info](https://img.alicdn.com/imgextra/i1/O1CN01y1SkZP24hKiufZpb5_!!6000000007422-2-tps-4082-2126.png)

![Save](https://img.alicdn.com/imgextra/i2/O1CN01o1Wq3n2AD0BkIVidL_!!6000000008168-2-tps-4082-2126.png)

![pub](https://img.alicdn.com/imgextra/i1/O1CN01dcWI7F1PmSuniDLJx_!!6000000001883-2-tps-4082-2126.png)

### Fill agent.json

Find `channels.feishu` in your agent's `agent.json` (e.g., `~/.qwenpaw/workspaces/default/agent.json`). Only **App ID** and **App Secret** are required (copy from the Feishu console under Credentials & basic info):

```json
"feishu": {
  "enabled": true,
  "bot_prefix": "[BOT]",
  "app_id": "cli_xxxxx",
  "app_secret": "your App Secret",
  "domain": "feishu",
  "share_session_in_group": false
}
```

**Feishu-specific fields:**

| Field                    | Type   | Default         | Description                                                                                                                                 |
| ------------------------ | ------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_id`                 | string | `""` (required) | Feishu App ID                                                                                                                               |
| `app_secret`             | string | `""` (required) | Feishu App Secret                                                                                                                           |
| `domain`                 | string | `"feishu"`      | `"feishu"` (China) or `"lark"` (International)                                                                                              |
| `encrypt_key`            | string | `""`            | Event encryption key (optional)                                                                                                             |
| `verification_token`     | string | `""`            | Event verification token (optional)                                                                                                         |
| `share_session_in_group` | bool   | `false`         | If `true`, all members in a group share one session; if `false`, each member gets an independent session                                    |
| `ignore_mention_all`     | bool   | `false`         | Ignore group messages that mention everyone without directly mentioning the bot. Available under **Channels → Feishu → Advanced Settings**. |
| `media_dir`              | string | `null`          | Directory for received media files                                                                                                          |

> **Tip:** Other fields (encrypt_key, verification_token, media_dir) are optional; with WebSocket mode you can omit them (defaults apply).

**Dependencies:** none extra; the Feishu client is implemented in the server with the bundled `ws` dependency.

No extra package is required for SOCKS proxies; configure the proxy in the channel settings.

> **Note:** You can also fill in **App ID** and **App Secret** in the Console UI, but you must restart the qwenpaw service before continuing with the long-connection configuration.
> ![Feishu channel configuration form](https://img.alicdn.com/imgextra/i2/O1CN01I0r1qKzD1EJ3FPfU_!!6000000003063-2-tps-1600-1000.png)

### Recommended bot permissions

The JSON in step 6 grants the following permissions (app identity) for messaging and files:

| Permission name                     | Permission ID                  | Type    | Notes         |
| ----------------------------------- | ------------------------------ | ------- | ------------- |
| Get file                            | aily:file:read                 | App     | -             |
| Upload file                         | aily:file:write                | App     | -             |
| Get message                         | aily:message:read              | App     | -             |
| Send message                        | aily:message:write             | App     | -             |
| Download file                       | corehr:file:download           | App     | -             |
| Get/update group info               | im:chat                        | App     | -             |
| Get/send chat and group messages    | im:message                     | App     | -             |
| Get all group messages (sensitive)  | im:message.group_msg           | App     | -             |
| Read user-to-bot DMs                | im:message.p2p_msg:readonly    | App     | -             |
| View message reactions              | im:message.reactions:read      | App     | -             |
| Get/upload image and file resources | im:resource                    | App     | -             |
| **Read contact as app**             | **contact:user.base:readonly** | **App** | **See below** |

> **User display name (recommended):** To show **user nicknames** in sessions and logs (e.g. "张三#1d1a" instead of "unknown#1d1a"), enable the contact read permission **Read contact as app** (`contact:user.base:readonly`). Without it, Feishu only returns identity fields (e.g. open_id) and not the user's name, so QwenPaw cannot resolve nicknames. After enabling, publish or update the app version so the permission takes effect.

### Add the bot to favorites

1. In the **Workplace**, tap add **Favorites**

![Add favorite](https://img.alicdn.com/imgextra/i2/O1CN01G32zCo1gKqUyJH8H7_!!6000000004124-2-tps-2614-1488.png)

2. Search for the bot name you created and tap **Add**

![Add](https://img.alicdn.com/imgextra/i3/O1CN01paAwW31XhRUuRq7vi_!!6000000002955-2-tps-3781-2154.png)

3. The bot will appear in your favorites; tap it to open the chat

![Added](https://img.alicdn.com/imgextra/i4/O1CN012n7SOT1D07imvq7LY_!!6000000000153-2-tps-2614-1488.png)

![Chat](https://img.alicdn.com/imgextra/i2/O1CN01upVEJw1zKMmYtP9PP_!!6000000006695-2-tps-2614-1488.png)

---

## Discord

### Get a Bot Token

1. Open the [Discord Developer Portal](https://discord.com/developers/applications)

![Discord Developer Portal](https://img.alicdn.com/imgextra/i2/O1CN01oV68yZ1sb7y3nGoQN_!!6000000005784-2-tps-4066-2118.png)

2. Create a new application (or select an existing one)

![Create application](https://img.alicdn.com/imgextra/i2/O1CN01eA9lA71kMukVCWR4y_!!6000000004670-2-tps-3726-1943.png)

3. Go to **Bot** in the left sidebar, create a bot, and copy the **Token**

![Token](https://img.alicdn.com/imgextra/i1/O1CN01iuPiUe1lJzqEiIu23_!!6000000004799-2-tps-2814-1462.png)

4. Scroll down, enable **Message Content Intent** and **Send Messages** for the bot, then save

![Permissions](https://img.alicdn.com/imgextra/i4/O1CN01EXH4w51FSdbxYKLG9_!!6000000000486-2-tps-4066-2118.png)

5. In **OAuth2 → URL Generator**, enable `bot`, grant **Send Messages**, and generate the invite link

![Bot](https://img.alicdn.com/imgextra/i2/O1CN01B2oXx71KVS7kjKSEm_!!6000000001169-2-tps-4066-2118.png)

![Send Messages](https://img.alicdn.com/imgextra/i3/O1CN01DlU9oi1QYYVBPoUIA_!!6000000001988-2-tps-4066-2118.png)

![Link](https://img.alicdn.com/imgextra/i2/O1CN01ljhh1j1OZLxb2mAkO_!!6000000001719-2-tps-4066-2118.png)

6. Open the link in your browser; it will redirect to Discord. Add the bot to your server

![Server](https://img.alicdn.com/imgextra/i2/O1CN01QlcQPI1KzgGTWtZnb_!!6000000001235-2-tps-2798-1822.png)

![Server](https://img.alicdn.com/imgextra/i4/O1CN01ihF0dW1xC0Jw8uwm6_!!6000000006406-2-tps-2798-1822.png)

7. You can see the bot is now in your server

![Bot in server](https://img.alicdn.com/imgextra/i4/O1CN01IDPCke1S1EvIIqtX9_!!6000000002186-2-tps-2798-1822.png)

### Configure the Bot

You can configure via the Console UI or by editing the agent workspace `agent.json`.

**Method 1:** Configure in the Console

Go to **Settings → Channels**, click **Discord**, and enter the **Bot Token** you obtained.

![Discord channel configuration form](https://img.alicdn.com/imgextra/i3/O1CN01vavSbKAqIgL3FPfU_!!6000000004610-2-tps-1600-1000.png)

**Method 2:** Edit agent workspace `agent.json`

Find `channels.discord` in your agent's `agent.json` (e.g., `~/.qwenpaw/workspaces/default/agent.json`) and fill in the fields, for example:

```json
"discord": {
  "enabled": true,
  "bot_prefix": "[BOT]",
  "bot_token": "your Bot Token",
  "http_proxy": "",
  "http_proxy_auth": ""
}
```

**Discord-specific fields:**

| Field             | Type   | Default         | Description                                                                            |
| ----------------- | ------ | --------------- | -------------------------------------------------------------------------------------- |
| `bot_token`       | string | `""` (required) | Discord bot token                                                                      |
| `http_proxy`      | string | `""`            | HTTP proxy URL (useful in China)                                                       |
| `http_proxy_auth` | string | `""`            | Proxy authentication string (format: `username:password`, leave empty if not required) |

> **Tip:** Accessing the Discord API from China may require a proxy.

---

## QQ

### Get QQ bot credentials

1. Open the [QQ Developer Platform](https://q.qq.com/)

![Platform](https://img.alicdn.com/imgextra/i4/O1CN01OjCvUf1oT6ZDWpEk5_!!6000000005225-2-tps-4082-2126.png)

2. Create a **bot application** and click to open the edit page

![bot](https://img.alicdn.com/imgextra/i3/O1CN01xBbXWa1pSTdioYFdg_!!6000000005359-2-tps-4082-2126.png)

![confirm](https://img.alicdn.com/imgextra/i3/O1CN01zt7w0V1Ij4fjcm5MS_!!6000000000928-2-tps-4082-2126.png)

3. Go to **Callback config** → enable **C2C message events** under **Direct message events**, and **At-event for group messages** under **Group events**, then confirm

![c2c](https://img.alicdn.com/imgextra/i4/O1CN01HDSoX91iOAbTVULZf_!!6000000004402-2-tps-4082-2126.png)

![at](https://img.alicdn.com/imgextra/i4/O1CN01UJn1AK1UKatKkjMv4_!!6000000002499-2-tps-4082-2126.png)

4. In **Sandbox config** → **Message list**, click **Add member** and add **yourself**

![1](https://img.alicdn.com/imgextra/i4/O1CN01BSdkXl1ckG0dC7vH9_!!6000000003638-2-tps-4082-2126.png)

![1](https://img.alicdn.com/imgextra/i4/O1CN01LGYUMe1la1hmtcuyY_!!6000000004834-2-tps-4082-2126.png)

5. In **Developer settings**, get **AppID** and **AppSecret** (ClientSecret) and fill them into config (see below). Add your server’s **IP to the whitelist** — only whitelisted IPs can call the Open API outside sandbox.

   > **Tip:** If you are using ModelScope Creative Space to deploy QwenPaw, the IP whitelist for QQ channel should be: `47.92.200.108`

![1](https://img.alicdn.com/imgextra/i4/O1CN012UQWI21cnvBAUcz54_!!6000000003646-2-tps-4082-2126.png)

6. In sandbox config, scan the QR code with QQ to add the bot to your message list

![1](https://img.alicdn.com/imgextra/i3/O1CN01r1OvPy1kcwc30w32K_!!6000000004705-2-tps-4082-2126.png)

### Fill agent.json

In your agent's `agent.json` (e.g., `~/.qwenpaw/workspaces/default/agent.json`), find `channels.qq` and set `app_id` and `client_secret` to the values above:

```json
"qq": {
  "enabled": true,
  "bot_prefix": "[BOT]",
  "app_id": "your AppID",
  "client_secret": "your AppSecret"
}
```

**QQ-specific fields:**

| Field                    | Type   | Default         | Description                                                              |
| ------------------------ | ------ | --------------- | ------------------------------------------------------------------------ |
| `app_id`                 | string | `""` (required) | QQ bot App ID                                                            |
| `client_secret`          | string | `""` (required) | QQ bot Client Secret (AppSecret)                                         |
| `markdown_enabled`       | bool   | `false`         | Whether to enable Markdown messages (requires QQ platform authorization) |
| `max_reconnect_attempts` | int    | `-1`            | WebSocket max reconnect attempts (`-1` = unlimited)                      |

> **Note:** Fill in **AppID** and **AppSecret** as two separate fields; do not concatenate them into a single token.

You can also fill them in the Console UI.

![QQ channel configuration form](https://img.alicdn.com/imgextra/i3/O1CN01sPoAAArYGGK3FPfU_!!6000000007179-2-tps-1600-1000.png)

---

## WeChat Personal (iLink)

The WeChat iLink Bot channel lets you run an AI bot via a **personal WeChat account** — no enterprise account required — using the official [iLink Bot HTTP API](https://weixin.qq.com/cgi-bin/readtemplate?t=ilink/chatbot) protocol.

> **Note**: WeChat personal bots (iLink protocol) are currently in limited beta. You need to apply for access before using this feature.

### How it works

- **Receiving messages**: Uses HTTP long-polling (`getupdates`) to continuously fetch new messages. Supports text, images, voice (ASR transcription), files, and videos.
- **Authentication** saves the token to the agent's `agent.json` when you scan through the Console. If both the configured token and the token file are empty, the channel requests a QR code on startup and saves the resulting token to the file.
- **Sending messages**: Replies via `sendmessage`. Currently only text is supported (iLink API limitation).

### QR code login (recommended via Console)

1. Open the QwenPaw Web Console and go to **Settings → Channels → WeChat Personal (iLink)**.
2. Click **Get Login QR Code** and wait for the QR code to appear.
3. Scan the QR code with your WeChat mobile app and confirm authorization.
4. Once confirmed, the Bot Token is automatically filled in the form — click **Save**.

### Configure via config file

You can also configure directly in the agent workspace `agent.json` (e.g., `~/.qwenpaw/workspaces/default/agent.json`):

```json
"wechat": {
  "enabled": true,
  "bot_token": "your_bot_token",
  "bot_token_file": "",
  "base_url": "",
  "media_dir": "~/.qwenpaw/media",
  "dm_policy": "allowlist",
  "group_policy": "allowlist"
}
```

**WeChat Personal-specific fields:**

| Field            | Type   | Default                               | Description                                                                           |
| ---------------- | ------ | ------------------------------------- | ------------------------------------------------------------------------------------- |
| `bot_token`      | string | `""`                                  | Bearer token obtained after QR code authorization. The channel uses this value first. |
| `bot_token_file` | string | `<workspace>/wechat/wechat_bot_token` | File the channel reads when no token is configured and writes after startup QR login. |
| `base_url`       | string | official default                      | iLink API base URL; leave empty to use the official default                           |
| `media_dir`      | string | `~/.qwenpaw/media`                    | Directory to save received images and files                                           |

Each agent stores its reply cache in `wechat/wechat_context_tokens.json` in its workspace. If you relied on the old `wechat_bot_token` in the QwenPaw data root, scan again or set `bot_token_file` to the old file's full path for the corresponding agent. Incoming messages rebuild the reply cache.

### Configure via environment variables

```bash
WECHAT_CHANNEL_ENABLED=1
WECHAT_BOT_TOKEN=your_bot_token
WECHAT_BOT_TOKEN_FILE=
WECHAT_MEDIA_DIR=~/.qwenpaw/media
WECHAT_DM_POLICY=open
WECHAT_GROUP_POLICY=open
```

---

## Telegram

Disabling or reloading Telegram cancels the active long poll, inbound media downloads, and any pending retry delay.

### Get Telegram bot credentials

1. Open Telegram and search for `@BotFather` to add a Bot (make sure it is the official @BotFather with a blue verified badge).
2. Open the chat with @BotFather and follow the instructions to create a new bot

   ![Create bot](https://img.alicdn.com/imgextra/i1/O1CN01wVVmbY1qkcxBn8Oc0_!!6000000005534-0-tps-817-1279.jpg)

3. Create the bot name in the dialog and copy the bot_token

   ![Copy token](https://img.alicdn.com/imgextra/i3/O1CN01KUMvBW1UnuF599tNX_!!6000000002563-0-tps-1209-1237.jpg)

### Configure the Bot

You can configure via the Console UI or by editing the agent workspace `agent.json`.

**Method 1:** Configure in the Console

Go to **Settings → Channels**, click **Telegram**, and enter the **Bot Token** you obtained.

![Telegram channel configuration form](https://img.alicdn.com/imgextra/i4/O1CN01UeAXENQy1gJ3FPfU_!!6000000004078-2-tps-1600-1000.png)

**Method 2:** Edit agent workspace `agent.json`

Find `channels.telegram` in your agent's `agent.json` (e.g., `~/.qwenpaw/workspaces/default/agent.json`) and fill in the fields, for example:

```json
"telegram": {
    "enabled": true,
    "bot_prefix": "[BOT]",
    "bot_token": "your Bot Token",
    "http_proxy": "",
    "http_proxy_auth": ""
}
```

**Telegram-specific fields:**

| Field             | Type   | Default         | Description                                                                     |
| ----------------- | ------ | --------------- | ------------------------------------------------------------------------------- |
| `bot_token`       | string | `""` (required) | Telegram Bot Token                                                              |
| `http_proxy`      | string | `""`            | Proxy address (e.g., `http://127.0.0.1:7890`)                                   |
| `http_proxy_auth` | string | `""`            | Proxy authentication (format: `username:password`, leave empty if not required) |

> **Tip:** Accessing the Telegram API from China may require a proxy.

### Notes

To control who can interact with the bot, use the common access control fields (`dm_policy`, `group_policy`, `allow_from`, `deny_message`, `require_mention`) described at the top of this page. It is still recommended to avoid exposing your bot username publicly.

It is recommended to configure the following in `@BotFather`:

```
/setprivacy -> ENABLED    # Restrict bot reply permissions
/setjoingroups -> DISABLED # Block group invitations
```

---

## Appendix

### Config overview

| Channel    | Config key | Main fields                                                                                                              |
| ---------- | ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| Feishu     | feishu     | app_id, app_secret, domain; optional encrypt_key, verification_token, media_dir, share_session_in_group                  |
| Discord    | discord    | bot_token; optional http_proxy, http_proxy_auth                                                                          |
| QQ         | qq         | app_id, client_secret, markdown_enabled, max_reconnect_attempts                                                          |
| Telegram   | telegram   | bot_token; optional http_proxy, http_proxy_auth                                                                          |
| WeChat     | wechat     | bot_token (or QR login); optional bot_token_file, base_url, media_dir                                                    |

All channels also support the common access control fields (`dm_policy`, `group_policy`, `allow_from`, `deny_message`, `require_mention`) documented in the common fields section below.

Field details and structure are in the tables above and [Config & working dir](./config).

### Common fields

All channels support the following common fields:

| Field                    | Type     | Default  | Description                                                               |
| ------------------------ | -------- | -------- | ------------------------------------------------------------------------- |
| `enabled`                | bool     | `false`  | Whether to enable this channel                                            |
| `bot_prefix`             | string   | `""`     | Bot reply prefix (e.g., `[BOT]`)                                          |
| `show_tool_calls`        | bool     | `true`   | Whether to show tool call information                                     |
| `show_tool_results`      | bool     | `true`   | Whether to show tool result text; result media is always sent             |
| `tool_call_max_length`   | int      | `200`    | Tool call preview length; `0` means unlimited                             |
| `tool_result_max_length` | int      | `500`    | Tool result preview length; `0` means unlimited                           |
| `show_thinking`          | bool     | `true`   | Whether to show thinking/reasoning content                                |
| `dm_policy`              | string   | `"allowlist"` | Direct message access policy: `"open"` (open) / `"allowlist"` (whitelist) |
| `group_policy`           | string   | `"allowlist"` | Group chat access policy: `"open"` (open) / `"allowlist"` (whitelist)     |
| `access_control_dm`      | bool     | `true`        | Require approval for unknown direct-message senders                    |
| `access_control_group`   | bool     | `true`        | Require approval for unknown group-chat senders                        |
| `allow_from`             | string[] | `[]`     | Whitelist (effective when policy is `"allowlist"`)                        |
| `deny_message`           | string   | `""`     | Denial message when access is denied                                      |
| `require_mention`        | bool     | `false`  | Whether @mention is required to respond                                   |

### Multi-modal message support

Support for **receiving** (user → bot) and **sending** (bot → user) text, image, video, audio, and file varies by channel. **✓** = supported. **🚧** = under construction (implementable but not yet done). **✗** = not supported (not possible on this channel).

| Channel    | Recv text | Recv image | Recv video | Recv audio | Recv file | Send text | Send image | Send video | Send audio | Send file |
| ---------- | --------- | ---------- | ---------- | ---------- | --------- | --------- | ---------- | ---------- | ---------- | --------- |
| Feishu     | ✓         | ✓          | ✓          | ✓          | ✓         | ✓         | ✓          | ✓          | ✓          | ✓         |
| Discord    | ✓         | ✓          | ✓          | ✓          | ✓         | ✓         | ✓          | ✓          | ✓          | ✓         |
| QQ         | ✓         | ✓          | ✓          | ✓          | ✓         | ✓         | ✓          | ✓          | ✓          | ✓         |
| WeChat     | ✓         | ✓          | ✓          | ✓          | ✓         | ✓         | ✓          | ✓          | ✓          | ✓         |
| Telegram   | ✓         | ✓          | ✓          | ✓          | ✓         | ✓         | ✓          | ✓          | ✓          | ✓         |

Notes:

- **Feishu**: WebSocket long connection for receiving; Open API for sending. Text / image / file supported both ways; message metadata includes `feishu_chat_id` and `feishu_message_id` for group context and dedup.
- **Discord**: Attachments are parsed as image / video / audio / file for the agent; sending real media is 🚧 (currently link-only in reply). possible on this channel).
- **QQ**: Receiving attachments as multimodal and sending real media are 🚧; currently text + link-only. be encoded as Base64.
- **Matrix**: Receives image, video, audio, and file attachments via `mxc://` media URLs. Sends media by uploading to the homeserver and sending native Matrix media messages (`m.image`, `m.video`, `m.audio`, `m.file`).

### Changing config via HTTP

With the app running you can read and update channel config; changes are written to `agent.json` and applied automatically:

- `GET /config/channels` — List all channels
- `PUT /config/channels` — Replace all
- `PUT /config/channels/{channel_name}` — Update one

---

## Related pages

- [Introduction](./intro) — What the project can do
- [Quick start](./quickstart) — Install and first run
- [Heartbeat](./heartbeat) — Scheduled check-in / digest
- [CLI](./cli) — init, app, cron, clean
- [Config & working dir](./config) — Configuration files and working directory
