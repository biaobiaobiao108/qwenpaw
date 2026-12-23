import type { ProviderPreset } from "./provider-catalog.ts";
export type SearchMode = "auto" | "native" | "off";
export type SearchAdapter = "responses" | "dashscope" | "anthropic";
export function searchMode(value: unknown): SearchMode {
  return value === "native" || value === "auto" ? value : "off";
}
// Auto is conservative: protocol compatibility alone does not imply hosted tools.
export function nativeSearch(
  preset: Pick<ProviderPreset, "baseUrl" | "protocol">,
  model: string,
  mode: SearchMode,
): SearchAdapter | null {
  if (mode === "off") return null;
  let url: URL;
  try {
    url = new URL(preset.baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const custom = mode === "native";
  if (
    preset.protocol === "openai_responses" &&
    (custom || url.host === "api.openai.com") &&
    /^gpt-(?:4\.1|4o|5(?:\.\d+)?)(?:-|$)/i.test(model) &&
    !/(nano|audio|realtime|codex|search-preview)/i.test(model)
  )
    return "responses";
  if (
    preset.protocol === "anthropic" &&
    (custom || url.host === "api.anthropic.com") &&
    /^claude-(?:3-7-sonnet|(?:opus|sonnet|haiku)-4)(?:-|$)/i.test(model)
  )
    return "anthropic";
  if (
    preset.protocol === "openai_chat" &&
    (custom || /^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(url.host)) &&
    /^qwen(?:3(?:\.5)?)?-(?:plus|max|turbo|flash)(?:-|$)/i.test(model)
  )
    return "dashscope";
  return null;
}
export function sourceLink(raw: unknown): string {
  if (typeof raw !== "string") return "";
  try {
    const url = new URL(raw);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return "";
    return (
      " [" +
      url.hostname +
      "](" +
      url.href.replaceAll("(", "%28").replaceAll(")", "%29") +
      ")"
    );
  } catch {
    return "";
  }
}
