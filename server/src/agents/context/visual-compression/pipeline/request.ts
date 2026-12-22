// Port of agents/context/visual_compression/pipeline/request.py:
// provider-independent context planning and request transformation.
// TS messages are plain wire objects, so the deep copy is structuredClone
// instead of a model_dump/model_validate round trip. Images stay TS
// DataBlocks until the active formatter builds the wire.
import { MAX_IMAGES_PER_REQUEST, type EffortPreset } from "../config.ts";
import type { Msg } from "../../../../agentscope/message.ts";
import { RequestBudget } from "./budget.ts";
import { compressHistory } from "./history.ts";
import { inspectMedia, type MediaInventory } from "./messages.ts";
import { CompressionReceipt } from "./receipt.ts";

function validateMediaInvariants(
  messages: Msg[],
  original: MediaInventory,
  budget: RequestBudget,
): void {
  const final = inspectMedia(messages);
  if (
    final.audio !== original.audio ||
    final.video !== original.video ||
    final.files !== original.files ||
    final.unknown !== original.unknown ||
    final.images < original.images
  ) {
    throw new Error("visual compression changed original media");
  }
  if (final.images - original.images > budget.generatedImages) {
    throw new Error("visual compression exceeded image allowance");
  }
}

export function transformModelRequest(
  messages: Msg[],
  opts: { contextMessageIds: ReadonlySet<string>; effortPreset: EffortPreset },
): [Msg[], CompressionReceipt] {
  const receipt = new CompressionReceipt();
  const cloned: Msg[] = structuredClone(messages);
  // Native images are correctness-owned by QwenPaw's normal formatter. They
  // are never removed to make room for synthetic pages; an already-oversized
  // request therefore receives no additional visual-compression images.
  const media = inspectMedia(cloned);
  const requestBudget = RequestBudget.fromImageCount(
    MAX_IMAGES_PER_REQUEST,
    media.images,
  );
  const [transformed] = compressHistory(
    cloned,
    receipt,
    requestBudget.generatedImages,
    opts.effortPreset,
    opts.contextMessageIds,
  );
  validateMediaInvariants(transformed, media, requestBudget);
  return [transformed, receipt];
}
