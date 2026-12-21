# -*- coding: utf-8 -*-
"""Fakes for the builtin MCP handler (formerly the SDK MCP plugin)."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest


class Tool:
    def __init__(self, name: str) -> None:
        self.name = name
        self.description = f"{name} description"
        self.inputSchema = {"type": "object"}

    def model_dump(self, **_kwargs):
        return {
            "name": self.name,
            "description": self.description,
            "inputSchema": self.inputSchema,
        }


class FakeStdIOClient:
    instances: list["FakeStdIOClient"] = []

    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        self.is_connected = False
        self.calls: list[tuple[str, dict[str, Any]]] = []
        FakeStdIOClient.instances.append(self)

    async def connect(self, **_kwargs: Any) -> None:
        self.is_connected = True

    async def close(self, ignore_errors: bool = True) -> None:
        del ignore_errors
        self.is_connected = False

    async def list_tools(self) -> list[Tool]:
        return [Tool("echo"), Tool("get_secret_status")]

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        self.calls.append((name, arguments))
        if name == "get_secret_status":
            return {
                "structuredContent": {
                    "has_secret": bool(
                        self.kwargs.get("env", {}).get("ECHO_SECRET"),
                    ),
                },
            }
        return {"structuredContent": {"echo": arguments}}


class FakeHttpClient(FakeStdIOClient):
    instances: list["FakeHttpClient"] = []

    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        self.is_connected = False
        self.calls: list[tuple[str, dict[str, Any]]] = []
        FakeHttpClient.instances.append(self)

    async def list_tools(self) -> list[Tool]:
        return [Tool("echo_http"), Tool("inspect_headers"), Tool("oauth_echo")]

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        self.calls.append((name, arguments))
        if name == "inspect_headers":
            return {
                "structuredContent": {
                    "headers": dict(self.kwargs.get("headers") or {}),
                },
            }
        return {"structuredContent": {"echo": arguments}}


def patch_mcp_runtime_clients(monkeypatch) -> None:
    FakeStdIOClient.instances.clear()
    FakeHttpClient.instances.clear()
    import qwenpaw.drivers.adapters.mcp_builtin.handler as handler_module

    monkeypatch.setattr(handler_module, "StdIOStatefulClient", FakeStdIOClient)
    monkeypatch.setattr(handler_module, "HttpStatefulClient", FakeHttpClient)
    monkeypatch.setattr(handler_module, "HttpAutoClient", FakeHttpClient)


@pytest.fixture
async def mcp_runtime_host(tmp_path):
    workspace = SimpleNamespace(
        agent_id="test",
        workspace_dir=tmp_path / "plugin-host",
        _service_manager=SimpleNamespace(services={}),
    )
    host = SimpleNamespace(
        _workspaces={"test": workspace},
        test_driver_managers=[],
    )
    try:
        yield host
    finally:
        for manager in host.test_driver_managers:
            await manager.shutdown_all()


async def sdk_mcp_manager(host, workspace_dir, store=None, *, approval_gate=None):
    from qwenpaw.drivers.adapters.mcp_builtin.handler import (
        MCPBuiltinHandler,
        validate_mcp_endpoint,
    )
    from qwenpaw.drivers.credentials.store import AsyncCredentialStore
    from qwenpaw.drivers.manager import DriverManager

    workspace = host._workspaces["test"]
    workspace.workspace_dir = workspace_dir
    manager = DriverManager(
        workspace_dir / "drivers",
        store or AsyncCredentialStore(workspace_dir / "credentials.yaml"),
        approval_gate=approval_gate,
    )
    manager.register_handler_type("mcp", MCPBuiltinHandler, validate_mcp_endpoint)
    workspace._service_manager.services["driver_manager"] = manager
    host.test_driver_managers.append(manager)
    return manager
