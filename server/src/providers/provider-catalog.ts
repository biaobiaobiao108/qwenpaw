import { modelsForCatalogKey } from "./catalog.ts";
import type { ModelInfo } from "./model-info.ts";

// Built-in provider presets. Mirrors
// src/qwenpaw/providers/provider_catalog.py; keep ids, base URLs and
// variants identical until the Python tree is deleted.
export type ProviderProtocol = "openai_chat" | "openai_responses" | "anthropic";

export interface ProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  apiKeyPrefix: string;
  protocol: ProviderProtocol;
  providerGroup: string;
  providerGroupName: string;
  providerVariant: string;
  supportModelDiscovery: boolean;
  freezeUrl: boolean;
  mergeWithCatalog?: boolean;
  supportConnectionCheck?: boolean;
  requireApiKey?: boolean;
  apiKeyPrefixes?: string[];
  chatModel?: string;
  models: ModelInfo[];
}

function preset(
  p: Omit<ProviderPreset, "models"> & {
    catalogKey: string;
    startWithEmptyModels?: boolean;
  },
): ProviderPreset {
  const { catalogKey, startWithEmptyModels, ...rest } = p;
  // SiliconFlow presets start empty in Python; discovery fills them later.
  return {
    ...rest,
    models: startWithEmptyModels ? [] : modelsForCatalogKey(catalogKey),
  };
}

export const BUILTIN_PROVIDERS: ProviderPreset[] = [
  preset({
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    apiKeyPrefix: "sk-",
    protocol: "openai_chat",
    providerGroup: "openai",
    providerGroupName: "OpenAI",
    providerVariant: "chat_completions",
    supportModelDiscovery: true,
    freezeUrl: true,
    catalogKey: "openai",
  }),
  preset({
    id: "openai-response",
    name: "OpenAI (Response API)",
    baseUrl: "https://api.openai.com/v1",
    apiKeyPrefix: "sk-",
    protocol: "openai_responses",
    providerGroup: "openai",
    providerGroupName: "OpenAI",
    providerVariant: "responses",
    supportModelDiscovery: true,
    freezeUrl: true,
    chatModel: "OpenAIResponseModel",
    catalogKey: "openai-response",
  }),
  preset({
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    apiKeyPrefix: "sk-",
    protocol: "openai_chat",
    providerGroup: "deepseek",
    providerGroupName: "DeepSeek",
    providerVariant: "deepseek",
    supportModelDiscovery: true,
    mergeWithCatalog: true,
    freezeUrl: true,
    catalogKey: "deepseek",
  }),
  preset({
    id: "minimax-cn",
    name: "MiniMax (China)",
    baseUrl: "https://api.minimax.cn/anthropic",
    apiKeyPrefix: "sk-",
    protocol: "anthropic",
    providerGroup: "minimax",
    providerGroupName: "MiniMax",
    providerVariant: "open_platform_cn",
    supportModelDiscovery: false,
    supportConnectionCheck: false,
    freezeUrl: true,
    chatModel: "AnthropicChatModel",
    catalogKey: "minimax-cn",
  }),
  preset({
    id: "minimax",
    name: "MiniMax (International)",
    baseUrl: "https://api.minimax.io/anthropic",
    apiKeyPrefix: "sk-",
    protocol: "anthropic",
    providerGroup: "minimax",
    providerGroupName: "MiniMax",
    providerVariant: "open_platform_intl",
    supportModelDiscovery: false,
    supportConnectionCheck: false,
    freezeUrl: true,
    chatModel: "AnthropicChatModel",
    catalogKey: "minimax",
  }),
  preset({
    id: "siliconflow-cn",
    requireApiKey: true,
    apiKeyPrefixes: ["pk-", "sk-"],
    name: "SiliconFlow (China)",
    baseUrl: "https://api.siliconflow.cn/v1",
    apiKeyPrefix: "sk-",
    protocol: "openai_chat",
    providerGroup: "siliconflow",
    providerGroupName: "SiliconFlow",
    providerVariant: "china",
    supportModelDiscovery: true,
    freezeUrl: true,
    catalogKey: "siliconflow-cn",
    startWithEmptyModels: true,
  }),
  preset({
    id: "siliconflow-intl",
    requireApiKey: true,
    apiKeyPrefixes: ["pk-", "sk-"],
    name: "SiliconFlow (International)",
    baseUrl: "https://api.siliconflow.com/v1",
    apiKeyPrefix: "sk-",
    protocol: "openai_chat",
    providerGroup: "siliconflow",
    providerGroupName: "SiliconFlow",
    providerVariant: "international",
    supportModelDiscovery: true,
    freezeUrl: true,
    catalogKey: "siliconflow-intl",
    startWithEmptyModels: true,
  }),
];

export const BUILTIN_PROVIDER_IDS: string[] = BUILTIN_PROVIDERS.map(
  (p) => p.id,
);
