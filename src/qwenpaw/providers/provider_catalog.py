# -*- coding: utf-8 -*-
"""Built-in provider catalog.

Built-in presets: OpenAI (Chat Completions and Responses), DeepSeek,
SiliconFlow, and MiniMax (Anthropic wire protocol). Vendors not listed
here are configured as custom providers with their own ``base_url`` and
API key.
"""

from typing import List

from .anthropic_provider import AnthropicProvider
from .model_catalog import models_for_catalog_key
from .openai_provider import OpenAIProvider
from .openai_response_provider import OpenAIResponseProvider
from .provider import ModelInfo, Provider
from .provider_discovery_policy import apply_discovery_policy
from .services.deepseek import DeepSeekProvider
from .services.minimax import MiniMaxProvider
from .services.siliconflow import SiliconFlowProvider


def _models(catalog_key: str) -> List[ModelInfo]:
    return models_for_catalog_key(catalog_key)


OPENAI_MODELS = _models("openai")
OPENAI_RESPONSE_MODELS = _models("openai-response")
DEEPSEEK_MODELS = _models("deepseek")
MINIMAX_MODELS = _models("minimax")
MINIMAX_CN_MODELS = _models("minimax-cn")

PROVIDER_OPENAI = OpenAIProvider(
    id="openai",
    name="OpenAI",
    base_url="https://api.openai.com/v1",
    api_key_prefix="sk-",
    models=_models("openai"),
    provider_group="openai",
    provider_group_name="OpenAI",
    provider_variant="chat_completions",
    support_model_discovery=True,
    freeze_url=True,
)

PROVIDER_OPENAI_RESPONSE = OpenAIResponseProvider(
    id="openai-response",
    name="OpenAI (Response API)",
    base_url="https://api.openai.com/v1",
    api_key_prefix="sk-",
    chat_model="OpenAIResponseModel",
    models=_models("openai-response"),
    provider_group="openai",
    provider_group_name="OpenAI",
    provider_variant="responses",
    support_model_discovery=True,
    freeze_url=True,
)

PROVIDER_DEEPSEEK = DeepSeekProvider(
    id="deepseek",
    name="DeepSeek",
    base_url="https://api.deepseek.com",
    api_key_prefix="sk-",
    models=_models("deepseek"),
    support_model_discovery=True,
    merge_with_catalog=True,
    freeze_url=True,
)

PROVIDER_MINIMAX = MiniMaxProvider(
    id="minimax",
    name="MiniMax (International)",
    base_url="https://api.minimax.io/anthropic",
    models=_models("minimax"),
    chat_model="AnthropicChatModel",
    freeze_url=True,
    support_connection_check=False,
    provider_group="minimax",
    provider_group_name="MiniMax",
    provider_variant="open_platform_intl",
)

PROVIDER_MINIMAX_CN = MiniMaxProvider(
    id="minimax-cn",
    name="MiniMax (China)",
    base_url="https://api.minimax.cn/anthropic",
    models=_models("minimax-cn"),
    chat_model="AnthropicChatModel",
    freeze_url=True,
    support_connection_check=False,
    provider_group="minimax",
    provider_group_name="MiniMax",
    provider_variant="open_platform_cn",
)

PROVIDER_SILICONFLOW_CN = SiliconFlowProvider(
    id="siliconflow-cn",
    name="SiliconFlow (China)",
    base_url="https://api.siliconflow.cn/v1",
    api_key_prefix="sk-",
    api_key_prefixes=["pk-", "sk-"],
    models=[],
    freeze_url=True,
    require_api_key=True,
    support_model_discovery=True,
    provider_group="siliconflow",
    provider_group_name="SiliconFlow",
    provider_variant="china",
)

PROVIDER_SILICONFLOW_INTL = SiliconFlowProvider(
    id="siliconflow-intl",
    name="SiliconFlow (International)",
    base_url="https://api.siliconflow.com/v1",
    api_key_prefix="sk-",
    api_key_prefixes=["pk-", "sk-"],
    models=[],
    freeze_url=True,
    require_api_key=True,
    support_model_discovery=True,
    provider_group="siliconflow",
    provider_group_name="SiliconFlow",
    provider_variant="international",
)

BUILTIN_PROVIDERS: tuple[Provider, ...] = (
    PROVIDER_OPENAI,
    PROVIDER_OPENAI_RESPONSE,
    PROVIDER_DEEPSEEK,
    PROVIDER_MINIMAX_CN,
    PROVIDER_MINIMAX,
    PROVIDER_SILICONFLOW_CN,
    PROVIDER_SILICONFLOW_INTL,
)


BUILTIN_PROVIDER_CATALOG_KEYS = {
    provider.id: provider.id
    for provider in BUILTIN_PROVIDERS
    if not provider.is_local
}


for _provider in BUILTIN_PROVIDERS:
    apply_discovery_policy(_provider)


__all__ = [
    "BUILTIN_PROVIDER_CATALOG_KEYS",
    "BUILTIN_PROVIDERS",
    "DEEPSEEK_MODELS",
    "MINIMAX_MODELS",
    "OPENAI_MODELS",
    "OPENAI_RESPONSE_MODELS",
    "MINIMAX_CN_MODELS",
    "PROVIDER_DEEPSEEK",
    "PROVIDER_MINIMAX",
    "PROVIDER_MINIMAX_CN",
    "PROVIDER_OPENAI",
    "PROVIDER_OPENAI_RESPONSE",
    "PROVIDER_SILICONFLOW_CN",
    "PROVIDER_SILICONFLOW_INTL",
]
