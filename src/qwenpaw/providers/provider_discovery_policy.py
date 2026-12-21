# -*- coding: utf-8 -*-
"""Declarative discovery and synchronization policy for built-in providers."""

from __future__ import annotations

from dataclasses import dataclass
from typing import get_args, Literal

from .provider import Provider

DiscoveryStrategy = Literal[
    "openai_models",
    "anthropic_models",
    "gemini_models",
    "provider_specific",
    "catalog_only",
    "unsupported",
]
ModelSyncMode = Literal["startup", "manual", "disabled"]
CustomChatModelName = Literal[
    "OpenAIChatModel",
    "OpenAIResponseModel",
    "AnthropicChatModel",
]


@dataclass(frozen=True, slots=True)
class ProviderDiscoveryPolicy:
    """One provider's model catalog acquisition policy."""

    strategy: DiscoveryStrategy
    sync_mode: ModelSyncMode = f"startup"
    requires_auth: bool = True
    reason: str = ""


_OPENAI_DYNAMIC = ProviderDiscoveryPolicy("openai_models")
_OPENAI_FREE = ProviderDiscoveryPolicy(
    "openai_models",
    sync_mode="startup",
    requires_auth=False,
)
_CATALOG_PLAN = ProviderDiscoveryPolicy(
    "catalog_only",
    sync_mode=f"manual",
    reason="The service does not expose a stable model-list API.",
)

BUILTIN_DISCOVERY_POLICIES: dict[str, ProviderDiscoveryPolicy] = {
    "openai": _OPENAI_DYNAMIC,
    "openai-response": _OPENAI_DYNAMIC,
    "deepseek": _OPENAI_DYNAMIC,
    "minimax-cn": _CATALOG_PLAN,
    "minimax": _CATALOG_PLAN,
    "siliconflow-cn": ProviderDiscoveryPolicy("openai_models"),
    "siliconflow-intl": ProviderDiscoveryPolicy("openai_models"),
}

CUSTOM_DISCOVERY_POLICIES: dict[str, ProviderDiscoveryPolicy] = {
    "OpenAIChatModel": ProviderDiscoveryPolicy("openai_models"),
    "OpenAIResponseModel": ProviderDiscoveryPolicy("openai_models"),
    "AnthropicChatModel": ProviderDiscoveryPolicy("anthropic_models"),
}
CUSTOM_CHAT_MODEL_NAMES = frozenset(get_args(CustomChatModelName))


def apply_discovery_policy(provider: Provider) -> None:
    """Apply the declared built-in policy to one provider instance."""
    policy = BUILTIN_DISCOVERY_POLICIES[provider.id]
    provider.discovery_strategy = policy.strategy
    provider.discovery_support_reason = policy.reason
    provider.discovery_requires_auth = policy.requires_auth
    provider.model_sync_mode = policy.sync_mode
    provider.support_model_discovery = policy.strategy not in {
        "catalog_only",
        "unsupported",
    }


def apply_custom_discovery_policy(provider: Provider) -> None:
    """Normalize discovery metadata for a custom provider protocol."""
    if not provider.is_custom:
        return
    policy = CUSTOM_DISCOVERY_POLICIES.get(provider.chat_model)
    if policy is None:
        policy = ProviderDiscoveryPolicy(
            "unsupported",
            sync_mode=f"disabled",
            reason=(
                "This chat protocol does not expose a supported model "
                "listing strategy."
            ),
        )
    provider.discovery_strategy = policy.strategy
    provider.discovery_support_reason = policy.reason
    provider.discovery_requires_auth = policy.requires_auth
    provider.model_sync_mode = policy.sync_mode
    provider.support_model_discovery = policy.strategy not in {
        "catalog_only",
        "unsupported",
    }
