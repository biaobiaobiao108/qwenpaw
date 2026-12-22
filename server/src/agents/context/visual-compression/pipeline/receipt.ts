// Port of agents/context/visual_compression/pipeline/receipt.py: aggregate
// observability for accepted visual replacements, without source text.

export class CompressionReceipt {
  compressedChars = 0;
  imageCount = 0;
  sourceEstimatedTokens = 0;
  replacementEstimatedTokens = 0;
  regions: Record<string, number> = {};
}

export function recordPages(
  receipt: CompressionReceipt,
  pageCount: number,
  text: string,
  region: string,
  opts: {
    sourceEstimatedTokens?: number;
    replacementEstimatedTokens?: number;
  } = {},
): void {
  receipt.compressedChars += [...text].length;
  receipt.imageCount += pageCount;
  receipt.sourceEstimatedTokens += Math.max(
    0,
    Math.floor(opts.sourceEstimatedTokens ?? 0),
  );
  receipt.replacementEstimatedTokens += Math.max(
    0,
    Math.floor(opts.replacementEstimatedTokens ?? 0),
  );
  receipt.regions[region] = (receipt.regions[region] ?? 0) + 1;
}
