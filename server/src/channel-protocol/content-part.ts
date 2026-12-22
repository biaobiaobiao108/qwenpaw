// Wire contract port of validate_content_part in
// src/qwenpaw/channel_protocol/models.py. Closed field sets per type,
// same error messages where practical.

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; image_url: string; filename?: string; mime_type?: string }
  | { type: "video"; video_url: string; filename?: string; mime_type?: string }
  | { type: "file"; file_url: string; filename?: string; mime_type?: string }
  | {
      type: "audio";
      data: string;
      format?: string;
      filename?: string;
      mime_type?: string;
    };

const FIELDS: Record<string, string[]> = {
  text: ["type", "text"],
  image: ["type", "image_url", "filename", "mime_type"],
  video: ["type", "video_url", "filename", "mime_type"],
  file: ["type", "file_url", "filename", "mime_type"],
  audio: ["type", "data", "format", "filename", "mime_type"],
};

export class ContentPartError extends Error {}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function validateContentPart(value: unknown): ContentPart {
  if (!isRecord(value)) throw new ContentPartError("value must be an object");
  const type = value.type;
  if (typeof type !== "string" || !(type in FIELDS)) {
    throw new ContentPartError("unsupported content type");
  }
  const allowed = new Set(FIELDS[type]);
  const unknown = Object.keys(value)
    .filter((k) => !allowed.has(k))
    .sort();
  if (unknown.length > 0) {
    throw new ContentPartError(`unknown field: ${unknown.join(", ")}`);
  }
  const str = (field: string, nonEmpty = true): string => {
    const v = value[field];
    if (typeof v !== "string" || (nonEmpty && v === "")) {
      throw new ContentPartError(
        `${field} must be a${nonEmpty ? " non-empty" : ""} string`,
      );
    }
    return v;
  };
  const optStr = (field: string): string | undefined => {
    const v = value[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string")
      throw new ContentPartError(`${field} must be a string`);
    return v;
  };
  if (type === "text") {
    return { type, text: str("text", false) };
  }
  const locator = type === "audio" ? "data" : `${type}_url`;
  const base: Record<string, string | undefined> = {
    type,
    [locator]: str(locator),
    filename: optStr("filename"),
    mime_type: optStr("mime_type"),
  };
  if (type === "audio") base.format = optStr("format");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) out[k] = v;
  return out as unknown as ContentPart;
}

export function validateContentParts(values: unknown[]): ContentPart[] {
  return values.map((v) => validateContentPart(v));
}
