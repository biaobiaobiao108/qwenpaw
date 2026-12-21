# -*- coding: utf-8 -*-
"""Optional ``--deep`` network reachability checks for enabled channels.

Failures are reported as non-fatal notes (firewalls and offline use are
common). Built-in probes live here; custom channels can override
:class:`~qwenpaw.app.channels.base.BaseChannel`.doctor_connectivity_notes.
"""

from __future__ import annotations

import socket
from typing import Any, Callable

import httpx

from ..app.channels.registry import get_channel_registry
from ..config.config import (
    ChannelConfig,
    Config,
    FeishuConfig,
    QQConfig,
    TelegramConfig,
    WeChatConfig,
)
from .doctor_checks import _effective_channels_mcp, _read_workspace_agent_json

ChannelProbe = Callable[[str, Any, float], list[str]]


def _tcp_check(host: str, port: int, timeout: float) -> str | None:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            pass
    except OSError as exc:
        return str(exc)
    return None


def _http_get_ok(url: str, timeout: float) -> str | None:
    try:
        resp = httpx.get(url, timeout=timeout, follow_redirects=True)
        if resp.status_code >= 400:
            return f"HTTP {resp.status_code}"
    except httpx.RequestError as exc:
        return str(exc)
    return None





def _probe_telegram(
    agent_id: str,
    cfg: TelegramConfig,
    timeout: float,
) -> list[str]:
    url = (cfg.base_url or "").strip().rstrip(
        "/",
    ) or "https://api.telegram.org"
    err = _http_get_ok(url, timeout)
    if err:
        return [f"{agent_id}: telegram: reach {url} — {err}"]
    return []


def _probe_discord(agent_id: str, _cfg: Any, timeout: float) -> list[str]:
    err = _http_get_ok("https://discord.com/api/v10/gateway", timeout)
    if err:
        return [f"{agent_id}: discord: reach discord API — {err}"]
    return []



def _probe_feishu(
    agent_id: str,
    cfg: FeishuConfig,
    timeout: float,
) -> list[str]:
    base = (
        "https://open.feishu.cn"
        if getattr(cfg, "domain", "feishu") == "feishu"
        else "https://open.larksuite.com"
    )
    err = _http_get_ok(base + "/", timeout)
    if err:
        return [f"{agent_id}: feishu: reach {base} — {err}"]
    return []



def _probe_qq(agent_id: str, _cfg: QQConfig, timeout: float) -> list[str]:
    err = _tcp_check("qq.com", 443, timeout)
    if err:
        return [f"{agent_id}: qq: TCP qq.com:443 — {err}"]
    return []





def _probe_wechat(
    agent_id: str,
    cfg: WeChatConfig,
    timeout: float,
) -> list[str]:
    base = (cfg.base_url or "").strip().rstrip("/")
    if base:
        err = _http_get_ok(base + "/", timeout)
        if err:
            return [f"{agent_id}: wechat: GET {base!r} — {err}"]
        return []
    err = _http_get_ok("https://api.weixin.qq.com/", timeout)
    if err:
        return [f"{agent_id}: wechat: reach api.weixin.qq.com — {err}"]
    return []


_BUILTIN_PROBES: dict[str, ChannelProbe] = {
    "telegram": _probe_telegram,
    "discord": _probe_discord,
    "feishu": _probe_feishu,
    "qq": _probe_qq,
    "wechat": _probe_wechat,
}


def _channel_enabled(sub: Any) -> bool:
    return bool(getattr(sub, "enabled", False))


async def _managed_connectivity_notes(cfg, timeout, loader=None):
    """Probe builtin descriptors without starting message runtimes."""
    del loader
    from ..app.channels.inprocess import builtin_descriptor
    from ..app.channels.management import (
        ChannelManagementService,
        ManagementError,
    )
    from ..channel_protocol.management import MANAGEMENT_CAPABILITIES

    handled, notes = set(), []
    service = ChannelManagementService()
    controls = service.private_config_fields()
    try:
        for agent_id, ref in cfg.agents.profiles.items():
            raw = _read_workspace_agent_json(ref)
            channels, _ = _effective_channels_mcp(cfg, raw)
            for key, values in channels.model_dump().items():
                if not isinstance(values, dict) or not values.get("enabled"):
                    continue
                try:
                    descriptor = builtin_descriptor(key)
                except Exception:
                    continue
                if MANAGEMENT_CAPABILITIES["connection.verify"] not in descriptor.capabilities:
                    continue
                handled.add((agent_id, key))
                config = (
                    {"base_url": values.get("base_url", "")}
                    if key == "wechat"
                    else {k: v for k, v in values.items() if k not in controls}
                )
                try:
                    result = await service.execute(
                        agent_id, key, "connection.verify",
                        {"config": config, "level": "reachability"},
                        timeout=timeout,
                    )
                except ManagementError as error:
                    notes.append(f"{agent_id}: {key}: reachability — {error.reason_code}")
                    continue
                payload = result.result
                if result.outcome != "ok":
                    notes.append(f"{agent_id}: {key}: reachability — {result.reason_code}")
                elif payload["verdict"] != "passed":
                    notes.append(f"{agent_id}: {key}: reachability — {payload['reason_code']}")
    finally:
        try:
            await service.aclose()
        except ManagementError as error:
            notes.append(f"channel management cleanup — {error.reason_code}")
    return handled, notes


# pylint: disable-next=too-many-branches
def collect_deep_channel_connectivity_notes(
    cfg: Config,
    timeout: float,
    session,
) -> list[str]:
    """Run reachability probes for each enabled channel (per agent profile)."""
    del session
    import asyncio as _asyncio

    managed, notes = _asyncio.run(_managed_connectivity_notes(cfg, timeout))
    reg = get_channel_registry()

    for agent_id, ref in cfg.agents.profiles.items():
        raw = _read_workspace_agent_json(ref)
        ch, _ = _effective_channels_mcp(cfg, raw)

        for name in ChannelConfig.model_fields:
            sub = getattr(ch, name, None)
            if sub is None or not _channel_enabled(sub):
                continue
            if name == "console":
                continue
            if (agent_id, name) in managed:
                continue

            cls = reg.get(name)
            custom_lines: list[str] = []
            if cls is not None:
                try:
                    custom_lines = cls.doctor_connectivity_notes(
                        agent_id,
                        sub,
                        timeout=timeout,
                    )
                except (
                    Exception
                ) as exc:  # pylint: disable=broad-exception-caught
                    custom_lines = [
                        f"{agent_id}: {name}: "
                        f"doctor_connectivity_notes error: {exc}",
                    ]
            if custom_lines:
                notes.extend(custom_lines)
                continue

            probe = _BUILTIN_PROBES.get(name)
            if probe is None:
                continue
            try:
                notes.extend(probe(agent_id, sub, timeout))
            except Exception as exc:  # pylint: disable=broad-exception-caught
                notes.append(
                    f"{agent_id}: {name}: connectivity probe error: {exc}",
                )

        extra = getattr(ch, "__pydantic_extra__", None) or {}
        for key, val in extra.items():
            if (agent_id, key) in managed:
                continue
            en = False
            if isinstance(val, dict):
                en = bool(val.get("enabled"))
            elif hasattr(val, "enabled"):
                en = bool(getattr(val, "enabled"))
            if not en:
                continue
            cls = reg.get(key)
            if cls is None:
                notes.append(
                    f"{agent_id}: unknown channel {key!r} enabled — "
                    "not in registry; remove it or skip --deep",
                )
                continue
            try:
                notes.extend(
                    cls.doctor_connectivity_notes(
                        agent_id,
                        val,
                        timeout=timeout,
                    ),
                )
            except Exception as exc:  # pylint: disable=broad-exception-caught
                notes.append(
                    f"{agent_id}: {key}: doctor_connectivity_notes error: "
                    f"{exc}",
                )

    return notes
