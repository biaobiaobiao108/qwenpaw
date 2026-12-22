// Port of runtime/commands/control/model_handler.py. The provider
// manager and agent-config persistence are injected seams (the TS
// ProviderManager runtime lands with the builder slice).
import {
  globalDefaultModelSlot,
  requestModelOverride,
  resolveDisabledProviderFallback,
  type ProviderManagerSlotLike,
} from "../../../providers/model-selection.ts";
import type { ModelSlot } from "../../../providers/store.ts";
import {
  getSessionChat,
  selectChatModel,
  type ChatManagerLike,
} from "../../../services/session-thinking.ts";
import { BaseControlCommandHandler, type ControlContext } from "./base.ts";

export interface ModelInfoLike {
  id: string;
  name?: string | null;
  model_type?: string;
  supports_image?: boolean | null;
  supports_video?: boolean | null;
  supports_multimodal?: boolean | null;
  probe_source?: string | null;
}

export interface ProviderLike {
  enabled: boolean;
  name: string;
  base_url?: string | null;
  hasModel(modelId: string): boolean;
  validateChatModel(modelId: string): void;
  allModels(): ModelInfoLike[];
}

export interface ProviderInfoLike {
  id: string;
  name: string;
  require_api_key?: boolean;
  api_key?: string | null;
  models: ModelInfoLike[];
  extra_models: ModelInfoLike[];
}

export interface ProviderManagerLike extends ProviderManagerSlotLike {
  getProvider(providerId: string): ProviderLike | null;
  listProviderInfo(): Promise<ProviderInfoLike[]>;
}

export interface AgentConfigLike {
  id: string;
  active_model?: ModelSlot | null;
  [key: string]: unknown;
}

export interface ModelWorkspaceLike {
  config: AgentConfigLike;
  chatManager: ChatManagerLike;
  [key: string]: unknown;
}

export interface ModelHandlerDeps {
  manager: ProviderManagerLike;
  updateAgentConfig(
    agentId: string,
    mutate: (persisted: AgentConfigLike) => void,
  ): Promise<void>;
}

export class ModelCommandHandler extends BaseControlCommandHandler {
  readonly commandName = "/model";
  override readonly description = "Show or switch AI model";
  private readonly deps: ModelHandlerDeps;

  constructor(deps: ModelHandlerDeps) {
    super();
    this.deps = deps;
  }

  override async handle(context: ControlContext): Promise<string> {
    const argsStr = String(context.args["_raw_args"] ?? "").trim();
    if (!argsStr) return this.showCurrentModel(context);
    const lower = argsStr.toLowerCase();
    if (lower === "-h" || lower === "--help" || lower === "help") {
      return ModelCommandHandler.showHelp();
    }
    if (lower === "list") return this.listModels(context);
    if (lower === "reset") return this.resetModel(context);
    if (lower === "info") {
      return (
        "**Missing Model Specification**\n\n" +
        "Please specify a model to show information.\n\n" +
        "Usage: `/model info <provider>:<model>`\n\n" +
        "Example: `/model info openai:gpt-4o`\n" +
        "Use `/model list` to see available models."
      );
    }
    if (lower.startsWith("info ")) {
      return this.showModelInfo(context, argsStr.slice(5).trim());
    }
    return this.switchModel(context, argsStr);
  }

  static showHelp(): string {
    return (
      "**Model Management Commands**\n\n" +
      "Manage and switch AI models for the current agent.\n\n" +
      "**Available Commands:**\n\n" +
      "`/model` - Show current active model\n\n" +
      "`/model list` - List all available models\n\n" +
      "`/model <provider>:<model>` - Switch to specified model\n\n" +
      "`/model reset` - Reset to global default model\n\n" +
      "`/model info <provider>:<model>` - Show model information\n\n" +
      "`/model help` or `/model -h` - Show this help message\n\n" +
      "**Examples:**\n\n" +
      "`/model` - Show current model\n\n" +
      "`/model list` - List all models\n\n" +
      "`/model openai:gpt-4o` - Switch to GPT-4o\n\n" +
      "`/model reset` - Reset to global default\n\n" +
      "`/model info openai:gpt-4o` - Show GPT-4o information\n\n\n" +
      "**Capability Indicators:**\n\n" +
      "\ud83d\uddbc\ufe0f - Supports image input\n\n" +
      "\ud83c\udfa5 - Supports video input"
    );
  }

  private workspaceOf(context: ControlContext): ModelWorkspaceLike {
    return context.workspace as unknown as ModelWorkspaceLike;
  }

  private async conversationModel(
    context: ControlContext,
  ): Promise<[ModelSlot | null, string | null]> {
    const chat = await getSessionChat({
      workspace: context.workspace as unknown as {
        chatManager: ChatManagerLike;
      },
      payload: context.payload,
      sessionId: context.sessionId,
      userId: context.userId,
    });
    const [selected, source] = selectChatModel(chat?.meta ?? null, {
      modelOverride: requestModelOverride(context.payload),
    });
    return [selected, source ? `${source} override` : null];
  }

  private async currentModel(
    context: ControlContext,
  ): Promise<[ModelSlot | null, string]> {
    const [selected, source] = await this.conversationModel(context);
    if (selected) return [selected, source as string];
    const active = this.workspaceOf(context).config.active_model ?? null;
    const manager = this.deps.manager;
    if (active && active.provider_id) {
      const provider = manager.getProvider(active.provider_id);
      if (provider && !provider.enabled) {
        const [fallback] = resolveDisabledProviderFallback(manager);
        return [fallback, "global default"];
      }
      return [active, "agent-specific"];
    }
    return [globalDefaultModelSlot(manager), "global default"];
  }

  private async overrideNotice(context: ControlContext): Promise<string> {
    const [selected, source] = await this.conversationModel(context);
    if (!selected) return "";
    return (
      `\n\nThis conversation keeps its ${source}: ` +
      `\`${selected.provider_id}:${selected.model}\`. ` +
      "The agent default applies to conversations that inherit it."
    );
  }

  private async showCurrentModel(context: ControlContext): Promise<string> {
    const [activeModel, source] = await this.currentModel(context);
    if (!activeModel || !activeModel.provider_id) {
      return (
        "**No Active Model**\n\n" +
        "No model is currently configured.\n\n" +
        "Use `/model list` to see available models, then use `/model <provider>:<model>` to select one."
      );
    }
    return (
      `**Current Model** (${source})\n\n` +
      `Provider: \`${activeModel.provider_id}\`\n` +
      `Model: \`${activeModel.model}\` \u2713`
    );
  }

  private async listModels(context: ControlContext): Promise<string> {
    const manager = this.deps.manager;
    const [activeModel] = await this.currentModel(context);
    const allInfos = await manager.listProviderInfo();
    const configured = allInfos.filter((info) => {
      if (info.require_api_key && !info.api_key) return false;
      return [...info.models, ...info.extra_models].length > 0;
    });
    if (!configured.length) {
      return (
        "**No Providers Configured**\n\n" +
        "Please configure at least one provider with API key in the web console."
      );
    }
    const lines = ["**Available Models**\n"];
    let totalModels = 0;
    for (const info of configured) {
      const extraModels = info.extra_models ?? [];
      const allModels = [...info.models, ...extraModels].filter(
        (m) => (m.model_type ?? "chat") === "chat",
      );
      const extraIds = new Set(extraModels.map((m) => m.id));
      lines.push(`\n**Provider: ${info.name}** (\`${info.id}\`)`);
      for (const model of allModels) {
        const isActive =
          activeModel !== null &&
          activeModel !== undefined &&
          activeModel.provider_id === info.id &&
          activeModel.model === model.id;
        const activeMarker = isActive ? " **[ACTIVE]**" : "";
        const userAdded = extraIds.has(model.id) ? " *(user-added)*" : "";
        const indicators: string[] = [];
        if (model.supports_image) indicators.push("\ud83d\uddbc\ufe0f");
        if (model.supports_video) indicators.push("\ud83c\udfa5");
        const indicatorStr = indicators.length
          ? ` ${indicators.join(" ")}`
          : "";
        lines.push(
          `  - \`${model.id}\`${indicatorStr}${userAdded}${activeMarker}`,
        );
        totalModels += 1;
      }
    }
    void totalModels;
    lines.push(
      `\n---\nTotal: ${configured.length} provider(s), ${totalModels} model(s)\n\n` +
        "Use `/model <provider_id>:<model_id>` to switch models.",
    );
    return lines.join("\n");
  }

  private async switchModel(
    context: ControlContext,
    modelSpec: string,
  ): Promise<string> {
    if (!modelSpec.includes(":")) {
      return (
        "**Invalid Format**\n\n" +
        "Please use format: `/model <provider>:<model>`\n\n" +
        "Example: `/model openai:gpt-4o`\n" +
        "Use `/model list` to see available models."
      );
    }
    const idx = modelSpec.indexOf(":");
    const providerId = modelSpec.slice(0, idx).trim();
    const modelId = modelSpec.slice(idx + 1).trim();
    if (!providerId || !modelId) {
      return (
        "**Invalid Format**\n\n" +
        "Provider and model cannot be empty.\n\n" +
        "Example: `/model openai:gpt-4o`"
      );
    }
    const [isValid, errorMsg] = await this.validateModel(providerId, modelId);
    if (!isValid) {
      return (
        `**Switch Failed**\n\n${errorMsg}\n\n` +
        "Use `/model list` to see available models."
      );
    }
    const agentConfig = this.workspaceOf(context).config;
    const newSlot: ModelSlot = { provider_id: providerId, model: modelId };
    agentConfig.active_model = newSlot;
    try {
      await this.deps.updateAgentConfig(agentConfig.id, (persisted) => {
        persisted.active_model = newSlot;
      });
    } catch (exc) {
      console.error(
        `Failed to save agent config: ${exc instanceof Error ? exc.message : String(exc)}`,
        exc,
      );
      return `**Switch Failed**\n\nFailed to save configuration: ${exc instanceof Error ? exc.message : String(exc)}`;
    }
    console.info(
      `/model switch: agent=${agentConfig.id} provider=${providerId} model=${modelId}`,
    );
    return (
      `**Model Switched**\n\nProvider: \`${providerId}\`\nModel: \`${modelId}\`\n\n` +
      "The new agent default will be used for subsequent messages that inherit it." +
      (await this.overrideNotice(context))
    );
  }

  private async resetModel(context: ControlContext): Promise<string> {
    const globalModel = this.deps.manager.getActiveModel();
    if (!globalModel || !globalModel.provider_id) {
      return (
        "**Reset Failed**\n\n" +
        "No global default model is configured.\n\n" +
        "Please configure a model in the web console first."
      );
    }
    const agentConfig = this.workspaceOf(context).config;
    agentConfig.active_model = null;
    try {
      await this.deps.updateAgentConfig(agentConfig.id, (persisted) => {
        persisted.active_model = null;
      });
    } catch (exc) {
      console.error(
        `Failed to save agent config: ${exc instanceof Error ? exc.message : String(exc)}`,
        exc,
      );
      return `**Reset Failed**\n\nFailed to save configuration: ${exc instanceof Error ? exc.message : String(exc)}`;
    }
    console.info(
      `/model reset: agent=${agentConfig.id} using global model=${globalModel.provider_id}:${globalModel.model}`,
    );
    return (
      `**Model Reset**\n\nAgent now uses global default model:\n` +
      `Provider: \`${globalModel.provider_id}\`\nModel: \`${globalModel.model}\`` +
      (await this.overrideNotice(context))
    );
  }

  private async showModelInfo(
    _context: ControlContext,
    modelSpec: string,
  ): Promise<string> {
    void _context;
    if (!modelSpec.includes(":")) {
      return (
        "**Invalid Format**\n\n" +
        "Please use format: `/model info <provider>:<model>`\n\n" +
        "Example: `/model info openai:gpt-4o`"
      );
    }
    const idx = modelSpec.indexOf(":");
    const providerId = modelSpec.slice(0, idx).trim();
    const modelId = modelSpec.slice(idx + 1).trim();
    const provider = this.deps.manager.getProvider(providerId);
    if (!provider) {
      return (
        `**Provider Not Found**\n\nProvider \`${providerId}\` does not exist.\n\n` +
        "Use `/model list` to see available providers."
      );
    }
    const modelInfo =
      provider.allModels().find((m) => m.id === modelId) ?? null;
    if (!modelInfo) {
      return (
        `**Model Not Found**\n\nModel \`${modelId}\` not found in provider \`${providerId}\`.\n\n` +
        "Use `/model list` to see available models."
      );
    }
    const lines = [
      "**Model Information**\n",
      `**Provider:** \`${providerId}\` (${provider.name})`,
      `**Model ID:** \`${modelInfo.id}\``,
      `**Model Name:** ${modelInfo.name || modelInfo.id}`,
    ];
    const capabilities: string[] = [];
    if (modelInfo.supports_image) capabilities.push("\ud83d\uddbc\ufe0f Image");
    if (modelInfo.supports_video) capabilities.push("\ud83c\udfa5 Video");
    if (modelInfo.supports_multimodal === false)
      capabilities.push("\ud83d\udcdd Text only");
    if (capabilities.length)
      lines.push(`**Capabilities:** ${capabilities.join(", ")}`);
    if (modelInfo.probe_source) {
      const display: Record<string, string> = {
        documentation: "Documentation",
        api: "API Discovery",
        probe: "Runtime Probe",
        probed: "Runtime Probe",
      };
      lines.push(
        `**Source:** ${display[modelInfo.probe_source] ?? modelInfo.probe_source}`,
      );
    }
    if (provider.base_url) lines.push(`**Base URL:** \`${provider.base_url}\``);
    lines.push(
      `\n---\nUse \`/model ${providerId}:${modelId}\` to switch to this model.`,
    );
    return lines.join("\n");
  }

  private async validateModel(
    providerId: string,
    modelId: string,
  ): Promise<[boolean, string]> {
    const provider = this.deps.manager.getProvider(providerId);
    if (!provider) return [false, `Provider \`${providerId}\` not found.`];
    if (!provider.hasModel(modelId)) {
      return [
        false,
        `Model \`${modelId}\` not found in provider \`${providerId}\`.`,
      ];
    }
    try {
      provider.validateChatModel(modelId);
    } catch (exc) {
      return [false, exc instanceof Error ? exc.message : String(exc)];
    }
    return [true, ""];
  }
}
