// Port of agents/context/visual_compression/runtime/middleware.py:
// request-boundary visual compression. The Python middleware wraps the
// model call; the TS AgentLoop has no middleware chain, so buildRequest
// calls applyVisualCompression on the prepared messages instead. Gates
// mirror Python: disabled, model rejects media, model lacks explicit
// image support, then transform with fail-open on any error. The TS
// capability cache (model_capability_cache) is not ported yet, so
// modelRejectsMedia is an injected seam defaulting to false.
import { renderCacheInfo } from "../renderer.ts";
import type { EffortPreset } from "../config.ts";
import { transformModelRequest } from "../pipeline/request.ts";
import type { Msg } from "../../../../agentscope/message.ts";

export interface VisualCompactOptions {
  enabled: boolean;
  effortPreset: EffortPreset;
  modelSupportsImage: () => boolean;
  modelRejectsMedia?: () => boolean;
  modelKey?: string | null;
}

export function applyVisualCompression(
  messages: Msg[],
  contextMessageIds: ReadonlySet<string>,
  opts: VisualCompactOptions,
): Msg[] {
  const modelKey = opts.modelKey ?? null;
  if (!opts.enabled) return messages;
  if (opts.modelRejectsMedia?.()) {
    console.debug(
      `Visual Compact skipped: model=${modelKey ?? "-"} effort=${opts.effortPreset.effort} reason=media_stripped`,
    );
    return messages;
  }
  if (!opts.modelSupportsImage()) {
    console.debug(
      `Visual Compact skipped: model=${modelKey ?? "-"} effort=${opts.effortPreset.effort} reason=model_without_image_support`,
    );
    return messages;
  }
  const cacheBefore = renderCacheInfo();
  const started = performance.now();
  let transformed: Msg[];
  try {
    const [result, receipt] = transformModelRequest(messages, {
      contextMessageIds,
      effortPreset: opts.effortPreset,
    });
    transformed = result;
    const transformMs = performance.now() - started;
    const cacheAfter = renderCacheInfo();
    const savedTokens = Math.max(
      0,
      receipt.sourceEstimatedTokens - receipt.replacementEstimatedTokens,
    );
    const savingsRatio = receipt.sourceEstimatedTokens
      ? savedTokens / receipt.sourceEstimatedTokens
      : 0;
    const regions = Object.entries(receipt.regions)
      .map(([k, v]) => `'${k}': ${v}`)
      .join(", ");
    console.debug(
      `Visual Compact transform: model=${modelKey ?? "-"} effort=${opts.effortPreset.effort} ` +
        `applied=${Object.keys(receipt.regions).length > 0 ? "True" : "False"} regions={${regions}} ` +
        `blocks=${Object.values(receipt.regions).reduce((a, b) => a + b, 0)} images=${receipt.imageCount} ` +
        `compressed_chars=${receipt.compressedChars} ` +
        `estimated_source_tokens=${receipt.sourceEstimatedTokens} ` +
        `estimated_replacement_tokens=${receipt.replacementEstimatedTokens} ` +
        `estimated_saved_tokens=${savedTokens} ` +
        `estimated_savings_pct=${(savingsRatio * 100).toFixed(1)} ` +
        `transform_ms=${transformMs.toFixed(1)} ` +
        `render_cache_hits=${cacheAfter.hits - cacheBefore.hits} ` +
        `render_cache_misses=${cacheAfter.misses - cacheBefore.misses}`,
    );
    return transformed;
  } catch (err) {
    console.error(
      `Visual compression failed; sending the original request (model=${modelKey ?? "-"} effort=${opts.effortPreset.effort})`,
      err,
    );
    return messages;
  }
}
