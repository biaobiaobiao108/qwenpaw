# -*- coding: utf-8 -*-
# White-box assertions and pytest fixture parameters are intentional.
# pylint: disable=protected-access
"""Protocol-specific discovery and output budget regression cases."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from qwenpaw.providers.openai_provider import OpenAIProvider
from qwenpaw.providers.model_info import ModelInfo


def test_openai_id_only_does_not_invent_capabilities():
    model = OpenAIProvider._normalize_models_payload(
        SimpleNamespace(
            data=[
                SimpleNamespace(id=f"new-model", owned_by=f"openai"),
            ],
        ),
    )[0]
    assert model.max_input_length_auto_detected is None
    assert model.max_output_length is None
    assert model.billing == f"unknown"


