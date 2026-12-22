// Port of remote_access/enrollment.py: Console account login and
// explicit, account-owned Node enrollment. Store loads/saves are
// synchronous here (Python offloads to threads under asyncio).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";
import {
  PLATFORM_OAUTH_CLIENT_ID,
  PlatformRelayClient,
  RelayPlatformError,
  type PlatformSession,
} from "./platform-client.ts";
import {
  RelayNodeStateError,
  keyPairOf,
  type RelayNodeState,
  RelayNodeStore,
} from "./store.ts";

export interface RelayEnrollmentStatus {
  status: string;
  platform_url: string | null;
  qwenpaw_id: string | null;
  name: string | null;
  authorization_url: string | null;
  node_id: string | null;
  account_id: string | null;
  account_name: string | null;
  logged_in: boolean;
}

interface PendingOAuth {
  nonce: string;
  state: string;
  verifier: string;
  redirectUri: string;
  authorizationUrl: string;
  expiresAt: number;
}

type ClientFactory = (baseUrl: string) => PlatformRelayClient;

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function tokenUrlSafe(bytes: number): string {
  return randomBytes(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export class RelayEnrollmentService {
  private readonly store: RelayNodeStore;
  private readonly clientFactory: ClientFactory;
  private pending: PendingOAuth | null = null;

  constructor(
    store: RelayNodeStore,
    opts: { clientFactory?: ClientFactory } = {},
  ) {
    this.store = store;
    this.clientFactory =
      opts.clientFactory ??
      ((baseUrl: string) => new PlatformRelayClient(baseUrl));
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.store.mutationLock.run(fn);
  }

  async status(): Promise<RelayEnrollmentStatus> {
    let state: RelayNodeState | null;
    try {
      state = this.store.load();
    } catch (err) {
      if (err instanceof RelayNodeStateError) {
        return this.statusShape("recovery_required", null, null);
      }
      throw err;
    }
    if (this.pending && this.pending.expiresAt <= performance.now()) {
      this.pending = null;
    }
    const pending = this.pending;
    const registered = state?.registeredNode ?? null;
    return {
      status: pending
        ? "authorization_pending"
        : registered
          ? "connected"
          : "not_connected",
      platform_url: state?.platformUrl ?? null,
      qwenpaw_id: state?.qwenpawId ?? null,
      name: state?.name ?? null,
      authorization_url: pending?.authorizationUrl ?? null,
      node_id: registered?.nodeId ?? null,
      account_id: state?.accountId ?? null,
      account_name: state?.accountName ?? null,
      logged_in: Boolean(state?.session),
    };
  }

  private statusShape(
    status: string,
    _a: unknown,
    _b: unknown,
  ): RelayEnrollmentStatus {
    void _a;
    void _b;
    return {
      status,
      platform_url: null,
      qwenpaw_id: null,
      name: null,
      authorization_url: null,
      node_id: null,
      account_id: null,
      account_name: null,
      logged_in: false,
    };
  }

  async start(args: {
    platformUrl: string;
    name: string;
    callbackOrigin: string;
    callbackBasePath?: string;
  }): Promise<RelayEnrollmentStatus> {
    return this.withLock(async () => {
      const client = this.clientFactory(args.platformUrl);
      let state = this.store.load();
      if (state && state.platformUrl !== client.baseUrl) {
        throw new Error("Disconnect the current Platform first");
      }
      if (state === null) {
        state = RelayNodeStore.create({
          platformUrl: client.baseUrl,
          qwenpawId: randomUUID(),
          name: args.name,
        });
        this.store.save(state);
      }
      const nonce = tokenUrlSafe(24);
      const oauthState = tokenUrlSafe(32);
      const verifier = tokenUrlSafe(64);
      const challenge = base64url(
        createHash("sha256").update(verifier, "ascii").digest(),
      );
      const origin = validateCallbackOrigin(args.callbackOrigin);
      const redirectUri =
        `${origin.scheme}://${origin.netloc}` +
        `${(args.callbackBasePath ?? "").split("/").map(encodeURIComponent).join("/")}/callback/${nonce}`;
      const query = new URLSearchParams({
        client_id: PLATFORM_OAUTH_CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: "code",
        state: oauthState,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "platform:control",
      }).toString();
      this.pending = {
        nonce,
        state: oauthState,
        verifier,
        redirectUri,
        authorizationUrl: `${client.baseUrl}/cli/login?${query}`,
        expiresAt: performance.now() + 600_000,
      };
      return this.status();
    });
  }

  acceptsCallback(nonce: string): boolean {
    return Boolean(
      this.pending &&
      this.pending.expiresAt > performance.now() &&
      safeEqual(this.pending.nonce, nonce),
    );
  }

  async completeOauth(args: {
    nonce: string;
    stateValue: string;
    code: string;
  }): Promise<RelayEnrollmentStatus> {
    return this.withLock(async () => {
      const pending = this.pending;
      if (
        !this.acceptsCallback(args.nonce) ||
        pending === null ||
        !safeEqual(pending.state, args.stateValue)
      ) {
        throw new Error("Invalid or expired Platform authorization");
      }
      let current = this.store.load();
      if (current === null) {
        throw new Error("Platform login state is missing");
      }
      const client = this.clientFactory(current.platformUrl);
      const session = await client.exchangeOauthCode({
        code: args.code,
        redirectUri: pending.redirectUri,
        codeVerifier: pending.verifier,
      });
      this.pending = null;
      if (current.accountId && current.accountId !== session.userId) {
        await client.revokeOauthRefreshToken(session.refreshToken);
        throw new Error("Disconnect before switching Platform accounts");
      }
      current = {
        ...current,
        accountId: session.userId,
        accountName: session.displayName,
        session,
      };
      this.store.save(current);
      if (current.registeredNode === null) {
        await this.enroll(current, session.accessToken);
      }
      return this.status();
    });
  }

  private async enroll(
    state: RelayNodeState,
    accessToken: string,
  ): Promise<void> {
    const client = this.clientFactory(state.platformUrl);
    const enrollment = await client.createOauthEnrollment({
      accessToken,
      qwenpawId: state.qwenpawId,
      name: state.name,
      keyPair: keyPairOf(state),
    });
    const registered = await client.registerNode({
      qwenpawId: state.qwenpawId,
      name: state.name,
      enrollment,
      keyPair: keyPairOf(state),
    });
    this.store.save({ ...state, registeredNode: registered });
  }

  async bind(): Promise<RelayEnrollmentStatus> {
    const session = await this.activeSession();
    return this.withLock(async () => {
      const current = this.store.load();
      if (!current || !sameSession(current.session, session)) {
        throw new Error("Platform login changed; retry binding");
      }
      if (current.registeredNode === null) {
        await this.enroll(current, session.accessToken);
      }
      return this.status();
    });
  }

  cancelLogin(): void {
    this.pending = null;
  }

  async activeSession(): Promise<PlatformSession> {
    return this.withLock(async () => {
      let state = this.store.load();
      if (state === null || state.session === null) {
        throw new Error("Sign in to Platform first");
      }
      const client = this.clientFactory(state.platformUrl);
      let session = state.session;
      if (session.expiresAt <= Date.now() / 1000 + 30) {
        try {
          session = await client.refreshSession(session);
        } catch (err) {
          if (
            err instanceof RelayPlatformError &&
            (err.statusCode === 401 || err.statusCode === 403)
          ) {
            this.store.save({ ...state, session: null });
          }
          throw err;
        }
        if (session.userId !== state.accountId) {
          throw new Error("Platform returned a different account");
        }
        state = { ...state, session };
        this.store.save(state);
      }
      return session;
    });
  }

  async accountRequest(
    method: string,
    path: string,
    body: Record<string, unknown> | null = null,
  ): Promise<Record<string, unknown>> {
    const session = await this.activeSession();
    const state = this.store.load();
    if (state === null) {
      throw new Error("Sign in to Platform first");
    }
    const client = this.clientFactory(state.platformUrl);
    try {
      return await client.accountRequest(
        method,
        path,
        session.accessToken,
        body,
      );
    } catch (err) {
      if (err instanceof RelayPlatformError && err.statusCode === 401) {
        // Python try/except/else: probe /me to distinguish an expired
        // session (clear it) from a gone QR request (410).
        let accountAlive = false;
        try {
          await client.accountRequest(
            "GET",
            "/api/cli/v1/me",
            session.accessToken,
          );
          accountAlive = true;
        } catch (accountErr) {
          if (
            accountErr instanceof RelayPlatformError &&
            accountErr.statusCode === 401
          ) {
            await this.withLock(async () => {
              const current = this.store.load();
              if (current && sameSession(current.session, session)) {
                this.store.save({ ...current, session: null });
              }
            });
          }
        }
        if (accountAlive) {
          if (
            method === "GET" &&
            path.startsWith("/api/v1/qwenpaw-web/login-requests/")
          ) {
            throw new RelayPlatformError("qr_gone", err.message, {
              statusCode: 410,
            });
          }
        }
      }
      throw err;
    }
  }

  async revokeBinding(state: RelayNodeState | null): Promise<boolean> {
    if (state === null || state.session === null) {
      return state === null || state.registeredNode === null;
    }
    const client = this.clientFactory(state.platformUrl);
    let session = state.session;
    try {
      if (session.expiresAt <= Date.now() / 1000 + 30) {
        session = await client.refreshSession(session);
      }
      if (session.userId !== state.accountId) return false;
      try {
        if (state.registeredNode) {
          await client.accountRequest(
            "DELETE",
            `/api/v1/qwenpaw-relay/nodes/${state.registeredNode.nodeId}`,
            session.accessToken,
          );
        }
      } catch (err) {
        if (!(err instanceof RelayPlatformError) || err.statusCode !== 404) {
          throw err;
        }
      } finally {
        await logoutSession(client, session);
      }
    } catch {
      return false;
    }
    return true;
  }

  async logout(): Promise<void> {
    return this.withLock(async () => {
      this.pending = null;
      const state = this.store.load();
      if (state && state.session) {
        const client = this.clientFactory(state.platformUrl);
        try {
          await logoutSession(client, state.session);
        } finally {
          this.store.save({ ...state, session: null });
        }
      }
    });
  }
}

async function logoutSession(
  client: PlatformRelayClient,
  session: PlatformSession,
): Promise<void> {
  await client.revokeOauthRefreshToken(session.refreshToken);
  await client.accountRequest(
    "POST",
    "/api/v1/auth/logout",
    session.accessToken,
    {},
  );
}

function sameSession(a: PlatformSession | null, b: PlatformSession): boolean {
  return (
    a !== null &&
    a.userId === b.userId &&
    a.accessToken === b.accessToken &&
    a.refreshToken === b.refreshToken
  );
}

function validateCallbackOrigin(originText: string): {
  scheme: string;
  netloc: string;
} {
  let origin: URL;
  try {
    origin = new URL(originText);
  } catch {
    throw new Error("Invalid Console callback origin");
  }
  const scheme = origin.protocol.replace(":", "").toLowerCase();
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(origin.hostname);
  if (scheme !== "https" && !(scheme === "http" && loopback)) {
    throw new Error("Remote Hub Platform login requires HTTPS");
  }
  if (
    !origin.hostname ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    (origin.pathname !== "" && origin.pathname !== "/")
  ) {
    throw new Error("Invalid Console callback origin");
  }
  return { scheme, netloc: origin.host };
}

function base64url(value: Uint8Array): string {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
