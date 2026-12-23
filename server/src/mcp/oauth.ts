// OAuth bridge: keeps the existing popup routes and credential-store CAS
// contract while delegating discovery, registration, PKCE, issuer binding,
// code exchange and refresh to the official MCP client SDK.
import { randomBytes } from "node:crypto";
import {
  AuthorizationServerMismatchError,
  IssuerMismatchError,
  auth,
  discoverOAuthServerInfo,
  extractResourceMetadataUrl,
  type AuthorizationServerMetadata,
  type OAuthClientInformationContext,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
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
import { cloneCard, type CredentialRecord, type DriverCard } from "./types";

export { McpHttpError };

const TTL_SECONDS = 600;
const OAUTH_CANDIDATE_OWNER = "mcp-oauth-attempt";

export type OAuthAttemptPhase = "pending" | "succeeded" | "failed" | "expired";

interface OAuthSession {
  clientKey: string;
  agentId: string;
  workspaceDir: string;
  mcpUrl: string;
  redirectUri: string;
  state: string;
  requestedScope: string;
  cardSnapshot: DriverCard;
  createdAt: number;
  discoveryState?: OAuthDiscoveryState;
  clientInformation?: StoredOAuthClientInformation;
  preexistingClient?: StoredOAuthClientInformation;
  explicitClientId: boolean;
  codeVerifier?: string;
  tokens?: StoredOAuthTokens & { issuer?: string };
  authorizationUrl?: string;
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

function sameIssuer(left: string, right: string): boolean {
  return (
    left === right ||
    (left.endsWith("/") && left.slice(0, -1) === right) ||
    (right.endsWith("/") && right.slice(0, -1) === left)
  );
}

function safeOAuthError(error: unknown): string {
  if (
    error instanceof IssuerMismatchError ||
    error instanceof AuthorizationServerMismatchError
  ) {
    return "OAuth issuer validation failed. Start authorization again from the MCP settings.";
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/issuer/i.test(message) && /mismatch|unexpected|invalid/i.test(message)) {
    return "OAuth issuer validation failed. Start authorization again from the MCP settings.";
  }
  return message || "OAuth authorization failed";
}

function versionedStaticCredential(
  record: CredentialRecord,
  clientKey: string,
): CredentialRecord {
  const base = `mcp/${clientKey}`;
  return {
    ...record,
    ref: `${base}/static/${randomBytes(16).toString("hex")}`,
    meta: {
      ...record.meta,
      candidate_owner: "mcp-config-static",
      candidate_source: clientKey,
      candidate_expires_at: Date.now() / 1000 + TTL_SECONDS,
    },
  };
}

function clientMetadataFor(
  redirectUri: string,
  hasSecret: boolean,
): OAuthClientMetadata {
  return {
    client_name: "QwenPaw MCP Client",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: hasSecret ? "client_secret_basic" : "none",
  };
}

function preexistingClient(
  service: McpConfigService,
  card: DriverCard,
  explicitClientId: string,
): { information?: StoredOAuthClientInformation; explicit: boolean } {
  const record = service.savedOauthRecords(card).record;
  if (!record) {
    return explicitClientId
      ? { information: { client_id: explicitClientId }, explicit: true }
      : { explicit: false };
  }
  const storedId =
    typeof record.public.client_id === "string" ? record.public.client_id : "";
  const clientId = explicitClientId || storedId;
  if (!clientId) return { explicit: Boolean(explicitClientId) };
  const clientSecret = record.secrets.client_secret;
  const issuer =
    typeof record.public.issuer === "string" ? record.public.issuer : "";
  return {
    explicit: Boolean(explicitClientId),
    information: {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      ...(!explicitClientId && issuer ? { issuer } : {}),
    },
  };
}

function manualMetadata(
  authEndpoint: string,
  tokenEndpoint: string,
): AuthorizationServerMetadata {
  const authorizationEndpoint = new URL(authEndpoint).toString();
  const token = new URL(tokenEndpoint).toString();
  const issuer = new URL(authorizationEndpoint).origin;
  return {
    issuer,
    authorization_endpoint: authorizationEndpoint,
    token_endpoint: token,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
  } as AuthorizationServerMetadata;
}

async function initialDiscoveryState(
  url: string,
  body: OAuthStartBody,
  fetchFn: typeof fetch,
): Promise<OAuthDiscoveryState> {
  const authEndpoint = body.auth_endpoint?.trim() ?? "";
  const tokenEndpoint = body.token_endpoint?.trim() ?? "";
  if (authEndpoint && tokenEndpoint) {
    const metadata = manualMetadata(authEndpoint, tokenEndpoint);
    return {
      authorizationServerUrl: metadata.issuer,
      authorizationServerMetadata: metadata,
    };
  }
  let resourceMetadataUrl: URL | undefined;
  try {
    const response = await fetchFn(url, {
      headers: { accept: "application/json, text/event-stream" },
      signal: AbortSignal.timeout(10_000),
    });
    resourceMetadataUrl = extractResourceMetadataUrl(response);
    await response.body?.cancel().catch(() => undefined);
  } catch {
    // Fall through to RFC 9728 well-known discovery.
  }
  const info = await discoverOAuthServerInfo(url, {
    fetchFn,
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
  });
  if (!info.authorizationServerMetadata) {
    throw new McpHttpError(
      400,
      "Could not discover OAuth authorization server metadata. Provide both auth_endpoint and token_endpoint manually.",
    );
  }
  const metadata: AuthorizationServerMetadata = {
    ...info.authorizationServerMetadata,
    ...(authEndpoint ? { authorization_endpoint: authEndpoint } : {}),
    ...(tokenEndpoint ? { token_endpoint: tokenEndpoint } : {}),
  };
  return {
    authorizationServerUrl: info.authorizationServerUrl,
    ...(info.resourceMetadata
      ? { resourceMetadata: info.resourceMetadata }
      : {}),
    authorizationServerMetadata: metadata,
  };
}

class BridgeOAuthProvider implements OAuthClientProvider {
  constructor(private readonly session: OAuthSession) {}

  get redirectUrl(): string {
    return this.session.redirectUri;
  }

  get clientMetadata(): OAuthClientMetadata {
    const hasSecret = Boolean(
      this.session.clientInformation?.client_secret ||
      this.session.preexistingClient?.client_secret,
    );
    return clientMetadataFor(this.session.redirectUri, hasSecret);
  }

  state(): string {
    return this.session.state;
  }

  clientInformation(
    ctx?: OAuthClientInformationContext,
  ): StoredOAuthClientInformation | undefined {
    const existing =
      this.session.clientInformation ?? this.session.preexistingClient;
    if (!existing) return undefined;
    if (
      !this.session.explicitClientId &&
      ctx?.issuer &&
      existing.issuer &&
      !sameIssuer(existing.issuer, ctx.issuer)
    ) {
      throw new AuthorizationServerMismatchError(existing.issuer, ctx.issuer);
    }
    const bound = {
      ...existing,
      ...(ctx?.issuer && (!existing.issuer || this.session.explicitClientId)
        ? { issuer: ctx.issuer }
        : {}),
    };
    this.session.clientInformation = bound;
    return bound;
  }

  saveClientInformation(
    information: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): void {
    this.session.clientInformation = {
      ...information,
      ...(information.issuer || !ctx?.issuer ? {} : { issuer: ctx.issuer }),
    };
  }

  tokens(): undefined {
    return undefined;
  }

  saveTokens(
    tokens: StoredOAuthTokens,
    ctx?: OAuthClientInformationContext,
  ): void {
    this.session.tokens = {
      ...tokens,
      ...(ctx?.issuer ? { issuer: ctx.issuer } : {}),
    };
  }

  redirectToAuthorization(url: URL): void {
    this.session.authorizationUrl = url.toString();
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.session.codeVerifier = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.session.codeVerifier) {
      throw new Error("OAuth authorization session has no code verifier");
    }
    return this.session.codeVerifier;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.session.discoveryState;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.session.discoveryState = state;
  }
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
    const state = randomBytes(16).toString("hex");
    const prior = preexistingClient(
      service,
      card,
      body.client_id?.trim() ?? "",
    );
    const session: OAuthSession = {
      clientKey,
      agentId: args.agentId,
      workspaceDir: args.workspaceDir,
      mcpUrl: url,
      redirectUri,
      state,
      requestedScope: body.scope ?? "",
      cardSnapshot: cloneCard(card),
      createdAt: this.nowMonotonic(),
      ...(prior.information ? { preexistingClient: prior.information } : {}),
      explicitClientId: prior.explicit,
    };
    try {
      session.discoveryState = await initialDiscoveryState(
        url,
        body,
        this.fetchFn,
      );
      const provider = new BridgeOAuthProvider(session);
      const result = await auth(provider, {
        serverUrl: url,
        ...(session.requestedScope ? { scope: session.requestedScope } : {}),
        fetchFn: this.fetchFn,
      });
      if (result !== "REDIRECT" || !session.authorizationUrl) {
        throw new McpHttpError(
          400,
          "OAuth server did not provide an authorization URL.",
        );
      }
    } catch (exc) {
      if (exc instanceof McpHttpError) throw exc;
      throw new McpHttpError(400, safeOAuthError(exc));
    }
    const now = this.nowMonotonic();
    this.purge(now);
    this.sessions.set(state, session);
    this.attempts.set(state, {
      phase: "pending",
      retainUntil: now + TTL_SECONDS,
      clientKey,
      agentId: args.agentId,
    });
    return {
      auth_url: session.authorizationUrl!,
      session_id: state,
    };
  }

  async callback(args: {
    state?: string | null;
    code?: string | null;
    error?: string | null;
    errorDescription?: string | null;
    iss?: string | null;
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
      if (!cardsCanonicallyEqual(currentCard, session.cardSnapshot)) {
        throw new McpHttpError(409, "OAuth source changed");
      }
      const provider = new BridgeOAuthProvider(session);
      try {
        const result = await auth(provider, {
          serverUrl: session.mcpUrl,
          authorizationCode: args.code,
          ...(args.iss !== null && args.iss !== undefined
            ? { iss: args.iss }
            : {}),
          fetchFn: this.fetchFn,
        });
        if (result !== "AUTHORIZED") {
          throw new McpHttpError(400, "OAuth token exchange did not complete.");
        }
      } catch (exc) {
        if (exc instanceof McpHttpError) throw exc;
        throw new McpHttpError(400, safeOAuthError(exc));
      }
      const tokens = session.tokens;
      if (!tokens?.access_token) {
        throw new McpHttpError(
          400,
          "Token response did not contain an access_token.",
        );
      }
      const discovery = session.discoveryState;
      const metadata = discovery?.authorizationServerMetadata;
      const clientInfo = session.clientInformation;
      const saved = service.savedOauthRecords(currentCard);
      const issuer =
        tokens.issuer ??
        metadata?.issuer ??
        discovery?.authorizationServerUrl ??
        "";
      const authEndpoint =
        metadata?.authorization_endpoint ??
        (typeof saved.record?.public.auth_endpoint === "string"
          ? saved.record.public.auth_endpoint
          : "");
      const tokenEndpoint =
        metadata?.token_endpoint ??
        (typeof saved.record?.public.token_endpoint === "string"
          ? saved.record.public.token_endpoint
          : "");
      const expiresIn =
        typeof tokens.expires_in === "number" &&
        Number.isFinite(tokens.expires_in) &&
        tokens.expires_in > 0
          ? tokens.expires_in
          : 3600;
      const record = versionedOAuthCredential(
        {
          ref: "",
          kind: "oauth2_auth_code",
          public: {
            ...(saved.record?.public ?? {}),
            client_id:
              clientInfo?.client_id ?? saved.record?.public.client_id ?? "",
            scope: tokens.scope ?? session.requestedScope,
            expires_at: Date.now() / 1000 + expiresIn,
            token_type: tokens.token_type ?? "Bearer",
            token_endpoint: tokenEndpoint,
            auth_endpoint: authEndpoint,
            issuer,
            redirect_uri: session.redirectUri,
            token_endpoint_auth_method: clientInfo?.client_secret
              ? "client_secret_basic"
              : "none",
            ...(discovery
              ? { discovery_state: structuredClone(discovery) }
              : {}),
          },
          secrets: {
            access_token: tokens.access_token,
            ...(tokens.refresh_token !== undefined
              ? { refresh_token: tokens.refresh_token }
              : {}),
            ...(clientInfo?.client_secret
              ? { client_secret: clientInfo.client_secret }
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
    for (const attempt of this.attempts.values()) {
      if (attempt.phase === "pending" && attempt.clientKey === clientKey) {
        attempt.phase = "failed";
        attempt.retainUntil = now + TTL_SECONDS;
      }
    }
    return { message: "OAuth tokens cleared" };
  }
}

function cardsCanonicallyEqual(left: DriverCard, right: DriverCard): boolean {
  return canonical(left) === canonical(right);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
