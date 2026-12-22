// Port of agents/context/visual_compression/pipeline/budget.py: token
// counting and the visual-versus-text request budget policy. Token counts
// use the provider-independent UTF-8 byte convention of the Python code.
import {
  CHARS_PER_TEXT_TOKEN_FALLBACK,
  IMAGE_COST_SAFETY_MARGIN,
  IMAGE_PATCH_SIZE,
  MAX_VISUAL_COST_RATIO,
} from "../config.ts";
import type { RenderedPage } from "../renderer.ts";

export class RequestBudget {
  readonly maxTotalImages: number;
  readonly originalImages: number;
  readonly generatedImages: number;
  constructor(
    maxTotalImages: number,
    originalImages: number,
    generatedImages: number,
  ) {
    this.maxTotalImages = maxTotalImages;
    this.originalImages = originalImages;
    this.generatedImages = generatedImages;
  }
  static fromImageCount(maxTotalImages: number, images: number): RequestBudget {
    return new RequestBudget(
      maxTotalImages,
      images,
      Math.max(0, maxTotalImages - images),
    );
  }
}

export function countTextTokens(
  text: string,
  charsPerToken: number = 4.0,
): number {
  if (!text) return 0;
  const bytes = Buffer.byteLength(text, "utf8");
  return Math.max(1, Math.floor(bytes / Math.max(1.0, charsPerToken) + 0.5));
}

interface PageLike {
  width: number;
  height: number;
}

export function estimateImageTokens(pages: PageLike[]): number {
  let patchSum = 0;
  for (const page of pages) {
    patchSum +=
      Math.ceil(page.width / IMAGE_PATCH_SIZE) *
      Math.ceil(page.height / IMAGE_PATCH_SIZE);
  }
  return Math.ceil(patchSum * IMAGE_COST_SAFETY_MARGIN);
}

export function estimateVisualReplacementTokens(
  replacementText: string,
  pages: PageLike[],
): number {
  return (
    countTextTokens(replacementText, CHARS_PER_TEXT_TOKEN_FALLBACK) +
    estimateImageTokens(pages)
  );
}

export function profitable(
  baselineTextTokens: number,
  replacementText: string,
  estimatedPages: PageLike[],
): boolean {
  const replacementTokens = estimateVisualReplacementTokens(
    replacementText,
    estimatedPages,
  );
  return (
    replacementTokens <
    baselineTextTokens * Math.max(0.5, MAX_VISUAL_COST_RATIO)
  );
}

export type { RenderedPage };
