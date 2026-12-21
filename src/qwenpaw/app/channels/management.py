# -*- coding: utf-8 -*-
"""One-shot management operations on builtin channel drivers."""

from __future__ import annotations

import asyncio
import math
from collections.abc import Mapping
from typing import Any
from uuid import uuid4

from ...channel_protocol.management import (
    MANAGEMENT_CAPABILITIES,
    ManagementReason,
    ManagementRequest,
    ManagementResult,
    management_credential_keys,
    management_options,
)
from .channel_config import validate_channel_config
from .inprocess import (
    builtin_code_root,
    builtin_descriptor,
    load_driver_class,
)


class ManagementError(RuntimeError):
    """Safe host outcome; never carry configuration or SDK exception text."""

    def __init__(
        self,
        reason_code: str,
        *,
        side_effect_possible: bool = False,
        needs_restart: bool = False,
        receipt: Any = None,
        lease: Any = None,
    ):
        self.reason_code = str(ManagementReason(reason_code))
        self.side_effect_possible = side_effect_possible
        self.needs_restart = needs_restart
        self.receipt = receipt
        self.lease = lease
        super().__init__(self.reason_code)


class ManagementCancelled(asyncio.CancelledError):
    reason_code = "MANAGEMENT_CANCELLED"

    def __init__(self, *, side_effect_possible: bool = False):
        self.side_effect_possible = side_effect_possible
        super().__init__(self.reason_code)


class ChannelManagementService:
    """Execute one driver ``manage`` operation in-process."""

    def __init__(self, loader: Any = None) -> None:
        self._closed = False
        self._source_revision: dict[str, str] = {}

    @staticmethod
    def private_config_fields():
        """Execution authority is never a management config parameter."""
        return frozenset(
            {
                "workspace_dir",
                "media_dir",
                "token_file",
                "token_file_path",
                "bot_token_file",
                "context_file",
                "context_tokens_file",
                "entrypoint",
                "management_entrypoint",
                "credential_keys",
            }
        )

    def source_revision(self, channel_key: str) -> str:
        if channel_key not in self._source_revision:
            from ...channel_protocol.artifacts import code_root_digest

            self._source_revision[channel_key] = code_root_digest(
                builtin_code_root(channel_key)
            )
        return self._source_revision[channel_key]

    async def execute(
        self,
        workspace_id: str,
        channel_key: str,
        operation: str,
        parameters: Mapping[str, Any],
        *,
        timeout: float,
    ) -> ManagementResult:
        if self._closed:
            raise ManagementError("MANAGEMENT_CLOSED")
        if (
            any(
                not isinstance(v, str) or not v
                for v in (workspace_id, channel_key)
            )
            or not isinstance(operation, str)
            or operation not in MANAGEMENT_CAPABILITIES
            or type(timeout) not in (int, float)
            or not math.isfinite(timeout)
            or not 0.001 <= timeout <= 65
        ):
            raise ManagementError("MANAGEMENT_INVALID_REQUEST")
        try:
            descriptor = builtin_descriptor(channel_key)
        except Exception:
            raise ManagementError("PLUGIN_NOT_INSTALLED") from None
        if MANAGEMENT_CAPABILITIES[operation] not in descriptor.capabilities:
            raise ManagementError("MANAGEMENT_UNSUPPORTED")
        values = self._parameters(descriptor, parameters)
        request = ManagementRequest.from_mapping(
            {
                "request_id": str(uuid4()),
                "plugin_id": channel_key,
                "workspace_id": workspace_id,
                "channel_key": channel_key,
                "instance_id": f"management:{uuid4().hex}",
                "generation": 1,
                "source_revision": self.source_revision(channel_key),
                "operation": operation,
                "timeout_ms": max(1, int(timeout * 1000)),
                "parameters": values,
            }
        )
        driver_class = load_driver_class(
            builtin_code_root(channel_key), descriptor.entrypoint
        )
        manage = getattr(driver_class, "manage", None)
        if not callable(manage):
            raise ManagementError("MANAGEMENT_UNSUPPORTED")
        try:
            async with asyncio.timeout(timeout):
                value = await manage(request)
        except TimeoutError:
            raise ManagementError(
                "MANAGEMENT_TIMEOUT", side_effect_possible=True
            ) from None
        except ManagementError:
            raise
        except Exception:
            raise ManagementError("CHANNEL_UNAVAILABLE") from None
        try:
            result = ManagementResult.from_mapping(
                value.to_mapping() if hasattr(value, "to_mapping") else value
            )
            result.validate_for(
                request,
                credential_keys=management_credential_keys(
                    channel_key, descriptor.config_schema
                ),
            )
        except Exception:
            raise ManagementError("MANAGEMENT_INVALID_RESULT") from None
        return result

    @staticmethod
    def _parameters(descriptor, parameters):
        if not isinstance(parameters, Mapping) or not isinstance(
            parameters.get("config"), Mapping
        ):
            raise ManagementError("MANAGEMENT_INVALID_REQUEST")
        private = ChannelManagementService.private_config_fields()
        if private.intersection(parameters["config"]):
            raise ManagementError("MANAGEMENT_INVALID_REQUEST")
        try:
            config = validate_channel_config(
                descriptor.config_schema, parameters["config"]
            )
            options = (
                {
                    "options": management_options(
                        parameters["options"],
                        fields=descriptor.config_schema.get("properties", {}),
                        forbidden=private,
                    )
                }
                if "options" in parameters
                else {}
            )
        except (ValueError, TypeError):
            raise ManagementError("MANAGEMENT_INVALID_REQUEST") from None
        return {
            **parameters,
            **options,
            "config": {
                k: v for k, v in config.items() if k not in private
            },
        }

    async def aclose(self) -> None:
        self._closed = True
