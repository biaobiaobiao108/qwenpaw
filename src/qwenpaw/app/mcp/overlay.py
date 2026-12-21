# -*- coding: utf-8 -*-
"""Host-issued credential overlays for one MCP OAuth management transaction.

Ported from the deleted plugin SDK grant; identity fields are kept so
the bridge's existing checks keep their meaning (generation is 0 for
the builtin driver).
"""

import copy
import hashlib
import json
import time
from dataclasses import asdict, dataclass, field
from typing import Any
from uuid import uuid4

from ...drivers.contracts import DriverCard
from ...drivers.credentials.types import CredentialRecord
from ...sdk_errors import SDKAccessError, StaleContextError


def _revision(card: DriverCard) -> int:
    payload = json.dumps(asdict(card), sort_keys=True, default=str)
    return int.from_bytes(hashlib.sha256(payload.encode()).digest()[:8], "big")


def _instance_id(workspace) -> str:
    if not hasattr(workspace, "_mcp_oauth_instance_id"):
        workspace._mcp_oauth_instance_id = uuid4().hex
    return workspace._mcp_oauth_instance_id


def workspace_is_current(manager, workspace) -> bool:
    """Match live identity, including during workspace replacement."""
    if manager is None:
        return True
    live = getattr(manager, "agents", {}) or {}
    if live.get(workspace.agent_id) is workspace:
        return True
    for attr in ("_draining_instances", "_retired_instances"):
        pool = getattr(manager, attr, {}) or {}
        if any(instance is workspace for instance in pool.values()):
            return True
    return False


class _OverlayStore:
    def __init__(self, record, base):
        self.record = copy.deepcopy(record)
        self.revision = 0
        self.base = base

    async def get_versioned(self, ref):
        if ref == self.record.ref:
            return copy.deepcopy(self.record), self.revision
        if self.base is not None:
            return await self.base.get_versioned(ref)
        raise SDKAccessError("Credential is outside the management grant")

    async def compare_and_put(self, ref, *, expected_revision, public, secrets):
        if ref != self.record.ref or expected_revision != self.revision:
            raise SDKAccessError("Management credential revision is stale")
        self.record = CredentialRecord(
            ref,
            self.record.kind,
            copy.deepcopy(dict(public)),
            copy.deepcopy(dict(secrets)),
            {**self.record.meta, "updated_at": time.time()},
        )
        self.revision += 1


@dataclass
class CredentialOverlayGrant:
    """Private host capability; never reconstructed from request data."""

    plugin_id: str
    generation: int
    workspace_id: str
    workspace_instance_id: str
    user_id: str
    channel: str
    card: DriverCard = field(repr=False)
    alias: str = "oauth"
    record: CredentialRecord = field(repr=False, default=None)
    expires_at: float = 0.0
    base_store: Any = field(default=None, repr=False)
    store: _OverlayStore = field(init=False, repr=False)
    _closed: bool = field(default=False, init=False, repr=False)

    def __post_init__(self):
        self.card = copy.deepcopy(self.card)
        if self.record is not None:
            self.record = copy.deepcopy(self.record)
        self.store = _OverlayStore(self.record, self.base_store)

    def check(self, *, plugin_id, generation, workspace_id, workspace_instance_id, user_id, channel):
        if self._closed or self.expires_at <= time.monotonic():
            raise StaleContextError("Driver management grant expired")
        if (
            plugin_id, generation, workspace_id, workspace_instance_id, user_id, channel,
        ) != (
            self.plugin_id, self.generation, self.workspace_id,
            self.workspace_instance_id, self.user_id, self.channel,
        ):
            raise SDKAccessError("Driver management grant identity mismatch")

    def close(self):
        self._closed = True
        if self.record is not None:
            self.store.record = CredentialRecord(self.record.ref, self.record.kind)
            self.record = self.store.record
