export function parseHeaderLines(text: string): Record<string, string> | null {
  const headers: Record<string, string> = Object.create(null);
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const idx = line.indexOf(":");
    const name = line.slice(0, idx).trim();
    if (idx <= 0 || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name)) return null;
    headers[name] = line.slice(idx + 1).trim();
  }
  return headers;
}

export function readConnection(json: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

export function connectionError(
  config: Record<string, unknown> | null,
): string | null {
  if (!config) return "skills.configInvalidJson";
  if (typeof config.name !== "string" || !config.name.trim())
    return "mcp.form.nameRequired";
  if (config.transport !== "stdio" && config.transport !== "streamable_http")
    return "mcp.form.unsupportedTransport";
  const local = config.transport === "stdio";
  if (
    !local &&
    config.headers !== undefined &&
    (!config.headers ||
      typeof config.headers !== "object" ||
      Array.isArray(config.headers) ||
      Object.values(config.headers).some((v) => typeof v !== "string"))
  )
    return "mcp.form.invalidHeaders";
  const endpoint = local ? config.command : config.url;
  if (typeof endpoint !== "string" || !endpoint.trim())
    return local ? "mcp.form.commandRequired" : "mcp.form.urlRequired";
  return null;
}
