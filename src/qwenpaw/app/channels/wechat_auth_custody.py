# -*- coding: utf-8 -*-
"""Reserve known WeChat credentials for live channels and QR sessions."""

from __future__ import annotations

from collections.abc import Mapping
from hashlib import sha256
from typing import Any
from urllib.parse import urlsplit

from .management import ManagementError

_CLAIMS: dict[str, object] = {}


def _credential_scope(config: Mapping[str, Any]) -> str | None:
    credential = config.get("bot_token")
    if not credential:
        return None
    try:
        url = urlsplit(
            (config.get("base_url") or "https://ilinkai.weixin.qq.com").strip()
        )
        scheme, host = url.scheme.lower(), url.hostname
        if scheme not in {"http", "https"} or not host:
            raise ValueError
        if any(char.isspace() or ord(char) < 32 for char in host):
            raise ValueError
        port = url.port
        if port is None:
            port = 443 if scheme == "https" else 80
        host = host.lower()
        if ":" in host:
            host = f"[{host}]"
        domain = f"{scheme}://{host}:{port}"
    except (AttributeError, TypeError, ValueError):
        raise ManagementError("MANAGEMENT_INVALID_REQUEST") from None
    return sha256(f"credential\0{domain}\0{credential}".encode()).hexdigest()


def reserve_wechat_auth(
    *,
    owner: object,
    config: Mapping[str, Any],
) -> tuple[str, ...]:
    """Check and claim a credential in one event-loop turn."""
    scope = _credential_scope(config)
    if scope is None:
        return ()
    current = _CLAIMS.get(scope)
    if current is not None:
        if current is owner:
            return (scope,)
        raise ManagementError("ACCOUNT_IN_USE")
    _CLAIMS[scope] = owner
    return (scope,)


def release_wechat_auth(claims: tuple[str, ...]) -> None:
    """Release claims (only the recorded owner entry is cleared)."""
    for scope in claims:
        _CLAIMS.pop(scope, None)
