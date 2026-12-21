# -*- coding: utf-8 -*-
"""SDK-free readers for retained official channel environment entries."""

from collections.abc import Mapping


def read_channel_env(
    channel_key: str,
    environ: Mapping[str, str],
) -> dict | None:
    """Parse the old entry exactly; never construct or import a channel."""
    if channel_key == "telegram":
        return {
            "enabled": environ.get("TELEGRAM_CHANNEL_ENABLED", "0") == "1",
            **{
                key: environ.get("TELEGRAM_" + key.upper(), "")
                for key in (
                    "bot_token",
                    "base_url",
                    "http_proxy",
                    "http_proxy_auth",
                    "bot_prefix",
                    "deny_message",
                )
            },
            "show_typing": environ.get("TELEGRAM_SHOW_TYPING", "1") == "1",
            "require_mention": environ.get("TELEGRAM_REQUIRE_MENTION", "0")
            == "1",
            **{
                key: environ.get("TELEGRAM_" + key.upper(), "open")
                for key in ("dm_policy", "group_policy")
            },
            "allow_from": [
                item.strip()
                for item in environ.get("TELEGRAM_ALLOW_FROM", "").split(",")
                if item.strip()
            ],
        }
    if channel_key == "discord":
        return {
            "enabled": environ.get("DISCORD_CHANNEL_ENABLED", "1") == "1",
            **{
                key: environ.get("DISCORD_" + key.upper(), "")
                for key in (
                    "bot_token",
                    "http_proxy",
                    "http_proxy_auth",
                    "bot_prefix",
                    "deny_message",
                    "media_dir",
                )
            },
            **{
                key: environ.get("DISCORD_" + key.upper(), "open")
                for key in ("dm_policy", "group_policy")
            },
            **{
                key: environ.get("DISCORD_" + key.upper(), "0") == "1"
                for key in (
                    "require_mention",
                    "accept_bot_messages",
                    "streaming_enabled",
                )
            },
            "allow_from": [
                item.strip()
                for item in environ.get("DISCORD_ALLOW_FROM", "").split(",")
                if item.strip()
            ],
        }
    if channel_key == "feishu":
        prefix = "FEISHU_"
        values = {
            "enabled": environ.get(prefix + "CHANNEL_ENABLED", "0") == "1",
            **{
                key: environ.get(prefix + key.upper(), "")
                for key in ("bot_prefix", "media_dir", "deny_message")
            },
            **{
                key: environ.get(prefix + key.upper(), "open")
                for key in ("dm_policy", "group_policy")
            },
            "allow_from": [
                item.strip()
                for item in environ.get(prefix + "ALLOW_FROM", "").split(",")
                if item.strip()
            ],
            **{
                key: environ.get(prefix + key.upper(), "0") == "1"
                for key in (
                    "require_mention",
                    "streaming_enabled",
                    "share_session_in_group",
                )
            },
            **{
                key: environ.get(prefix + key.upper(), "")
                for key in (
                    "app_id",
                    "app_secret",
                    "encrypt_key",
                    "verification_token",
                )
            },
        }
        values["domain"] = environ.get("FEISHU_DOMAIN", "feishu")
        return values
    if channel_key == "qq":
        return {
            "enabled": environ.get("QQ_CHANNEL_ENABLED", "1") == "1",
            "app_id": environ.get("QQ_APP_ID", ""),
            "client_secret": environ.get("QQ_CLIENT_SECRET", ""),
            "bot_prefix": environ.get("QQ_BOT_PREFIX", ""),
            "markdown_enabled": environ.get("QQ_MARKDOWN_ENABLED", "1")
            .strip()
            .lower()
            in {"1", "true", "yes", "on"},
        }
    if channel_key == "wechat":
        return {
            "enabled": environ.get("WECHAT_CHANNEL_ENABLED", "0") == "1",
            "bot_prefix": environ.get("WECHAT_BOT_PREFIX", ""),
            "dm_policy": environ.get("WECHAT_DM_POLICY", "open"),
            "group_policy": environ.get("WECHAT_GROUP_POLICY", "open"),
            "allow_from": [
                item.strip()
                for item in environ.get("WECHAT_ALLOW_FROM", "").split(",")
                if item.strip()
            ],
            "deny_message": environ.get("WECHAT_DENY_MESSAGE", ""),
            "media_dir": environ.get("WECHAT_MEDIA_DIR", ""),
            "bot_token": environ.get("WECHAT_BOT_TOKEN", ""),
            "bot_token_file": environ.get("WECHAT_BOT_TOKEN_FILE", ""),
            "base_url": environ.get("WECHAT_BASE_URL", ""),
        }
    return None
