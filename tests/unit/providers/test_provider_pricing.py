# -*- coding: utf-8 -*-
# White-box assertions and pytest fixture parameters are intentional.
# pylint: disable=protected-access
"""Provider pricing hooks and manual fallback provenance."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from qwenpaw.providers.model_info import ModelInfo
from qwenpaw.providers.openai_provider import (
    OpenAIProvider,
)
from qwenpaw.providers.provider_discovery import merge_discovered_model


async def test_pricing_fetch_can_query_endpoint(monkeypatch):
    provider = OpenAIProvider(id=f"plugin", name=f"Plugin")
    model = ModelInfo(
        id=f"new",
        name=f"New",
        billing=f"paid",
        billing_source=f"api",
        pricing={f"prompt": f"0.1"},
    )
    fetch = AsyncMock(return_value=[model])
    monkeypatch.setattr(type(provider), f"fetch_models", fetch)
    prices = await provider.fetch_model_pricing(timeout=3)
    fetch.assert_awaited_once_with(timeout=3)
    assert prices[model.id].pricing == model.pricing
    assert prices[model.id].billing_source == f"api"


