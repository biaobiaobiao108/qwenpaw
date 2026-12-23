import type { ProviderPreset } from "./provider-catalog.ts";
export type SearchMode = "auto" | "native" | "off";
export type SearchAdapter = "responses" | "dashscope" | "anthropic";
export function searchMode(value: unknown): SearchMode {
  return value === "native" || value === "auto" ? value : "off";
}
// "native" is an explicit opt-in: dispatch by protocol only, no
// endpoint or model gating. "auto" stays conservative: protocol
// compatibility alone does not imply hosted tools, so it requires
// the official endpoint host (or DashScope) and a model family
// known to support the hosted tool.
export function nativeSearch(
  preset: Pick<ProviderPreset, "baseUrl" | "protocol">,
  model: string,
  mode: SearchMode,
): SearchAdapter | null {
  if (mode === "off") return null;
  if (mode === "native") {
    switch (preset.protocol) {
      case "openai_responses":
        return "responses";
      case "anthropic":
        return "anthropic";
      case "openai_chat":
        return "dashscope";
      default:
        return null;
    }
  }
  let url: URL;
  try {
    url = new URL(preset.baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (
    preset.protocol === "openai_responses" &&
    url.host === "api.openai.com" &&
    /^gpt-(?:4\.1|4o|5(?:\.\d+)?)(?:-|$)/i.test(model) &&
    !/(nano|audio|realtime|codex|search-preview)/i.test(model)
  )
    return "responses";
  if (
    preset.protocol === "anthropic" &&
    url.host === "api.anthropic.com" &&
    /^claude-(?:3-7-sonnet|(?:opus|sonnet|haiku)-4)(?:-|$)/i.test(model)
  )
    return "anthropic";
  if (
    preset.protocol === "openai_chat" &&
    /^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(url.host) &&
    /^qwen(?:3(?:\.5)?)?-(?:plus|max|turbo|flash)(?:-|$)/i.test(model)
  )
    return "dashscope";
  return null;
}
function linkLabel(title: unknown, hostname: string): string {
  if (typeof title !== "string") return hostname;
  const cleaned = title
    .replace(/\s+/g, " ")
    .replace(/[[\]]/g, "")
    .trim()
    .slice(0, 120);
  return cleaned || hostname;
}

export function sourceLink(raw: unknown, title?: unknown): string {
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
      linkLabel(title, url.hostname) +
      "](" +
      url.href.replaceAll("(", "%28").replaceAll(")", "%29") +
      ")"
    );
  } catch {
    return "";
  }
}

/** Render collected source links as a markdown list appended to the
 * reply: one source per line, deduplicated by target URL (first label
 * wins), capped. Input items are sourceLink outputs (leading space
 * stripped here). */
export function formatSourceLinks(links: Iterable<string>): string {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const raw of links) {
    const link = raw.trim();
    if (!link) continue;
    const key = link.match(/\(([^()]*)\)$/)?.[1] ?? link;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(link);
    if (items.length >= 10) break;
  }
  if (items.length === 0) return "";
  return "\n\n" + items.map((item) => `- ${item}`).join("\n");
}
