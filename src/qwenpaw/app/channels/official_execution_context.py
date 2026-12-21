# -*- coding: utf-8 -*-
"""SDK-free host projection for explicitly selected official channel data.

The pure projection does not authorize a plugin. Automatic callers must first
match their trusted description's owner against the delivered official catalog.
"""
from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path

from ...config.channel_config_compat import absolute_execution_paths

_PATH_FIELDS = {
    "wechat": ("bot_token_file",),
}
_QQ_ENVIRONMENT = ("QQ_API_BASE", "QQ_TOKEN_URL", "QQ_PORTAL_HOST")


def project_official_execution(
    channel_key: str,
    config: Mapping,
    *,
    working_dir: Path,
    legacy_state_dir: Path,
    environment: Mapping[str, str],
    workspace_dir: Path | None = None,
    legacy_references: Mapping | None = None,
) -> tuple[dict, dict[str, str]]:
    """Detach known old paths/credentials without reading ambient host state."""
    values = dict(config)
    legacy_state_dir = Path(legacy_state_dir).expanduser()
    if not legacy_state_dir.is_absolute():
        legacy_state_dir = working_dir / legacy_state_dir
    private_env = {}
    if channel_key == "qq":
        private_env = {
            name: environment[name]
            for name in _QQ_ENVIRONMENT
            if name in environment
        }
    elif channel_key == "wechat" and workspace_dir is not None:
        values["bot_token_file"] = (
            values.get("bot_token_file")
            or workspace_dir / "wechat" / "wechat_bot_token"
        )
    values = absolute_execution_paths(
        values,
        path_fields=("media_dir", *_PATH_FIELDS.get(channel_key, ())),
        working_dir=working_dir,
    )
    return values, validate_private_environment(private_env)


def prepare_official_execution(
    channel_key,
    config,
    *,
    official,
    working_dir,
    legacy_state_dir,
    environment,
    workspace_dir=None,
    legacy_references=None,
):
    """Read selected host context after the factory's official owner gate."""
    if official is None:
        return dict(config), {}
    return project_official_execution(
        channel_key,
        config,
        working_dir=working_dir,
        legacy_state_dir=legacy_state_dir,
        environment=environment,
        workspace_dir=workspace_dir,
        legacy_references=legacy_references,
    )


def capture_official_legacy(*, config_path, legacy_state_dir, working_dir):
    """Isolate legacy capture failures before config/default migration."""
    return {}


def validate_private_environment(value):
    """Detach bounded host launch data without authorizing import controls."""
    import re
    from collections.abc import Mapping

    def invalid():
        return ValueError("LAUNCH_ENVIRONMENT_INVALID")

    if not isinstance(value, Mapping) or len(value) > 32:
        raise invalid() from None
    result = {}
    canonical = set()
    total = 0
    for name, item in value.items():
        if (
            not isinstance(name, str)
            or not isinstance(item, str)
            or len(name) > 128
            or re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) is None
            or "\0" in item
        ):
            raise invalid() from None
        key = name.upper()
        if key in canonical or key.lstrip("_").startswith(
            ("PYTHON", "PYVENV", "LD_", "DYLD_", "LDR_", "QWENPAW_", "COPAW_", "CONDA_"),
        ):
            raise invalid() from None
        try:
            size = len(item.encode("utf-8"))
        except UnicodeError:
            raise invalid() from None
        total += len(name) + size + 2
        if size > 16 * 1024 or total > 64 * 1024:
            raise invalid() from None
        canonical.add(key)
        result[name] = item
    return result
