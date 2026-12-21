# -*- coding: utf-8 -*-
"""In-process MCP DriverHandler (replaces the former MCP plugin)."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from collections.abc import Mapping
from types import SimpleNamespace
from typing import Any

import httpx

from ....utils.io_utils import run_sync_io
from ....utils.json_schema import prepared_schema_validator
from ...capabilities import (
    CapabilityExposure,
    DriverCapability,
    DriverInvocationResult,
    format_capability_id,
    mcp_tool_is_enabled,
    mcp_tool_whitelist,
    parse_capability_id,
)
from ...contracts import DriverCard, PolicyTarget
from ...credentials.bindings import implicit_auth_headers, resolve_binding
from ...errors import (
    ApprovalRequiredError,
    DriverPermissionDeniedError,
    driver_error_diagnostic,
)
from ...handler import DriverHandler
from .credentials import CredentialResolver
from .diagnostics import MCPLogger
from .mcp_stateful_client import HttpStatefulClient, StdIOStatefulClient
from .mcp_streamable_http import HttpAutoClient
from .results import call_result, plain

logger = logging.getLogger(__name__)

_CAPABILITY_CACHE_TTL_SECONDS = 10.0


def validate_mcp_endpoint(card: DriverCard) -> None:
    endpoint = card.endpoint
    transport = str(endpoint.get("transport") or "stdio")
    if transport == "stdio":
        command = endpoint.get("command")
        if not isinstance(command, str) or not command.strip():
            raise ValueError("MCP stdio endpoint.command must be non-empty")
        args = endpoint.get("args")
        if args is not None and (
            not isinstance(args, (list, tuple))
            or not all(isinstance(item, str) for item in args)
        ):
            raise ValueError("MCP endpoint.args must be a list of strings")
        cwd = endpoint.get("cwd")
        if cwd is not None and not isinstance(cwd, str):
            raise ValueError("MCP endpoint.cwd must be a string")
        return
    if transport not in {"sse", "streamable_http"}:
        raise ValueError(f"Unsupported MCP transport: {transport}")
    url = endpoint.get("url")
    if not isinstance(url, str) or not url.strip():
        raise ValueError("MCP HTTP endpoint.url must be non-empty")


class _CredentialAuth(httpx.Auth):
    """Refresh declared credentials per request (ported from the plugin)."""

    def __init__(self, resolver, binding, headers, log):
        self._resolver = resolver
        self._binding = binding or {}
        self._logger = log
        self._header_names = set(headers)
        self._snapshot = dict(headers)
        self._confirmed = False
        self._termination = None

    def prepare_termination(self, url, session_id):
        if session_id:
            self._termination = (
                httpx.URL(url),
                session_id,
                dict(self._snapshot),
            )

    def finish_termination(self):
        self._termination = None
        self._snapshot.clear()
        self._confirmed = False

    async def async_auth_flow(self, request):
        target = self._termination
        terminating = (
            target is not None
            and request.method == "DELETE"
            and request.url == target[0]
            and request.headers.get("mcp-session-id") == target[1]
        )
        if terminating:
            reserved = {"mcp-session-id", "mcp-protocol-version"}
            headers = {
                key: value
                for key, value in target[2].items()
                if key.lower() not in reserved
            }
            names = {
                key for key in self._header_names if key.lower() not in reserved
            }
        else:
            credentials = await self._resolver.resolve()
            headers = resolve_binding(self._binding, credentials)
            headers.update(implicit_auth_headers(credentials, headers))
            names = self._header_names
            if not self._confirmed:
                self._snapshot = dict(headers)
        for key in names:
            request.headers.pop(key, None)
        request.headers.update(headers)
        self._header_names.update(headers)
        response = yield request
        if not terminating and 200 <= response.status_code < 300:
            self._snapshot = dict(headers)
            self._confirmed = True


def _project_tools(tools, card: DriverCard) -> list[DriverCapability]:
    driver_name = card.name
    display = str(card.config.get("display_name") or "")
    namespace = re.sub(r"[^A-Za-z0-9_-]+", "_", display.strip())
    if not namespace.strip("_"):
        namespace = re.sub(r"[^A-Za-z0-9_-]+", "_", driver_name.strip()) or "tool"
    if not namespace[0].isalpha():
        namespace = "tool_" + namespace
    whitelist = mcp_tool_whitelist(card.config.get("tools"))
    prefix = f"mcp__{driver_name}__"
    result = []
    for tool in tools:
        raw = plain(tool)
        if not isinstance(raw, Mapping) or "name" not in raw:
            continue
        name = str(raw["name"])
        if name.startswith(prefix):
            name = name[len(prefix):]
        description = str(raw.get("description") or "")
        if display and namespace != driver_name:
            description = (
                f"{description}\n\n"
                f"MCP server display name: {display}. "
                f"Stable MCP client key: {driver_name}."
            ).strip()
        tool_token = (
            name
            if re.fullmatch(r"[A-Za-z0-9_-]+", name)
            else (re.sub(r"[^A-Za-z0-9_-]+", "_", name).strip("_") or "tool")
        )
        schema = raw.get("inputSchema", raw.get("input_schema")) or {}
        schema = dict(schema) if isinstance(schema, Mapping) else {}
        schema.setdefault("type", "object")
        schema.setdefault("properties", {})
        schema.setdefault("required", [])
        result.append(
            DriverCapability(
                capability_id=format_capability_id(
                    card.protocol, driver_name, "tool", "invoke", name,
                ),
                driver_name=driver_name,
                protocol=card.protocol,
                kind="tool",
                action="invoke",
                name=name,
                description=description,
                input_schema=schema,
                output_schema=raw.get("outputSchema") or {},
                exposure=CapabilityExposure(
                    True, f"{namespace}__{tool_token}", namespace,
                ),
                metadata={
                    "mcp": raw,
                    "driver_key": driver_name,
                    "display_name": display or driver_name,
                },
                enabled=mcp_tool_is_enabled(whitelist, name),
            )
        )
    return result


class MCPBuiltinHandler(DriverHandler):
    """One DriverCard owns one MCP transport, opened in-process."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.manager = None
        self.revision = None
        self.session_scope = "" 
        self._resolver = CredentialResolver(self._credential_providers)
        self._client = None
        self._cache: tuple[float, list[DriverCapability]] | None = None
        self._cache_lock = asyncio.Lock()
        self._stopping = False

    def bind_source(self, manager, revision, session_scope=""):
        self.manager = manager
        self.revision = revision
        self.session_scope = session_scope

    def sync_runtime_metadata(self, card):
        super().sync_runtime_metadata(card)
        self._cache = None

    # -- lifecycle ------------------------------------------------------
    async def _setup(self) -> None:
        endpoint = self._card.endpoint
        transport = str(endpoint.get("transport") or "stdio")
        validate_mcp_endpoint(self._card)
        log = MCPLogger(
            SimpleNamespace(
                logger=logger,
                workspace_id="",
                source_id=self.name,
            )
        )
        credentials = await self._resolver.resolve()
        connect_kwargs: dict[str, Any] = {}
        if transport == "stdio":
            try:
                from ....envs import load_envs

                base_env = await run_sync_io(load_envs)
            except Exception:
                base_env = {}
            self._client = StdIOStatefulClient(
                name=self.name,
                command=str(endpoint.get("command") or ""),
                args=list(endpoint.get("args") or ()),
                env={
                    **os.environ,
                    **dict(base_env or {}),
                    **resolve_binding(endpoint.get("env") or {}, credentials),
                },
                cwd=endpoint.get("cwd") or None,
                logger=log,
            )
        else:
            headers = resolve_binding(
                endpoint.get("headers") or {}, credentials,
            )
            headers.update(implicit_auth_headers(credentials, headers))
            if endpoint.get("http_timeout") is not None:
                connect_kwargs["timeout"] = float(endpoint["http_timeout"])
            client_kwargs: dict[str, Any] = {}
            if transport == "streamable_http":
                client_kwargs["auth"] = _CredentialAuth(
                    self._resolver,
                    endpoint.get("headers") or {},
                    headers,
                    log,
                )
            client_type = (
                HttpAutoClient if transport == "streamable_http"
                else HttpStatefulClient
            )
            self._client = client_type(
                name=self.name,
                transport=transport,
                url=str(endpoint.get("url") or ""),
                headers=headers or None,
                logger=log,
                **client_kwargs,
                **({
                    "timeout": connect_kwargs["timeout"]
                } if "timeout" in connect_kwargs else {}),
            )
        await self._client.connect(
            **connect_kwargs,
        )

    async def _teardown(self) -> None:
        self._stopping = True
        self._cache = None
        client, self._client = self._client, None
        if client is None:
            return
        close_owned = getattr(client, "close_owned", None)
        try:
            if close_owned is not None:
                await close_owned()
            else:
                await client.close(ignore_errors=False)
        except Exception as exc:
            logger.warning(
                "Failed to close MCP driver %r: %s",
                self.name,
                driver_error_diagnostic(exc),
            )

    # -- capabilities ---------------------------------------------------
    async def _discover(self) -> list[DriverCapability]:
        if self._cache and time.monotonic() - self._cache[0] <= _CAPABILITY_CACHE_TTL_SECONDS:
            return self._cache[1]
        async with self._cache_lock:
            if self._cache and time.monotonic() - self._cache[0] <= _CAPABILITY_CACHE_TTL_SECONDS:
                return self._cache[1]
            if self._client is None or self._stopping:
                raise RuntimeError("MCP connection is closed or closing")
            tools = await self._client.list_tools()
            capabilities = await run_sync_io(_project_tools, tools, self._card)
            self._cache = (time.monotonic(), capabilities)
            return capabilities

    async def list_capabilities(self, request_context=None):
        del request_context
        return await self._discover()

    async def invoke_capability(self, invocation):
        try:
            protocol, source, kind, action, name = parse_capability_id(
                invocation.capability_id,
            )
        except ValueError as exc:
            return DriverInvocationResult(
                ok=False, error_type="invalid_capability_id", message=str(exc),
            )
        if (protocol, source, kind, action) != (
            self._card.protocol, self.name, "tool", "invoke",
        ):
            return DriverInvocationResult(
                ok=False,
                error_type="unsupported_capability",
                message=f"Unsupported Driver capability: {invocation.capability_id}",
            )
        stage = "authorization"
        try:
            if not self._card.enabled or not mcp_tool_is_enabled(
                mcp_tool_whitelist(self._card.config.get("tools")), name,
            ):
                return DriverInvocationResult(
                    ok=False,
                    error_type="tool_disabled",
                    message=f"Driver tool '{name}' is disabled for driver '{self.name}'",
                    metadata={"driver_name": self.name, "tool_name": name},
                )
            values = invocation.request_context or {}
            subjects = []
            if values.get("subject"):
                subjects.append(values["subject"])
            for key, prefix in (
                ("user_id", "user"), ("session_id", "session"), ("channel", "channel"),
            ):
                value = values.get(key)
                if value:
                    subjects.append(
                        value if value.startswith(prefix + ":") else f"{prefix}:{value}"
                    )
            subjects = subjects or ["user:unknown"]
            stage = "authorization"
            await self._authorize_invocation(
                subjects[0],
                request_context=values,
                subjects=subjects,
                target=PolicyTarget(kind="tool", name=name),
                extras={"tool_name": name, "arguments": dict(invocation.payload or {})},
            )
            stage = "tool discovery"
            capabilities = await self._discover()
            capability = next((c for c in capabilities if c.name == name), None)
            if capability is None or not capability.enabled:
                return DriverInvocationResult(
                    ok=False,
                    error_type="tool_disabled",
                    message=f"Driver capability '{name}' is missing or disabled",
                    metadata={"driver_name": self.name, "tool_name": name},
                )
            stage = "argument validation"
            await run_sync_io(
                lambda schema, args: prepared_schema_validator(schema).validate(args),
                capability.input_schema,
                dict(invocation.payload or {}),
            )
            stage = "execution"
            if self._client is None:
                raise RuntimeError("MCP connection is closed or closing")
            result = await self._client.call_tool(name, plain(dict(invocation.payload or {})))
            return DriverInvocationResult(ok=True, value=call_result(result))
        except DriverPermissionDeniedError as exc:
            return DriverInvocationResult(
                ok=False,
                error_type="driver_policy_denied",
                message=exc.to_user_message(),
                metadata=exc.to_result(),
            )
        except ApprovalRequiredError as exc:
            return DriverInvocationResult(
                ok=False,
                error_type="driver_policy_approval_required",
                message=str(exc),
            )
        except Exception as exc:
            logger.warning(
                "MCP driver %r tool %r failed during %s: %s",
                self.name, name, stage, driver_error_diagnostic(exc),
            )
            return DriverInvocationResult(
                ok=False,
                error_type="execution_error",
                message=str(exc),
                metadata={"driver_name": self.name, "tool_name": name},
            )
