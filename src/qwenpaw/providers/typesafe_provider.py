# -*- coding: utf-8 -*-
"""Decision model resolution (disabled).

Only OpenAI Chat Completions providers are supported in this deployment,
which have no classifier/decision protocol. Resolution always reports
``not_configured`` so callers fall back: tool approval asks the user,
context compaction uses the normal pipeline, and the rubric gate is off.
"""

from __future__ import annotations

from typing import Any


class TypeSafeEvaluationError(RuntimeError):
    """Configuration, transport, or response-shape failure."""

    def __init__(
        self,
        message: str,
        status_code: int | None = None,
        *,
        category: str = "request_failed",
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.category = category

    @staticmethod
    def category_for_status(status_code: int | None) -> str:
        """Map an upstream status to a safe user-facing error category."""
        if status_code == 401:
            return "authentication_failed"
        if status_code == 403:
            return "access_denied"
        if status_code == 404:
            return "upstream_not_found"
        if status_code == 429:
            return "rate_limited"
        if status_code is not None and status_code >= 500:
            return "upstream_unavailable"
        return "request_failed"


def validate_decision_provider(provider_id: str, provider: Any = None):
    """Check whether the host can use this provider for decision models."""
    raise TypeSafeEvaluationError(
        "Decision model provider is unavailable",
        category="provider_unavailable",
    )


def resolve_decision_model(slot=None, *, default_model: str | None = None):
    """Resolve an agent/global native or local decision model."""
    raise TypeSafeEvaluationError(
        "Configure a decision model",
        category="not_configured",
    )


class SystemOneDecisionProviderMixin:
    """No provider in this deployment speaks the decision protocol."""

    decision_model_protocol = None

    def as_decision_model(self, *args: Any, **kwargs: Any):
        raise TypeSafeEvaluationError(
            "Decision model is not configured",
            category="not_configured",
        )

    async def as_decision_model_async(self, *args: Any, **kwargs: Any):
        raise TypeSafeEvaluationError(
            "Decision model is not configured",
            category="not_configured",
        )

    async def evaluate(self, **kwargs: Any):
        raise TypeSafeEvaluationError(
            "Decision model is not configured",
            category="not_configured",
        )
