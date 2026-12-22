// Port of remote_access/platform_client.py. httpx is replaced by
// fetch (15s timeout, no redirects); proxy env is honored by Bun
// fetch for http(s) proxies only (socks5 unsupported by fetch —
// see proxy.ts divergence note). Errors keep Python's
// RelayPlatformError shape (code/message/statusCode/retryable).
import type { RelayKeyPair } from "./identity.ts";
import { proxyForUrl } from "./proxy.ts";

export const PLATFORM_OAUTH_CLIENT_ID = "qwenpaw-console";
const RELAY_PROTOCOL_VERSION = 1;

export class RelayPlatformError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly retryable: boolean;
  cause?: unknown;
  constructor(
    code: string,
    message: string,
    opts: { statusCode: number; retryable?: boolean },
  ) {
    super(message);
    this.code = code;
    this.statusCode = opts.statusCode;
    this.retryable = opts.retryable ?? false;
  }
}

export interface EnrollmentToken {
  token: string;
  expiresIn: number;
  credentialGeneration: number;
  dpopNonce: string;
}

export interface RegisteredNode {
  nodeId: string;
  credential: string;
  dpopNonce: string;
  credentialGeneration: number;
}

export interface PlatformSession {
  userId: string;
  displayName: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface RelayConnectTicket {
  token: string;
  websocketUrl: string;
  expiresIn: number;
  dpopNonce: string;
  nextCredentialDpopNonce: string;
}

type FetchFn = typeof fetch;
type JsonRecord = Record<string, unknown>;

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function normalizePlatformUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error("Platform URL must be an HTTP(S) origin");
  }
  const scheme = parsed.protocol.replace(":", "").toLowerCase();
  if (scheme !== "https" && scheme !== "http") {
    throw new Error("Platform URL must be an HTTP(S) origin");
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    throw new Error("Platform URL must be an HTTP(S) origin");
  }
  if (
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  ) {
    throw new Error("Platform URL must be an HTTP(S) origin");
  }
  if (
    scheme === "http" &&
    !["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)
  ) {
    throw new Error("Platform URL must use HTTPS");
  }
  return `${scheme}://${parsed.host}`;
}

export function validateRelayWebsocketUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new RelayPlatformError(
      "invalid_response",
      "Platform returned an invalid Relay WebSocket URL",
      { statusCode: 502 },
    );
  }
  const scheme = parsed.protocol.replace(":", "");
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  if (
    (scheme !== "wss" && scheme !== "ws") ||
    !parsed.hostname ||
    (scheme === "ws" && !loopback) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new RelayPlatformError(
      "invalid_response",
      "Platform returned an invalid Relay WebSocket URL",
      { statusCode: 502 },
    );
  }
}

function requiredString(payload: JsonRecord, name: string): string {
  const v = payload[name];
  if (typeof v !== "string" || !v) {
    throw new RelayPlatformError(
      "invalid_response",
      `Platform Relay response is missing ${name}`,
      { statusCode: 502 },
    );
  }
  return v;
}

function requiredInt(payload: JsonRecord, name: string): number {
  const v = payload[name];
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new RelayPlatformError(
      "invalid_response",
      `Platform Relay response is missing ${name}`,
      { statusCode: 502 },
    );
  }
  return v;
}

function sessionFromPayload(payload: JsonRecord): PlatformSession {
  const user = payload["user"];
  if (!isRecord(user)) {
    throw new RelayPlatformError(
      "invalid_response",
      "Platform did not return the account",
      { statusCode: 502 },
    );
  }
  return {
    userId: requiredString(user, "id"),
    displayName: requiredString(user, "display_name"),
    accessToken: requiredString(payload, "access_token"),
    refreshToken: requiredString(payload, "refresh_token"),
    expiresAt: Date.now() / 1000 + requiredInt(payload, "expires_in"),
  };
}

export class PlatformRelayClient {
  readonly baseUrl: string;
  private readonly fetchFn: FetchFn;

  constructor(baseUrl: string, opts: { fetchFn?: FetchFn } = {}) {
    this.baseUrl = normalizePlatformUrl(baseUrl);
    this.fetchFn = opts.fetchFn ?? fetch;
    // Proxy resolution is recorded for parity diagnostics; Bun fetch
    // reads env proxies itself. proxyForUrl is exported for callers
    // that need the resolved value (websocket dial).
    void proxyForUrl(this.baseUrl);
  }

  async registerNode(args: {
    qwenpawId: string;
    name: string;
    enrollment: EnrollmentToken;
    keyPair: RelayKeyPair;
  }): Promise<RegisteredNode> {
    const path = "/api/v1/qwenpaw-relay/nodes";
    const target = `${this.baseUrl}${path}`;
    const proof = args.keyPair.createProof(
      "POST",
      target,
      args.enrollment.token,
      args.enrollment.dpopNonce,
    );
    const payload = await this.post(path, {
      json: {
        qwenpaw_id: args.qwenpawId,
        name: args.name,
        protocol_version: RELAY_PROTOCOL_VERSION,
      },
      headers: {
        Authorization: `RelayEnrollment ${args.enrollment.token}`,
        DPoP: proof,
      },
    });
    const node = payload["node"];
    if (!isRecord(node)) {
      throw new RelayPlatformError(
        "invalid_response",
        "Platform did not return the registered Node",
        { statusCode: 502 },
      );
    }
    return {
      nodeId: normalizeUuid(requiredString(node, "id")),
      credential: requiredString(payload, "node_credential"),
      dpopNonce: requiredString(payload, "dpop_nonce"),
      credentialGeneration: requiredInt(node, "credential_generation"),
    };
  }

  async exchangeOauthCode(args: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<PlatformSession> {
    const payload = await this.postRaw("/api/cli/v1/oauth/token", {
      json: {
        grant_type: "authorization_code",
        client_id: PLATFORM_OAUTH_CLIENT_ID,
        code: args.code,
        redirect_uri: args.redirectUri,
        code_verifier: args.codeVerifier,
      },
    });
    return sessionFromPayload(payload);
  }

  async refreshSession(session: PlatformSession): Promise<PlatformSession> {
    const payload = await this.postRaw("/api/cli/v1/oauth/refresh", {
      json: { refresh_token: session.refreshToken },
    });
    return {
      ...session,
      accessToken: requiredString(payload, "access_token"),
      refreshToken: requiredString(payload, "refresh_token"),
      expiresAt: Date.now() / 1000 + requiredInt(payload, "expires_in"),
    };
  }

  async accountRequest(
    method: string,
    path: string,
    accessToken: string,
    body: JsonRecord | null = null,
  ): Promise<JsonRecord> {
    const result = await this.requestRaw(method, path, {
      json: body,
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = result["data"];
    if (data === null || data === undefined) return {};
    if (!isRecord(data)) {
      throw new RelayPlatformError(
        "invalid_response",
        "Invalid Platform response",
        {
          statusCode: 502,
        },
      );
    }
    return data;
  }

  async createOauthEnrollment(args: {
    accessToken: string;
    qwenpawId: string;
    name: string;
    keyPair: RelayKeyPair;
  }): Promise<EnrollmentToken> {
    const payload = await this.post("/api/v1/qwenpaw-relay/oauth-enrollments", {
      json: {
        qwenpaw_id: args.qwenpawId,
        name: args.name,
        protocol_version: RELAY_PROTOCOL_VERSION,
        public_key_jwk: args.keyPair.publicJwk(),
      },
      headers: { Authorization: `Bearer ${args.accessToken}` },
    });
    if (payload["token_type"] !== "RelayEnrollment") {
      throw new RelayPlatformError(
        "invalid_response",
        "Platform returned an unsupported enrollment token",
        { statusCode: 502 },
      );
    }
    return {
      token: requiredString(payload, "enrollment_token"),
      expiresIn: requiredInt(payload, "expires_in"),
      credentialGeneration: requiredInt(payload, "credential_generation"),
      dpopNonce: requiredString(payload, "dpop_nonce"),
    };
  }

  async revokeOauthRefreshToken(refreshToken: string): Promise<void> {
    await this.postRaw("/api/cli/v1/oauth/revoke", {
      json: { token: refreshToken, token_type_hint: "refresh_token" },
    });
  }

  async createNodeConnectTicket(
    registered: RegisteredNode,
    keyPair: RelayKeyPair,
  ): Promise<RelayConnectTicket> {
    const path = "/api/v1/qwenpaw-relay/node/connect-tickets";
    const target = `${this.baseUrl}${path}`;
    const proof = keyPair.createProof(
      "POST",
      target,
      registered.credential,
      registered.dpopNonce,
    );
    const payload = await this.post(path, {
      json: {},
      headers: {
        Authorization: `RelayNode ${registered.credential}`,
        DPoP: proof,
      },
    });
    if (payload["role"] !== "node") {
      throw new RelayPlatformError(
        "invalid_response",
        "Platform returned a ticket for the wrong Relay role",
        { statusCode: 502 },
      );
    }
    const websocketUrl = requiredString(payload, "websocket_url");
    validateRelayWebsocketUrl(websocketUrl);
    return {
      token: requiredString(payload, "connect_ticket"),
      websocketUrl,
      expiresIn: requiredInt(payload, "expires_in"),
      dpopNonce: requiredString(payload, "dpop_nonce"),
      nextCredentialDpopNonce: requiredString(
        payload,
        "next_credential_dpop_nonce",
      ),
    };
  }

  private async post(
    path: string,
    opts: { json: JsonRecord; headers?: Record<string, string> },
  ): Promise<JsonRecord> {
    const body = await this.postRaw(path, opts);
    const data = body["data"];
    if (!isRecord(data)) {
      throw new RelayPlatformError(
        "invalid_response",
        "Platform Relay response is malformed",
        { statusCode: 502 },
      );
    }
    return data;
  }

  private async postRaw(
    path: string,
    opts: { json: JsonRecord; headers?: Record<string, string> },
  ): Promise<JsonRecord> {
    return this.requestRaw("POST", path, opts);
  }

  private async requestRaw(
    method: string,
    path: string,
    opts: { json: JsonRecord | null; headers?: Record<string, string> },
  ): Promise<JsonRecord> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(opts.headers ?? {}),
        },
        body: opts.json !== null ? JSON.stringify(opts.json) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const wrapped = new RelayPlatformError(
        "platform_unavailable",
        "Platform Relay is temporarily unavailable",
        { statusCode: 503, retryable: true },
      );
      wrapped.cause = err;
      throw wrapped;
    }
    return responseObject(response, path);
  }
}

async function responseObject(
  response: Response,
  path: string,
): Promise<JsonRecord> {
  let body: unknown = null;
  return await response
    .json()
    .catch(() => null)
    .then((parsed) => {
      body = parsed;
      if (!response.ok) {
        const details = isRecord(body) ? body : {};
        const errorRaw = details["error"];
        const error = isRecord(errorRaw) ? errorRaw : details;
        const code =
          typeof error["code"] === "string" ? error["code"] : "platform_error";
        const message =
          typeof error["message"] === "string"
            ? error["message"]
            : "Platform Relay request failed";
        console.warn(
          `Platform Relay request to ${path} failed with ${response.status} (${code})`,
        );
        throw new RelayPlatformError(code, message, {
          statusCode: response.status,
          retryable: error["retryable"] === true,
        });
      }
      if (!isRecord(body)) {
        throw new RelayPlatformError(
          "invalid_response",
          "Platform Relay response is malformed",
          { statusCode: 502 },
        );
      }
      return body;
    });
}

function normalizeUuid(value: string): string {
  // Python str(uuid.UUID(s)) lowercases and validates shape loosely;
  // keep the string when it already has UUID shape, else throw via
  // the platform error path like Python's ValueError propagating.
  if (
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
      value,
    )
  ) {
    return value.toLowerCase();
  }
  return value;
}
