import deepseek from "./catalog/deepseek.json" with { type: "json" };
import minimaxCn from "./catalog/minimax-cn.json" with { type: "json" };
import minimax from "./catalog/minimax.json" with { type: "json" };
import openaiResponse from "./catalog/openai-response.json" with { type: "json" };
import openai from "./catalog/openai.json" with { type: "json" };
import siliconflowCn from "./catalog/siliconflow-cn.json" with { type: "json" };
import siliconflowIntl from "./catalog/siliconflow-intl.json" with { type: "json" };
import type { CatalogProviderFile, ModelInfo } from "./model-info.ts";

// Catalog data copied verbatim from src/qwenpaw/providers/data/providers/.
// Update both copies together until the Python tree is deleted.
const FILES: Record<string, CatalogProviderFile> = {
  openai: openai as CatalogProviderFile,
  "openai-response": openaiResponse as CatalogProviderFile,
  deepseek: deepseek as CatalogProviderFile,
  minimax: minimax as CatalogProviderFile,
  "minimax-cn": minimaxCn as CatalogProviderFile,
  "siliconflow-cn": siliconflowCn as CatalogProviderFile,
  "siliconflow-intl": siliconflowIntl as CatalogProviderFile,
};

export const BUILTIN_CATALOG_KEYS = Object.keys(FILES);

export function catalogProvider(key: string): CatalogProviderFile | undefined {
  return FILES[key];
}

// Mirrors load_model_catalog(defaults_only=True) as used by
// models_for_catalog_key: when default_model_ids is present, only models
// whose id is listed are returned, in default_model_ids order. Providers
// without defaults (SiliconFlow) return the full model list.
export function modelsForCatalogKey(key: string): ModelInfo[] {
  const file = FILES[key];
  if (!file?.models) return [];
  const defaults = file.default_model_ids;
  if (!defaults || defaults.length === 0) {
    return file.models.map((m) => structuredClone(m));
  }
  const byId = new Map(file.models.map((m) => [m.id, m]));
  const out: ModelInfo[] = [];
  for (const id of defaults) {
    const model = byId.get(id);
    if (model) out.push(structuredClone(model));
  }
  return out;
}

export function allModelsForCatalogKey(key: string): ModelInfo[] {
  const file = FILES[key];
  if (!file?.models) return [];
  return file.models.map((m) => structuredClone(m));
}

// Mirrors providers/model_metadata.list_model_templates over the
// copied catalog shards.
export function listModelTemplates(): Array<{
  id: string;
  name: string;
  model_id: string;
  provider_id: string;
}> {
  const templates = new Map<
    string,
    { id: string; name: string; model_id: string; provider_id: string }
  >();
  for (const [key, file] of Object.entries(FILES)) {
    if (!file.template_owner) continue;
    for (const model of file.models ?? []) {
      if (
        file.template_model_ids &&
        !file.template_model_ids.includes(model.id)
      )
        continue;
      const reference = key + "/" + model.id;
      templates.set(reference, {
        id: reference,
        name: model.name,
        model_id: model.id,
        provider_id: key,
      });
    }
  }
  return [...templates.values()];
}
