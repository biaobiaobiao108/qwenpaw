export interface MCPClientOAuthStatus {
  can_revoke?: boolean;
  authorized: boolean;
  /** Unix timestamp when the access token expires (0 = unknown) */
  expires_at: number;
  scope: string;
  client_id: string;
}

export type MCPAccessEffect = "allow" | "ask" | "deny";

export interface MCPAccessSummary {
  default_effect: MCPAccessEffect;
  overrides_count: number;
}

export interface MCPClientInfo {
  key: string;
  name: string;
  description: string;
  enabled: boolean;
  transport: "stdio" | "streamable_http";
  url: string;
  headers: Record<string, string>;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /**
   * HTTP MCP connect, tool discovery and tool call timeout in seconds.
   * null uses the 30-second client default. Streamable HTTP only.
   */
  http_timeout: number | null;
  /** Tool whitelist (null means all tools enabled) */
  tools: string[] | null;
  /** OAuth status (null if OAuth not configured) */
  oauth_status: MCPClientOAuthStatus | null;
  access_summary: MCPAccessSummary;
}

export interface MCPOAuthStartRequest {
  url: string;
  /** OAuth scope(s) to request */
  scope?: string;
  /** Pre-registered client_id (leave empty to use Dynamic Client Registration) */
  client_id?: string;
  /** Override authorization endpoint (skips auto-discovery) */
  auth_endpoint?: string;
  /** Override token endpoint (skips auto-discovery) */
  token_endpoint?: string;
}

export interface MCPOAuthStartResponse {
  /** Full authorization URL to open in a popup */
  auth_url: string;
  /** State token / session ID for polling */
  session_id: string;
}

export interface MCPOAuthStatusResponse {
  authorized: boolean;
  expires_at: number;
  scope: string;
  attempt_status?: "pending" | "succeeded" | "failed" | "expired";
}

export interface MCPClientCreateRequest {
  client_key: string;
  client: {
    name: string;
    description?: string;
    enabled?: boolean;
    transport?: "stdio" | "streamable_http";
    url?: string;
    headers?: Record<string, string>;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    /**
     * HTTP MCP connect, tool discovery and tool call timeout in seconds.
     * Omit for the 30-second client default. Streamable HTTP only.
     */
    http_timeout?: number;
  };
}

export interface MCPToolInfo {
  name: string;
  description: string;
  /** Whether this tool is enabled (passes the whitelist) */
  enabled: boolean;
  input_schema: Record<string, unknown>;
}

export type MCPAccessSourceType = "channel" | (string & {});
export type MCPAccessSubjectType = "all" | "user";

export interface MCPAccessRule {
  source_type: MCPAccessSourceType;
  source_value: string;
  subject_type: MCPAccessSubjectType;
  subject_value: string;
  effect: MCPAccessEffect;
}

export interface MCPAccessPrincipalOption {
  source_type: MCPAccessSourceType;
  source_value: string;
  subject_type: "user";
  subject_value: string;
  label: string;
  chat_id: string;
  chat_name: string;
  session_id: string;
  updated_at: string | null;
}

export interface MCPToolDefaultPolicy {
  tool_name: string;
  effect: MCPAccessEffect;
}

export interface MCPToolAccessOverride extends MCPAccessRule {
  tool_name: string;
}

export interface MCPAccessPolicy {
  /** Default effect when no MCP rule matches */
  default_effect: MCPAccessEffect;
  client_overrides: MCPAccessRule[];
  tool_defaults: MCPToolDefaultPolicy[];
  tool_overrides: MCPToolAccessOverride[];
  unmanaged_rules_count: number;
}

export interface MCPClientUpdateRequest {
  name?: string;
  description?: string;
  enabled?: boolean;
  transport?: "stdio" | "streamable_http";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /**
   * HTTP MCP connect, tool discovery and tool call timeout in seconds.
   * Omit to leave unchanged. Streamable HTTP only.
   */
  http_timeout?: number;
}
