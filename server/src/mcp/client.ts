import type { DriverCard } from "./types";
import {
  createMcpSession,
  mapMcpTools,
  MCP_STDIO_CALL_TIMEOUT_MS,
  MCP_STDIO_LIST_TIMEOUT_MS,
  type McpToolsClientDeps,
} from "./session.ts";

export type { McpToolInfo, McpToolsClientDeps } from "./session.ts";

export async function listMcpTools(
  card: DriverCard,
  deps: McpToolsClientDeps,
): Promise<import("./session.ts").McpToolInfo[]> {
  if (deps.manager) return deps.manager.listTools(card, deps);
  const session = await createMcpSession(
    card,
    {
      credentialStore: deps.credentialStore,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    },
    deps.signal,
  );
  try {
    const result = await session.request(
      "tools/list",
      {},
      MCP_STDIO_LIST_TIMEOUT_MS,
      deps.signal,
    );
    return mapMcpTools(result.tools, card);
  } finally {
    session.close();
  }
}

export async function callMcpTool(
  card: DriverCard,
  name: string,
  input: Record<string, unknown>,
  deps: McpToolsClientDeps,
): Promise<Record<string, unknown>> {
  if (deps.manager) return deps.manager.callTool(card, name, input, deps);
  const session = await createMcpSession(
    card,
    {
      credentialStore: deps.credentialStore,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    },
    deps.signal,
  );
  try {
    return await session.request(
      "tools/call",
      { name, arguments: input },
      MCP_STDIO_CALL_TIMEOUT_MS,
      deps.signal,
    );
  } finally {
    session.close();
  }
}
