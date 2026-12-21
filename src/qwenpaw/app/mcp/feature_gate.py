# -*- coding: utf-8 -*-
"""Mail/ACP admission for the in-process MCP driver.

MCP is a builtin DriverHandler now, so there is no plugin install state
to wait for: admission is always ready once the workspace exists.
"""

import logging

logger = logging.getLogger(__name__)


class MCPUnavailableError(RuntimeError):
    """Kept for callers that still catch it; not raised by builtin MCP."""

    code = "mcp_plugin_unavailable"

    def __init__(self, reason: str = "runtime_not_ready"):
        super().__init__(f"MCP runtime unavailable: {reason}")


def is_mcp_ready(loader=None, workspace_id=None, *, workspace=None) -> bool:
    del loader, workspace_id, workspace
    return True


def mcp_unavailable_reason(loader=None, workspace_id=None, *, workspace=None):
    del loader, workspace_id, workspace
    return None


def require_mcp_ready(workspace_id=None, *, loader=None) -> None:
    del workspace_id, loader


async def prepare_mcp_for_use(loader=None, workspace_id=None) -> bool:
    del loader, workspace_id
    return True


async def prepare_mcp_for_request(request, workspace_id) -> bool:
    del request, workspace_id
    return True


async def reconcile_mcp_features(loader, plugin_id: str, *, record=None) -> None:
    del loader, plugin_id, record
