// Port of agents/context/visual_compression/config.py: code-owned
// Visual Compact policy constants and effort presets.
export type VisualCompressionEffort = "low" | "medium" | "high";

export const CANVAS_WIDTH = 1568;
export const CANVAS_MAX_HEIGHT = 728;
export const CANVAS_PADDING = 4;
export const IMAGE_PATCH_SIZE = 28;
export const IMAGE_COST_SAFETY_MARGIN = 1.1;
export const MAX_VISUAL_COST_RATIO = 0.9;
export const CHARS_PER_TEXT_TOKEN_FALLBACK = 4.0;

export const FACTSHEET_MAX_ENTRIES = 96;
export const FACTSHEET_MAX_SCAN_CHARS = 262_144;
export const FACTSHEET_MAX_DISTINCT = 2_048;
export const FACTSHEET_MAX_CHUNK_CHARS = 512;
export const FACTSHEET_PAGE_CHARS = 28_080;

export const HISTORY_KEEP_RECENT_TURNS = 2;
export const HISTORY_BATCH_MIN_PAGES = 0.75;
export const HISTORY_MIN_TAIL_PAGE_FILL = 0.25;
export const MAX_IMAGES_PER_REQUEST = 64;
export const ROLE_MARK_USER = "\u0001";
export const ROLE_MARK_ASSISTANT = "\u0002";

export interface EffortPreset {
  effort: VisualCompressionEffort;
  cellWidth: number;
  lineHeight: number;
  readableCharsPerImage: number;
}

export const EFFORT_PRESETS: Record<VisualCompressionEffort, EffortPreset> = {
  low: {
    effort: "low",
    cellWidth: 8,
    lineHeight: 16,
    readableCharsPerImage: 8_775,
  },
  medium: {
    effort: "medium",
    cellWidth: 6,
    lineHeight: 13,
    readableCharsPerImage: 14_300,
  },
  high: {
    effort: "high",
    cellWidth: 5,
    lineHeight: 8,
    readableCharsPerImage: 28_080,
  },
};

export function effortPreset(effort: string): EffortPreset {
  if (effort !== "low" && effort !== "medium" && effort !== "high") {
    throw new Error(`unknown Visual Compact effort: ${effort}`);
  }
  return EFFORT_PRESETS[effort];
}

export const LOW_EFFORT_PRESET = EFFORT_PRESETS.low;
