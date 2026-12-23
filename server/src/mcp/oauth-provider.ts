import {
  AuthorizationServerMismatchError,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { mcpOauthAlias } from "./card-builder.ts";
import type { CredentialStore } from "./stores.ts";
import type { CredentialRecord, DriverCard } from "./types.ts";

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

function redirectUriFor(card: DriverCard): string {
  const raw = typeof card.endpoint.url === "string" ? card.endpoint.url : "";
  try {
    return `${new URL(raw).origin}/api/mcp/oauth/callback`;
  } catch {
    return "http://localhost/api/mcp/oauth/callback";
  }
}

/** Runtime OAuth provider backed by the credential record attached to a card. */
export class CredentialOAuthProvider implements OAuthClientProvider {
  private verifier = "";

  constructor(
    private readonly card: DriverCard,
    private readonly store: CredentialStore,
    private readonly ref: string,
  ) {}

  get redirectUrl(): string {
    const record = this.read();
    return typeof record?.public.redirect_uri === "string" &&
      record.public.redirect_uri
      ? record.public.redirect_uri
      : redirectUriFor(this.card);
  }

  get clientMetadata(): OAuthClientMetadata {
    const record = this.read();
    const redirectUri =
      typeof record?.public.redirect_uri === "string" &&
      record.public.redirect_uri
        ? record.public.redirect_uri
        : redirectUriFor(this.card);
    const method =
      typeof record?.public.token_endpoint_auth_method === "string"
        ? record.public.token_endpoint_auth_method
        : record?.secrets.client_secret
          ? "client_secret_basic"
          : "none";
    return {
      redirect_uris: [redirectUri],
      client_name: "QwenPaw MCP Client",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
    };
  }

  private read(): CredentialRecord | null {
    return this.store.getOptional(this.ref);
  }

  private update(mutate: (record: CredentialRecord) => CredentialRecord): void {
    const current = this.read();
    if (!current || current.kind !== "oauth2_auth_code") return;
    this.store.put(mutate(current));
  }

  clientInformation(ctx?: {
    issuer: string;
  }): StoredOAuthClientInformation | undefined {
    const record = this.read();
    const clientId = record?.public.client_id;
    if (!record || typeof clientId !== "string" || !clientId) return undefined;
    const storedIssuer =
      typeof record.public.issuer === "string" ? record.public.issuer : "";
    if (ctx?.issuer && storedIssuer && !sameIssuer(storedIssuer, ctx.issuer)) {
      throw new AuthorizationServerMismatchError(storedIssuer, ctx.issuer);
    }
    const clientSecret = record.secrets.client_secret;
    return {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      ...(storedIssuer && ctx?.issuer && sameIssuer(storedIssuer, ctx.issuer)
        ? { issuer: ctx.issuer }
        : storedIssuer
          ? { issuer: storedIssuer }
          : {}),
    };
  }

  saveClientInformation(
    information: StoredOAuthClientInformation & Record<string, unknown>,
    ctx?: { issuer: string },
  ): void {
    this.update((record) => {
      const issuer =
        typeof information.issuer === "string"
          ? information.issuer
          : (ctx?.issuer ??
            (typeof record.public.issuer === "string"
              ? record.public.issuer
              : ""));
      const secrets = { ...record.secrets };
      if (typeof information.client_secret === "string") {
        secrets.client_secret = information.client_secret;
      }
      return {
        ...record,
        public: {
          ...record.public,
          client_id: information.client_id,
          ...(issuer ? { issuer } : {}),
        },
        secrets,
      };
    });
  }

  tokens(ctx?: { issuer: string }): StoredOAuthTokens | undefined {
    const record = this.read();
    if (!record) return undefined;
    const accessToken = record.secrets.access_token;
    if (!accessToken) return undefined;
    const storedIssuer =
      typeof record.public.issuer === "string" ? record.public.issuer : "";
    if (ctx?.issuer && storedIssuer && !sameIssuer(storedIssuer, ctx.issuer)) {
      return undefined;
    }
    const refreshToken = record.secrets.refresh_token;
    const expiresAt = Number(record.public.expires_at ?? 0);
    const expiresIn =
      Number.isFinite(expiresAt) && expiresAt > 0
        ? Math.max(0, Math.floor(expiresAt - Date.now() / 1000))
        : undefined;
    const tokenType =
      typeof record.public.token_type === "string" && record.public.token_type
        ? record.public.token_type
        : "Bearer";
    const scope =
      typeof record.public.scope === "string" && record.public.scope
        ? record.public.scope
        : undefined;
    return {
      access_token: accessToken,
      token_type: tokenType,
      ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      ...(scope ? { scope } : {}),
      ...(storedIssuer ? { issuer: storedIssuer } : {}),
    };
  }

  saveTokens(
    tokens: StoredOAuthTokens & { issuer?: string },
    ctx?: { issuer: string },
  ): void {
    this.update((record) => {
      const issuer =
        tokens.issuer ??
        ctx?.issuer ??
        (typeof record.public.issuer === "string" ? record.public.issuer : "");
      const seconds =
        typeof tokens.expires_in === "number" &&
        Number.isFinite(tokens.expires_in)
          ? tokens.expires_in
          : 3600;
      return {
        ...record,
        public: {
          ...record.public,
          token_type: tokens.token_type ?? "Bearer",
          expires_at: Date.now() / 1000 + seconds,
          ...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
          ...(issuer ? { issuer } : {}),
        },
        secrets: {
          ...record.secrets,
          access_token: tokens.access_token,
          ...(tokens.refresh_token !== undefined
            ? { refresh_token: tokens.refresh_token }
            : {}),
        },
      };
    });
  }

  redirectToAuthorization(): void {
    throw new Error(
      "MCP OAuth authorization is required. Open the MCP client settings to authorize again.",
    );
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.verifier = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error("No active MCP OAuth authorization");
    return this.verifier;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    const record = this.read();
    const raw = record?.public.discovery_state;
    if (!isRecord(raw) || typeof raw.authorizationServerUrl !== "string") {
      return undefined;
    }
    return structuredClone(raw) as unknown as OAuthDiscoveryState;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.update((record) => ({
      ...record,
      public: { ...record.public, discovery_state: structuredClone(state) },
    }));
  }

  invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): void {
    if (scope === "verifier") {
      this.verifier = "";
      return;
    }
    this.update((record) => {
      const secrets = { ...record.secrets };
      const publicData = { ...record.public };
      if (scope === "tokens" || scope === "all") {
        delete secrets.access_token;
        delete secrets.refresh_token;
        delete publicData.expires_at;
        delete publicData.scope;
      }
      if (scope === "client" || scope === "all") {
        delete secrets.client_secret;
        delete publicData.client_id;
        delete publicData.issuer;
      }
      if (scope === "discovery" || scope === "all") {
        delete publicData.discovery_state;
      }
      return { ...record, public: publicData, secrets };
    });
  }
}

export function createCredentialOAuthProvider(
  card: DriverCard,
  store: CredentialStore,
): OAuthClientProvider | null {
  const alias = mcpOauthAlias(card);
  if (!alias) return null;
  const ref = card.credentials[alias]?.ref;
  if (!ref) return null;
  const record = store.getOptional(ref);
  if (!record || record.kind !== "oauth2_auth_code") return null;
  return new CredentialOAuthProvider(card, store, ref);
}
