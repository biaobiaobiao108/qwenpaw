// Ports of drivers/adapters/mcp_card_builder.py. Manual
// Authorization headers / env secrets become credential bindings;
// single-${VAR} values become env: bindings; everything else
// stays a literal in the card endpoint. The card therefore never
// contains a plaintext secret.
import {
  classifyMcpBinding,
  normalizeSecretKey,
  parseEnvTemplate,
  planEnvRefBindings,
  restoreMaskedSecretValue,
  sourceBindingFromSplit,
  splitMcpBinding,
  envRef,
  envAlias,
  bindingPlainKeys,
  bindingToResponse,
  type BindingSpec,
} from "./binding.ts";
import {
  cloneCard,
  type CredentialRecord,
  type DriverCard,
  type PolicyRule,
} from "./types.ts";
export const STATIC_CREDENTIAL_ALIAS = "static";
export const OAUTH_CREDENTIAL_ALIAS = "oauth";
export const OAUTH_TOKEN_FIELDS = new Set([
  "access_token",
  "refresh_token",
  "client_secret",
]);
export function mcpCredentialRef(clientKey: string): string {
  return `mcp/${clientKey}`;
}
export function mcpOauthCredentialRef(clientKey: string): string {
  return `mcp/${clientKey}/oauth`;
}
export interface McpClientData {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  transport?: string;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  http_timeout?: number | null;
  tools?: string[] | null;
}
export function buildMcpCredentialRecord(opts: {
  clientKey: string;
  client: McpClientData;
  existing?: CredentialRecord | null;
}): CredentialRecord {
  const incomingEnv = opts.client.env ?? {};
  const incomingHeaders = opts.client.headers ?? {};
  const existingSecrets = opts.existing?.secrets ?? {};
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(incomingEnv)) {
    if (classifyMcpBinding("env", String(key)) === "public") continue;
    const template = parseEnvTemplate(String(value));
    if (template?.isSingle) continue;
    secrets[String(key)] = restoreMaskedSecretValue(
      String(value),
      existingSecrets[String(key)] ?? "",
    );
  }
  const used = new Set(Object.keys(secrets));
  for (const [header, value] of Object.entries(incomingHeaders)) {
    if (classifyMcpBinding("headers", String(header)) === "public") continue;
    const template = parseEnvTemplate(String(value));
    if (template?.isSingle) continue;
    const secretKey = normalizeSecretKey(String(header), used);
    used.add(secretKey);
    secrets[secretKey] = restoreMaskedSecretValue(
      String(value),
      existingSecrets[secretKey] ?? "",
    );
  }
  const now = Date.now() / 1000;
  const meta: Record<string, unknown> = opts.existing
    ? { ...opts.existing.meta }
    : { created_at: now };
  meta.updated_at = now;
  return {
    ref: mcpCredentialRef(opts.clientKey),
    kind: "static",
    public: {},
    secrets,
    meta,
  };
}
function envAliasesFromCredentials(
  card: DriverCard | null | undefined,
): Record<string, string> {
  const aliases: Record<string, string> = {};
  if (!card) return aliases;
  for (const [alias, ref] of Object.entries(card.credentials)) {
    if (ref.ref.startsWith("env:")) aliases[alias] = ref.ref.slice(4);
  }
  return aliases;
}
export function mcpOauthAlias(
  card: DriverCard | null | undefined,
): string | null {
  if (!card) return null;
  const aliases = Object.entries(card.credentials)
    .filter(([, binding]) => binding.kind === "oauth2_auth_code")
    .map(([alias]) => alias);
  const headers = card.endpoint.headers;
  if (
    typeof headers === "object" &&
    headers !== null &&
    !Array.isArray(headers)
  ) {
    for (const [name, spec] of Object.entries(
      headers as Record<string, unknown>,
    )) {
      if (
        name.toLowerCase() === "authorization" &&
        typeof spec === "object" &&
        spec !== null &&
        (spec as Record<string, unknown>).source === "credential" &&
        aliases.includes(
          String((spec as Record<string, unknown>).credential ?? ""),
        )
      ) {
        return String((spec as Record<string, unknown>).credential);
      }
    }
  }
  if (aliases.includes(OAUTH_CREDENTIAL_ALIAS)) return OAUTH_CREDENTIAL_ALIAS;
  return aliases.length === 1 ? aliases[0]! : null;
}
function preserveOauthAuthorizationBinding(
  existing: DriverCard | null,
  endpoint: Record<string, unknown>,
): void {
  if (!existing) return;
  const alias = mcpOauthAlias(existing);
  if (alias === null) return;
  const headers = {
    ...((endpoint.headers as Record<string, BindingSpec> | undefined) ?? {}),
  };
  if (
    Object.keys(headers).some((name) => name.toLowerCase() === "authorization")
  )
    return;
  const existingHeaders = existing.endpoint.headers;
  if (
    typeof existingHeaders !== "object" ||
    existingHeaders === null ||
    Array.isArray(existingHeaders)
  )
    return;
  const existingAuth = Object.entries(
    existingHeaders as Record<string, unknown>,
  ).find(([name]) => name.toLowerCase() === "authorization")?.[1];
  if (
    typeof existingAuth === "object" &&
    existingAuth !== null &&
    (existingAuth as Record<string, unknown>).source === "credential" &&
    (existingAuth as Record<string, unknown>).credential === alias
  ) {
    headers.Authorization = structuredClone(existingAuth) as BindingSpec;
    endpoint.headers = headers;
  }
}
export function cardToClientData(
  card: DriverCard | null | undefined,
): McpClientData {
  if (!card) return {};
  const endpoint = card.endpoint;
  const envAliases = envAliasesFromCredentials(card);
  return {
    name: String(card.config.display_name ?? card.name),
    description: String(card.config.description ?? ""),
    enabled: card.enabled,
    transport: String(endpoint.transport ?? "stdio"),
    url: String(endpoint.url ?? ""),
    headers: bindingPlainKeys(endpoint.headers ?? {}, {
      credentialAlias: STATIC_CREDENTIAL_ALIAS,
      envAliases,
    }),
    command: String(endpoint.command ?? ""),
    args: Array.isArray(endpoint.args) ? [...(endpoint.args as string[])] : [],
    env: bindingPlainKeys(endpoint.env ?? {}, {
      credentialAlias: STATIC_CREDENTIAL_ALIAS,
      envAliases,
    }),
    cwd: String(endpoint.cwd ?? ""),
    http_timeout:
      typeof endpoint.http_timeout === "number" ? endpoint.http_timeout : null,
  };
}
export function buildMcpDriverCard(opts: {
  clientKey: string;
  client: McpClientData;
  credentialRef: string;
  credentialRecord?: CredentialRecord | null;
  existing?: DriverCard | null;
}): DriverCard {
  const existing = opts.existing ?? null;
  const current = existing ? cardToClientData(existing) : {};
  const updates: McpClientData = {};
  for (const [key, value] of Object.entries(opts.client)) {
    if (value !== null && value !== undefined) {
      (updates as Record<string, unknown>)[key] = value;
    }
  }
  const data: Record<string, unknown> = {
    ...(current as Record<string, unknown>),
    ...(updates as Record<string, unknown>),
  };
  const transport = String(data.transport ?? "stdio");
  const secrets = opts.credentialRecord?.secrets ?? {};
  let endpoint: Record<string, unknown>;
  let envAliases: Record<string, string>;
  if (transport === "stdio") {
    const env = (data.env as Record<string, string> | undefined) ?? {};
    const split = splitMcpBinding("env", env);
    const envPlan = planEnvRefBindings(split.secrets);
    const envBinding = sourceBindingFromSplit(
      split.public,
      Object.fromEntries(
        Object.keys(envPlan.plainSecrets).map((key) => [key, key]),
      ),
      STATIC_CREDENTIAL_ALIAS,
    );
    Object.assign(envBinding, envPlan.envBindings);
    endpoint = {
      transport: "stdio",
      command: String(data.command ?? ""),
      args: Array.isArray(data.args) ? [...data.args] : [],
      env: envBinding,
    };
    const cwd = String(data.cwd ?? "");
    if (cwd) endpoint.cwd = cwd;
    envAliases = envPlan.envAliases;
  } else {
    const headers = (data.headers as Record<string, string> | undefined) ?? {};
    const split = splitMcpBinding("headers", headers);
    const headerPlan = planEnvRefBindings(split.secrets);
    const used = new Set<string>();
    const secretRefs: Record<string, string> = {};
    for (const header of Object.keys(headerPlan.plainSecrets)) {
      const secretKey = normalizeSecretKey(header, used);
      used.add(secretKey);
      secretRefs[header] = secretKey;
    }
    const headerBinding = sourceBindingFromSplit(
      split.public,
      secretRefs,
      STATIC_CREDENTIAL_ALIAS,
    );
    Object.assign(headerBinding, headerPlan.envBindings);
    endpoint = {
      transport,
      url: String(data.url ?? ""),
      headers: headerBinding,
    };
    const httpTimeout = data.http_timeout;
    if (httpTimeout !== null && httpTimeout !== undefined) {
      endpoint.http_timeout = Number(httpTimeout);
    }
    preserveOauthAuthorizationBinding(existing, endpoint);
    envAliases = headerPlan.envAliases;
  }
  const credentials: DriverCard["credentials"] = existing
    ? structuredClone(existing.credentials)
    : {};
  for (const [alias, ref] of Object.entries(credentials)) {
    if (ref.ref.startsWith("env:")) delete credentials[alias];
  }
  if (Object.keys(secrets).length > 0) {
    credentials[STATIC_CREDENTIAL_ALIAS] = {
      kind: "static",
      ref: opts.credentialRef,
    };
  } else {
    delete credentials[STATIC_CREDENTIAL_ALIAS];
  }
  for (const [alias, varName] of Object.entries(envAliases)) {
    credentials[alias] = { kind: "static", ref: envRef(varName) };
  }
  const oauthAlias = existing ? mcpOauthAlias(existing) : null;
  if (oauthAlias !== null) {
    const headersRecord =
      (endpoint.headers as Record<string, unknown> | undefined) ?? {};
    const hasManualAuthorization = Object.keys(headersRecord).some(
      (name) => name.toLowerCase() === "authorization",
    );
    const stillUsesOauth = Object.values(headersRecord).some(
      (spec) =>
        typeof spec === "object" &&
        spec !== null &&
        (spec as Record<string, unknown>).source === "credential" &&
        (spec as Record<string, unknown>).credential === oauthAlias,
    );
    if (hasManualAuthorization && !stillUsesOauth) {
      delete credentials[oauthAlias];
    }
  }
  void envAlias;
  return {
    name: opts.clientKey,
    protocol: "mcp",
    endpoint,
    credentials,
    config: {
      display_name: String(data.name ?? "").trim() || opts.clientKey,
      description: String(data.description ?? ""),
      tools: (data.tools as string[] | null | undefined) ?? null,
    },
    enabled: Boolean(data.enabled ?? true),
    policy: existing
      ? structuredClone(existing.policy)
      : { default_effect: "ask", rules: [] },
  };
}
function isToolAccessOverride(rule: PolicyRule): boolean {
  if (rule.condition !== null) return false;
  if (rule.target.kind !== "tool" || !rule.target.name) return false;
  if (!["allow", "ask", "deny"].includes(rule.effect)) return false;
  const principal = rule.principal;
  if (
    principal.source_type.trim().toLowerCase() === "channel" &&
    ["all", "user"].includes(principal.subject_type.trim().toLowerCase())
  ) {
    return true;
  }
  const subject = rule.subject.trim();
  return (
    subject === "*" ||
    subject.startsWith("channel:") ||
    subject.startsWith("user:")
  );
}
export function oauthStatus(
  record: CredentialRecord | null,
): Record<string, unknown> | null {
  if (!record) return null;
  const accessToken = String(record.secrets.access_token ?? "");
  const expiresAt = Number(record.public.expires_at ?? 0);
  return {
    authorized:
      Boolean(accessToken) && (expiresAt <= 0 || expiresAt > Date.now() / 1000),
    expires_at: expiresAt,
    scope: String(record.public.scope ?? ""),
    client_id: String(record.public.client_id ?? ""),
  };
}
export function buildMcpClientInfoPayload(opts: {
  card: DriverCard;
  credential: CredentialRecord | null;
  oauthCredential?: CredentialRecord | null;
}): Record<string, unknown> {
  const { card, credential } = opts;
  const endpoint = card.endpoint;
  const transport = String(endpoint.transport ?? "stdio");
  const envAliases = envAliasesFromCredentials(card);
  const env = bindingToResponse(endpoint.env ?? {}, credential, {
    credentialAlias: STATIC_CREDENTIAL_ALIAS,
    envAliases,
  });
  const headers = bindingToResponse(endpoint.headers ?? {}, credential, {
    credentialAlias: STATIC_CREDENTIAL_ALIAS,
    envAliases,
  });
  return {
    key: card.name,
    name: String(card.config.display_name ?? card.name),
    description: String(card.config.description ?? ""),
    enabled: card.enabled,
    transport,
    url: String(endpoint.url ?? ""),
    headers,
    command: String(endpoint.command ?? ""),
    args: Array.isArray(endpoint.args) ? [...endpoint.args] : [],
    env,
    cwd: String(endpoint.cwd ?? ""),
    http_timeout:
      typeof endpoint.http_timeout === "number" ? endpoint.http_timeout : null,
    tools: (card.config.tools as string[] | null | undefined) ?? null,
    oauth_status: oauthStatus(opts.oauthCredential ?? null),
    access_summary: {
      default_effect: card.policy.default_effect,
      overrides_count: card.policy.rules.filter(isToolAccessOverride).length,
    },
  };
}
export function attachMcpOauthCredential(
  card: DriverCard,
  ref: string,
): DriverCard {
  const next = cloneCard(card);
  const alias = mcpOauthAlias(card) ?? OAUTH_CREDENTIAL_ALIAS;
  next.credentials[alias] = { kind: "oauth2_auth_code", ref };
  if (String(next.endpoint.transport ?? "stdio") !== "stdio") {
    const headers = {
      ...((next.endpoint.headers as Record<string, BindingSpec> | undefined) ??
        {}),
    };
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === "authorization") delete headers[name];
    }
    headers.Authorization = {
      source: "credential",
      credential: alias,
      field: "access_token",
      format: "Bearer {value}",
    };
    next.endpoint = { ...next.endpoint, headers };
  }
  return next;
}
export function detachMcpOauthCredential(opts: {
  card: DriverCard;
  alias: string;
  remainderAlias: string;
}): DriverCard {
  const next = cloneCard(opts.card);
  delete next.credentials[opts.alias];
  const endpoint = { ...next.endpoint };
  for (const section of ["headers", "env"] as const) {
    const bindings = endpoint[section];
    if (
      typeof bindings !== "object" ||
      bindings === null ||
      Array.isArray(bindings)
    )
      continue;
    const updated: Record<string, unknown> = {
      ...(bindings as Record<string, unknown>),
    };
    for (const [name, spec] of Object.entries(updated)) {
      if (
        typeof spec !== "object" ||
        spec === null ||
        (spec as Record<string, unknown>).source !== "credential" ||
        (spec as Record<string, unknown>).credential !== opts.alias
      ) {
        continue;
      }
      const field = String((spec as Record<string, unknown>).field ?? "");
      if (OAUTH_TOKEN_FIELDS.has(field)) {
        delete updated[name];
      } else {
        updated[name] = {
          ...(spec as Record<string, unknown>),
          credential: opts.remainderAlias,
        };
      }
    }
    endpoint[section] = updated;
  }
  next.endpoint = endpoint;
  return next;
}
