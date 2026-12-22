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

// Mirror of Python model_metadata.model_metadata: find catalog records
// for (provider_id, base_url, model_id, template_id). Service records
// match on exact endpoint URL, or on provider id when the shard has no
// api_urls. Template records come from template_owner shards, matched
// by exact "owner/model" reference when a template is chosen, else by
// model id; a name shared by multiple owners is ambiguous and yields
// no template match.
export function catalogModelsFor(
  providerId: string,
  baseUrl: string,
  modelId: string,
  templateId?: string | null,
): ModelInfo[] {
  const endpoint = (baseUrl ?? "").replace(/\/+$/, "");
  const service: ModelInfo[] = [];
  const templates = new Map<string, ModelInfo[]>();
  for (const [key, file] of Object.entries(FILES)) {
    const urls = (file.api_urls ?? []).map((u) => u.replace(/\/+$/, ""));
    const serviceMatch =
      urls.includes(endpoint) || (key === providerId && urls.length === 0);
    for (const model of file.models ?? []) {
      if (serviceMatch && model.id === modelId) {
        service.push(structuredClone(model));
      }
      const eligible =
        file.template_owner &&
        (!file.template_model_ids ||
          file.template_model_ids.includes(model.id));
      if (!eligible) continue;
      const reference = `${key}/${model.id}`;
      const hit = templateId ? reference === templateId : model.id === modelId;
      if (hit) {
        const list = templates.get(reference) ?? [];
        list.push(structuredClone(model));
        templates.set(reference, list);
      }
    }
  }
  const templateMatches =
    templates.size === 1 ? [...templates.values()][0]! : [];
  return [...service].reverse().concat([...templateMatches].reverse());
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
