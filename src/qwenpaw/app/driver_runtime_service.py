# -*- coding: utf-8 -*-
"""Workspace Driver service: one DriverManager with in-process MCP."""

from __future__ import annotations

import logging

from ..drivers.adapters.mcp_builtin.handler import (
    MCPBuiltinHandler,
    validate_mcp_endpoint,
)
from ..drivers.contracts import coerce_card, validate_card
from ..drivers.credentials.store import AsyncCredentialStore
from ..drivers.errors import DriverNotFoundError
from ..drivers.manager import DriverManager
from ..drivers.storage import AsyncDriverCardStore
from .driver_config_watcher import DriverConfigWatcher

logger = logging.getLogger(__name__)


class LazyDriverService:  # keep name: workspace publishes this object
    """Owns the workspace DriverManager and its card watcher."""

    def __init__(self, workspace, **_ignored):
        self._workspace = workspace
        self.cards_dir = workspace.workspace_dir / "drivers"
        self.card_store = AsyncDriverCardStore(self.cards_dir)
        self.credential_store = AsyncCredentialStore(
            workspace.workspace_dir / "credentials.yaml",
        )
        approval_gate = None
        try:
            from .approvals.driver_gate import QwenPawDriverApprovalGate

            approval_gate = QwenPawDriverApprovalGate()
        except Exception as exc:  # optional wiring, policy still applies
            logger.debug("Driver approval gate unavailable: %s", exc)
        self._manager = DriverManager(
            self.cards_dir,
            self.credential_store,
            approval_gate=approval_gate,
            card_store=self.card_store,
        )
        self._manager.register_handler_type(
            "mcp", MCPBuiltinHandler, validate_mcp_endpoint,
        )
        self._watcher = None
        self._stopped = False

    @property
    def manager(self):
        return self._manager

    @property
    def watcher(self):
        return self._watcher

    def is_protocol_suspended(self, protocol):
        del protocol
        return False

    async def start(self):
        if self._stopped:
            raise RuntimeError("Driver workspace service has stopped")
        await self._manager.start()
        # Watch manual card edits; watcher drives refresh/delete on self.
        watcher = DriverConfigWatcher(
            self, self.cards_dir, protocols=frozenset({"mcp"}),
        )
        self._watcher = watcher
        await watcher.start()

    # -- proxy surface used by routers / config service / watcher ------
    async def register_driver(self, card):
        card = coerce_card(card)
        validate_card(card)
        await self._manager.register_driver(card)
        sync = getattr(self._workspace, "sync_mcp_features", None)
        if sync is not None and card.protocol == "mcp":
            await sync(True)

    async def _load(self, name):
        path = await self.card_store.stored_path(name)
        if path is None:
            raise DriverNotFoundError(name)
        return await self.card_store.load_path(path)

    async def reload_driver(self, name):
        return await self._manager.reload_driver(name)

    async def refresh_driver(self, name):
        await self._load(name)  # raise DriverNotFoundError if missing
        return await self._manager.refresh_driver(name)

    async def sync_driver_policy(self, card, *, persist=True):
        await self._manager.sync_driver_policy(card, persist=persist)

    async def delete_driver(self, name):
        await self._manager.delete_driver(name)

    async def replace_transient_drivers(self, scope_id, cards):
        await self._manager.replace_transient_drivers(scope_id, cards)

    async def remove_transient_drivers(self, scope_id):
        await self._manager.remove_transient_drivers(scope_id)

    async def close_driver(self, name, *, session_scope=""):
        await self._manager.close_driver(name, session_scope=session_scope)

    async def list_drivers(self, protocol=None):
        return await self._manager.list_drivers(protocol=protocol)

    async def list_capabilities(self, *, protocol=None, kind=None, request_context=None):
        return await self._manager.list_capabilities(
            protocol=protocol, kind=kind, request_context=request_context,
        )

    async def list_driver_capabilities(self, name, *, kind=None, request_context=None):
        return await self._manager.list_driver_capabilities(
            name, kind=kind, request_context=request_context,
        )

    async def invoke_capability(self, invocation):
        return await self._manager.invoke_capability(invocation)

    async def shutdown_all(self):
        self._stopped = True
        if self._watcher is not None:
            await self._watcher.stop()
            self._watcher = None
        await self._manager.shutdown_all()
