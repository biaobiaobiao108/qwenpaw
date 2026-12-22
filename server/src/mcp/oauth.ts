// Port of app/mcp/oauth_bridge.py + drivers/adapters/mcp_builtin/
// oauth_helpers.py discovery. Divergences: no overlay grant machinery or
// management-token binding (callback publishes a fresh candidate record
// through the service CAS commit and attaches it to the card), no
// workspace-instance guard, and the attempt identity check covers
// agent/client only (no user/channel binding).
import { createHash, randomBytes } from "node:crypto";
import type { CredentialRecord, DriverCard } from "./types";
import { cloneCard } from "./types";
import {
  attachMcpOauthCredential,
  detachMcpOauthCredential,
  mcpOauthAlias,
  STATIC_CREDENTIAL_ALIAS,
} from "./card-builder";
import { CredentialNotFoundError } from "./stores";
import {
  versionedOAuthCredential,
  type McpConfigService,
} from "./config-service";
import { McpHttpError } from "./errors";

export { McpHttpError };

const TTL_SECONDS = 600;
const OAUTH_CANDIDATE_OWNER = "mcp-oauth-attempt";

export type OAuthAttemptPhase = "pending" | "succeeded" | "failed" | "expired";

interface OAuthSession {
  clientKey: string;
  agentId: string;
  workspaceDir: string;
  verifier: string;
  clientId: string;
  authEndpoint: string;
  tokenEndpoint: string;
  redirectUri: string;
  scope: string;
  cardSnapshot: DriverCard;
  createdAt: number;
}

interface OAuthAttempt {
  phase: OAuthAttemptPhase;
  retainUntil: number;
  clientKey: string;
  agentId: string;
}

export interface OAuthStartBody {
  url?: string;
  scope?: string;
  client_id?: string;
  auth_endpoint?: string;
  token_endpoint?: string;
}

export interface McpOAuthBridgeOpts {
  fetchFn?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function codeChallenge(verifier: string): string {
  return base64Url(createHash("sha256").update(verifier, "ascii").digest());
}

async function fetchJson(
  fetchFn: typeof fetch,
  url: string,
): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetchFn(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) return null;
    const parsed: unknown = await response.json().catch(() => null);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function probeResourceMetadataUrl(
  fetchFn: typeof fetch,
  mcpUrl: string,
): Promise<string | null> {
  try {
    const response = await fetchFn(mcpUrl, {
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 401) return null;
    const header = response.headers.get("www-authenticate") ?? "";
    for (const part of header.split(",")) {
      if (part.toLowerCase().includes("resource_metadata=")) {
        const eq = part.indexOf("=");
        return eq >= 0
          ? (part
              .slice(eq + 1)
              .trim()
              .replace(/^"|"$/g, "") ?? null)
          : null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveAuthServerUrl(
  fetchFn: typeof fetch,
  mcpUrl: string,
): Promise<string | null> {
  const rmUrl = await probeResourceMetadataUrl(fetchFn, mcpUrl);
  if (rmUrl) {
    const prm = await fetchJson(fetchFn, rmUrl);
    const servers = prm?.authorization_servers;
    if (Array.isArray(servers) && typeof servers[0] === "string") {
      return servers[0];
    }
  }
  const parsed = new URL(mcpUrl.replace(/\/+$/, ""));
  const root = `${parsed.protocol}//${parsed.host}`;
  const pathSuffix = parsed.pathname.replace(/^\/+/, "");
  const candidates = [
    pathSuffix
      ? `${root}/.well-known/oauth-protected-resource/${pathSuffix}`
      : null,
    `${root}/.well-known/oauth-protected-resource`,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const prm = await fetchJson(fetchFn, candidate);
    const servers = prm?.authorization_servers;
    if (Array.isArray(servers) && typeof servers[0] === "string") {
      return servers[0];
    }
  }
  return null;
}

async function fetchAsMetadata(
  fetchFn: typeof fetch,
  authServerUrl: string,
): Promise<Record<string, unknown> | null> {
  const trimmed = authServerUrl.replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  const root = `${parsed.protocol}//${parsed.host}`;
  const asPath = parsed.pathname.replace(/^\/+/, "");
  const candidates = asPath
    ? [
        `${root}/.well-known/oauth-authorization-server/${asPath}`,
        `${root}/.well-known/openid-configuration/${asPath}`,
        `${trimmed}/.well-known/openid-configuration`,
      ]
    : [
        `${root}/.well-known/oauth-authorization-server`,
        `${root}/.well-known/openid-configuration`,
      ];
  for (const candidate of candidates) {
    const meta = await fetchJson(fetchFn, candidate);
    if (meta && "authorization_endpoint" in meta) return meta;
  }
  return null;
}

async function discoverOAuthMetadata(
  fetchFn: typeof fetch,
  mcpUrl: string,
): Promise<{
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
}> {
  const authServerUrl = await resolveAuthServerUrl(fetchFn, mcpUrl);
  if (!authServerUrl) {
    throw new McpHttpError(
      400,
      "Could not discover OAuth authorization server for this MCP endpoint. The server may not expose Protected Resource Metadata (RFC 9728). Please enter auth_endpoint and token_endpoint manually.",
    );
  }
  const meta = await fetchAsMetadata(fetchFn, authServerUrl);
  if (!meta || !("authorization_endpoint" in meta)) {
    throw new McpHttpError(
      400,
      `Could not retrieve authorization server metadata from ${authServerUrl}. Please enter auth_endpoint and token_endpoint manually.`,
    );
  }
  if (!("token_endpoint" in meta)) {
    throw new McpHttpError(
      400,
      `Authorization server metadata from ${authServerUrl} is missing 'token_endpoint'. Please enter auth_endpoint and token_endpoint manually.`,
    );
  }
  return {
    authorizationEndpoint: String(meta.authorization_endpoint),
    tokenEndpoint: String(meta.token_endpoint),
    registrationEndpoint:
      typeof meta.registration_endpoint === "string"
        ? meta.registration_endpoint
        : null,
  };
}

async function dynamicRegister(
  fetchFn: typeof fetch,
  registrationEndpoint: string,
  redirectUri: string,
): Promise<string | null> {
  try {
    const response = await fetchFn(registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "QwenPaw MCP Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 200 || response.status === 201) {
      const parsed: unknown = await response.json().catch(() => null);
      if (isRecord(parsed) && typeof parsed.client_id === "string") {
        return parsed.client_id;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function versionedStaticCredential(
  record: CredentialRecord,
  clientKey: string,
): CredentialRecord {
  const base = mcpRef(clientKey);
  return {
    ...record,
    ref: `${base}/static/${randomBytes(16).toString("hex")}`,
    meta: {
      ...record.meta,
      candidate_owner: "mcp-config-static",
      candidate_source: clientKey,
      candidate_expires_at: Date.now() / 1000 + 600,
    },
  };
}

function mcpRef(clientKey: string): string {
  return `mcp/${clientKey}`;
}

export class McpOAuthBridge {
  private readonly fetchFn: typeof fetch;
  private readonly sessions = new Map<string, OAuthSession>();
  private readonly attempts = new Map<string, OAuthAttempt>();

  constructor(opts: McpOAuthBridgeOpts = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private purge(nowMonotonic: number): void {
    for (const [state, session] of this.sessions) {
      if (nowMonotonic - session.createdAt > TTL_SECONDS) {
        this.sessions.delete(state);
      }
    }
    for (const [state, attempt] of this.attempts) {
      if (attempt.phase !== "pending" && nowMonotonic >= attempt.retainUntil) {
        this.attempts.delete(state);
      }
    }
  }

  private nowMonotonic(): number {
    return performance.now() / 1000;
  }

  async start(args: {
    service: McpConfigService;
    clientKey: string;
    agentId: string;
    workspaceDir: string;
    body: OAuthStartBody;
    redirectUri: string;
  }): Promise<{ auth_url: string; session_id: string }> {
    const { service, clientKey, body, redirectUri } = args;
    const card = service.loadCard(clientKey);
    const url = String(card.endpoint.url ?? "") || body.url || "";
    if (!url) {
      throw new McpHttpError(400, "OAuth MCP client must have a remote URL.");
    }
    try {
      service.credentialStore.cleanupCandidates({
        owner: OAUTH_CANDIDATE_OWNER,
        nowSeconds: Date.now() / 1000,
        referenced: service.cardStore.referencedCredentialRefs(),
      });
    } catch (exc) {
      console.warn(
        `Deferred MCP OAuth candidate cleanup for source ${clientKey}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
    const saved = service.savedOauthRecords(card);
    const existingPublic: Record<string, unknown> = saved.record?.public ?? {};
    let authorization = body.auth_endpoint || "";
    let token = body.token_endpoint || "";
    let registration: string | null = null;
    if (!authorization || !token) {
      const discovered = await discoverOAuthMetadata(this.fetchFn, url);
      authorization = discovered.authorizationEndpoint;
      token = discovered.tokenEndpoint;
      registration = discovered.registrationEndpoint;
    }
    let clientId = body.client_id || String(existingPublic.client_id ?? "");
    if (!clientId && registration) {
      clientId =
        (await dynamicRegister(this.fetchFn, registration, redirectUri)) ?? "";
    }
    const verifier = base64Url(randomBytes(32));
    const state = randomBytes(16).toString("hex");
    const scope = body.scope ?? "";
    const now = this.nowMonotonic();
    this.purge(now);
    this.sessions.set(state, {
      clientKey,
      agentId: args.agentId,
      workspaceDir: args.workspaceDir,
      verifier,
      clientId,
      authEndpoint: authorization,
      tokenEndpoint: token,
      redirectUri,
      scope,
      cardSnapshot: cloneCard(card),
      createdAt: now,
    });
    this.attempts.set(state, {
      phase: "pending",
      retainUntil: now + TTL_SECONDS,
      clientKey,
      agentId: args.agentId,
    });
    const params = new URLSearchParams({
      response_type: "code",
      redirect_uri: redirectUri,
      state,
      code_challenge: codeChallenge(verifier),
      code_challenge_method: "S256",
    });
    if (clientId) params.set("client_id", clientId);
    if (scope) params.set("scope", scope);
    const separator = authorization.includes("?") ? "&" : "?";
    return {
      auth_url: `${authorization}${separator}${params.toString()}`,
      session_id: state,
    };
  }

  async callback(args: {
    state?: string | null;
    code?: string | null;
    error?: string | null;
    errorDescription?: string | null;
    serviceFor: (agentId: string, workspaceDir: string) => McpConfigService;
  }): Promise<{ clientKey: string; agentId: string }> {
    const state = args.state ?? "";
    const now = this.nowMonotonic();
    this.purge(now);
    const attempt = state ? this.attempts.get(state) : undefined;
    try {
      if (!state) {
        throw new McpHttpError(
          400,
          args.errorDescription ||
            args.error ||
            "Missing 'code' or 'state' parameter.",
        );
      }
      const session = this.sessions.get(state);
      if (!session || now - session.createdAt > TTL_SECONDS) {
        throw new McpHttpError(
          400,
          "OAuth session expired or not found. Please try again.",
        );
      }
      if (attempt && attempt.phase !== "pending") {
        throw new McpHttpError(
          400,
          "OAuth session expired or not found. Please try again.",
        );
      }
      this.sessions.delete(state);
      if (args.error || !args.code) {
        throw new McpHttpError(
          400,
          args.errorDescription || args.error || "Missing code",
        );
      }
      const service = args.serviceFor(session.agentId, session.workspaceDir);
      const currentCard = service.loadCard(session.clientKey);
      const snapshotJson = JSON.stringify(session.cardSnapshot);
      if (JSON.stringify(currentCard) !== snapshotJson) {
        // Card equality in Python is by serialized mapping; key order in
        // the parsed objects can differ after a disk round-trip, so fall
        // back to the canonical compare via the service commit guard.
        if (!cardsCanonicallyEqual(currentCard, session.cardSnapshot)) {
          throw new McpHttpError(409, "OAuth source changed");
        }
      }
      const tokens = await this.exchangeCode(session, args.code);
      const saved = service.savedOauthRecords(currentCard);
      const record = versionedOAuthCredential(
        {
          ref: "",
          kind: "oauth2_auth_code",
          public: {
            ...(saved.record?.public ?? {}),
            client_id:
              session.clientId || String(saved.record?.public.client_id ?? ""),
            scope: tokens.scope ?? session.scope,
            expires_at: Date.now() / 1000 + Number(tokens.expires_in ?? 3600),
            token_endpoint: session.tokenEndpoint,
            auth_endpoint: session.authEndpoint,
          },
          secrets: {
            access_token: String(tokens.access_token),
            ...(tokens.refresh_token
              ? { refresh_token: String(tokens.refresh_token) }
              : {}),
          },
          meta: {},
        },
        session.clientKey,
      );
      const candidate = attachMcpOauthCredential(currentCard, record.ref);
      try {
        service.commit({
          card: candidate,
          record,
          expectedCard: currentCard,
          expectedCreds: {},
        });
      } catch (exc) {
        if (exc instanceof McpHttpError && exc.status === 409) {
          throw new McpHttpError(409, "OAuth source changed");
        }
        throw new McpHttpError(400, "OAuth credentials could not be saved");
      }
      if (attempt) {
        attempt.phase = "succeeded";
        attempt.retainUntil = this.nowMonotonic() + TTL_SECONDS;
      }
      return { clientKey: session.clientKey, agentId: session.agentId };
    } catch (exc) {
      if (attempt && attempt.phase === "pending") {
        attempt.phase = "failed";
        attempt.retainUntil = this.nowMonotonic() + TTL_SECONDS;
      }
      throw exc;
    }
  }

  private async exchangeCode(
    session: OAuthSession,
    code: string,
  ): Promise<Record<string, unknown>> {
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: session.redirectUri,
      code_verifier: session.verifier,
    });
    if (session.clientId) form.set("client_id", session.clientId);
    let response: Response;
    try {
      response = await this.fetchFn(session.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (exc) {
      throw new McpHttpError(
        400,
        exc instanceof Error ? exc.message : String(exc),
      );
    }
    if (response.status !== 200 && response.status !== 201) {
      const text = await response.text().catch(() => "");
      throw new McpHttpError(
        400,
        `Token exchange failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
      );
    }
    const tokens: unknown = await response.json().catch(() => null);
    if (!isRecord(tokens) || !tokens.access_token) {
      throw new McpHttpError(
        400,
        "Token response did not contain an access_token.",
      );
    }
    return tokens;
  }

  status(args: {
    service: McpConfigService;
    clientKey: string;
    agentId: string;
    sessionId?: string | null;
  }): Record<string, unknown> {
    const card = args.service.loadCard(args.clientKey);
    const saved = args.service.savedOauthRecords(card);
    const result: Record<string, unknown> = {
      authorized: false,
      expires_at: 0,
      scope: "",
    };
    const record = saved.record;
    if (record && record.secrets.access_token) {
      const expiry = Number(record.public.expires_at ?? 0);
      result.authorized = expiry <= 0 || expiry > Date.now() / 1000;
      result.expires_at = expiry;
      result.scope = String(record.public.scope ?? "");
    }
    if (saved.canRevoke) result.can_revoke = true;
    if (args.sessionId !== undefined && args.sessionId !== null) {
      this.purge(this.nowMonotonic());
      const attempt = this.attempts.get(args.sessionId);
      if (attempt) {
        if (
          attempt.agentId !== args.agentId ||
          attempt.clientKey !== args.clientKey
        ) {
          throw new McpHttpError(403, "OAuth session is unavailable");
        }
      }
      result.attempt_status = attempt ? attempt.phase : "expired";
    }
    return result;
  }

  revoke(args: { service: McpConfigService; clientKey: string }): {
    message: string;
  } {
    const { service, clientKey } = args;
    const card = service.loadCard(clientKey);
    const expected: Record<string, number | null> = {};
    const clearSecrets = service.oauthSecretsToClear(card, expected);
    const alias = mcpOauthAlias(card);
    let candidate = card;
    let remainder: CredentialRecord | null = null;
    if (alias === null) {
      const hasOAuthKind = Object.values(card.credentials).some(
        (ref) => ref.kind === "oauth2_auth_code",
      );
      if (hasOAuthKind) {
        throw new McpHttpError(409, "OAuth source has ambiguous bindings");
      }
    } else {
      const remainderAlias =
        STATIC_CREDENTIAL_ALIAS in card.credentials
          ? `static-${randomBytes(16).toString("hex")}`
          : STATIC_CREDENTIAL_ALIAS;
      candidate = detachMcpOauthCredential({
        card,
        alias,
        remainderAlias,
      });
      const fields = new Set<string>();
      for (const section of ["headers", "env"] as const) {
        const bindings = candidate.endpoint[section];
        if (!isRecord(bindings)) continue;
        for (const spec of Object.values(bindings)) {
          if (
            isRecord(spec) &&
            spec.credential === remainderAlias &&
            typeof spec.field === "string"
          ) {
            fields.add(spec.field);
          }
        }
      }
      if (fields.size > 0) {
        const boundRef = card.credentials[alias]?.ref ?? "";
        let boundRecord: CredentialRecord;
        try {
          const versioned = service.credentialStore.getVersioned(boundRef);
          boundRecord = versioned.record;
          if (
            (expected[boundRef] ?? versioned.revision) !== versioned.revision
          ) {
            throw new McpHttpError(409, "OAuth credential changed");
          }
          expected[boundRef] = versioned.revision;
        } catch (exc) {
          if (exc instanceof CredentialNotFoundError) {
            throw new McpHttpError(409, "OAuth credential is missing");
          }
          throw exc;
        }
        const secrets: Record<string, string> = {};
        for (const field of fields) {
          if (field in boundRecord.secrets) {
            secrets[field] = boundRecord.secrets[field] as string;
          }
        }
        remainder = versionedStaticCredential(
          { ref: "", kind: "static", public: {}, secrets, meta: {} },
          clientKey,
        );
        candidate = {
          ...candidate,
          credentials: {
            ...candidate.credentials,
            [remainderAlias]: { kind: remainder.kind, ref: remainder.ref },
          },
        };
      }
    }
    try {
      service.commit({
        card: candidate,
        record: remainder,
        expectedCard: card,
        expectedCreds: expected,
        clearSecrets,
      });
    } catch (exc) {
      if (exc instanceof McpHttpError && exc.status === 409) {
        throw new McpHttpError(
          409,
          "OAuth source changed or the credential is shared",
        );
      }
      if (exc instanceof McpHttpError && exc.status === 500) {
        throw new McpHttpError(
          500,
          "OAuth tokens could not be cleared; retry revoke",
        );
      }
      throw exc;
    }
    const now = this.nowMonotonic();
    for (const [state, attempt] of this.attempts) {
      if (
        attempt.phase === "pending" &&
        attempt.agentId === (args as { agentId?: string }).agentId &&
        attempt.clientKey === clientKey
      ) {
        attempt.phase = "failed";
        attempt.retainUntil = now + TTL_SECONDS;
        void state;
      }
    }
    return { message: "OAuth tokens cleared" };
  }
}

function cardsCanonicallyEqual(a: DriverCard, b: DriverCard): boolean {
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
