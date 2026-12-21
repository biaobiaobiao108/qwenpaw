# -*- coding: utf-8 -*-
"""MCP host admission and connection-free configuration routing (builtin)."""

import asyncio
from pathlib import Path
from types import SimpleNamespace

from fastapi import HTTPException

from ...config.utils import get_config_path, load_config


def unavailable():
    return HTTPException(
        503,
        detail={
            "code": "mcp_unavailable",
            "message": "MCP runtime is unavailable",
        },
    )


def require_runtime(request):
    del request
    return None


async def configuration_workspace(request):
    """Resolve saved identity without the manager's lazy-start operation."""
    from ...utils.io_utils import run_sync_io

    config = await asyncio.to_thread(load_config)
    agent_id = (
        getattr(request.state, "agent_id", None)
        or request.headers.get("X-Agent-Id")
        or config.agents.active_agent
        or "default"
    )
    profile = config.agents.profiles.get(agent_id)
    if profile is None:
        raise HTTPException(404, f"Agent '{agent_id}' not found")
    if not profile.enabled:
        raise HTTPException(403, f"Agent '{agent_id}' is disabled")
    manager = getattr(request.app.state, "multi_agent_manager", None)
    active = getattr(manager, "agents", {}).get(agent_id) if manager else None
    if active is not None:
        return active
    return await run_sync_io(
        _saved_configuration_workspace,
        agent_id,
        profile.workspace_dir,
        getattr(active, "chat_manager", None),
    )


def _saved_configuration_workspace(agent_id, workspace_dir, chat_manager):
    from ...drivers.credentials.store import AsyncCredentialStore
    from ...drivers.storage import AsyncDriverCardStore

    directory = Path(workspace_dir).expanduser()
    if not directory.is_absolute():
        directory = get_config_path().parent / directory
    return SimpleNamespace(
        agent_id=agent_id,
        workspace_dir=directory,
        chat_manager=chat_manager,
        _driver_card_store=AsyncDriverCardStore(directory / "drivers"),
        _driver_credential_store=AsyncCredentialStore(
            directory / "credentials.yaml",
        ),
    )
