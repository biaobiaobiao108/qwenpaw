import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import { RelayEnrollmentService } from "./enrollment.ts";
import {
  RelayPlatformError,
  type PlatformRelayClient,
  type PlatformSession,
} from "./platform-client.ts";
import { RelayNodeStore } from "./store.ts";

const SESSION: PlatformSession = {
  userId: "u1",
  displayName: "User One",
  accessToken: "access-1",
  refreshToken: "refresh-1",
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

interface FakeClient {
  baseUrl: string;
  revokedTokens: string[];
  session: PlatformSession;
  refreshError: RelayPlatformError | null;
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-relay-enroll-"));
  const secrets = new SecretStore(dir, { QWENPAW_DISABLE_KEYRING: "1" });
  const store = new RelayNodeStore(join(dir, "platform-node.json"), secrets);
  const fake: FakeClient = {
    baseUrl: "https://platform.example.com",
    revokedTokens: [],
    session: SESSION,
    refreshError: null,
  };
  const client = {
    baseUrl: fake.baseUrl,
    exchangeOauthCode: async () => fake.session,
    revokeOauthRefreshToken: async (token: string) => {
      fake.revokedTokens.push(token);
    },
    createOauthEnrollment: async () => ({
      token: "enroll-token",
      expiresIn: 600,
      credentialGeneration: 1,
      dpopNonce: "nonce-1",
    }),
    registerNode: async () => ({
      nodeId: "11111111-2222-3333-4444-555555555555",
      credential: "node-cred",
      dpopNonce: "nonce-2",
      credentialGeneration: 1,
    }),
    refreshSession: async () => {
      if (fake.refreshError) throw fake.refreshError;
      return fake.session;
    },
    accountRequest: async () => ({ ok: true }),
  } as unknown as PlatformRelayClient;
  const service = new RelayEnrollmentService(store, {
    clientFactory: () => client,
  });
  return { dir, store, service, fake };
}

async function startedLogin() {
  const ctx = setup();
  const status = await ctx.service.start({
    platformUrl: "https://platform.example.com",
    name: "my node",
    callbackOrigin: "http://127.0.0.1:8088",
    callbackBasePath: "/prefix",
  });
  return { ...ctx, status };
}

function callbackParams(authorizationUrl: string): {
  nonce: string;
  state: string;
} {
  const url = new URL(authorizationUrl);
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const nonce = redirectUri.split("/callback/")[1] ?? "";
  return { nonce, state: url.searchParams.get("state") ?? "" };
}

describe("RelayEnrollmentService", () => {
  test("start creates local state and a pending authorization", async () => {
    const { store, status } = await startedLogin();
    expect(status.status).toBe("authorization_pending");
    expect(status.platform_url).toBe("https://platform.example.com");
    expect(status.logged_in).toBe(false);
    expect(status.authorization_url).toContain("/cli/login?");
    const state = store.load();
    expect(state?.name).toBe("my node");
    expect(state?.registeredNode).toBeNull();
    // Base path slashes survive URL encoding (Python quote safe='/').
    const redirectUri = new URL(status.authorization_url!).searchParams.get(
      "redirect_uri",
    )!;
    expect(redirectUri).toContain("/prefix/callback/");
    expect(redirectUri).not.toContain("%2Fprefix");
  });

  test("start rejects a different platform for the existing state", async () => {
    const { service, store } = await startedLogin();
    store.save(
      RelayNodeStore.create({
        platformUrl: "https://other.example.com",
        qwenpawId: "qp-2",
        name: "other",
      }),
    );
    await expect(
      service.start({
        platformUrl: "https://platform.example.com",
        name: "again",
        callbackOrigin: "http://127.0.0.1:8088",
      }),
    ).rejects.toThrow("Disconnect the current Platform first");
  });

  test("completeOauth enrolls the node on the happy path", async () => {
    const { service, store, status } = await startedLogin();
    const { nonce, state } = callbackParams(status.authorization_url!);
    await expect(
      service.completeOauth({ nonce, stateValue: "wrong", code: "c" }),
    ).rejects.toThrow("Invalid or expired Platform authorization");
    const done = await service.completeOauth({
      nonce,
      stateValue: state,
      code: "code-1",
    });
    expect(done.status).toBe("connected");
    expect(done.logged_in).toBe(true);
    expect(done.account_id).toBe("u1");
    const saved = store.load();
    expect(saved?.registeredNode?.credential).toBe("node-cred");
    expect(saved?.session?.accessToken).toBe("access-1");
  });

  test("completeOauth rejects switching accounts", async () => {
    const { service, store, status, fake } = await startedLogin();
    const current = store.load()!;
    store.save({ ...current, accountId: "someone-else" });
    const { nonce, state } = callbackParams(status.authorization_url!);
    await expect(
      service.completeOauth({ nonce, stateValue: state, code: "c" }),
    ).rejects.toThrow("Disconnect before switching Platform accounts");
    expect(fake.revokedTokens).toEqual(["refresh-1"]);
  });

  test("activeSession refreshes an expired session", async () => {
    const { service, store } = setup();
    const state = RelayNodeStore.create({
      platformUrl: "https://platform.example.com",
      qwenpawId: "qp-1",
      name: "n",
    });
    store.save({
      ...state,
      accountId: "u1",
      session: { ...SESSION, expiresAt: 1 },
    });
    const session = await service.activeSession();
    expect(session.accessToken).toBe("access-1");
  });

  test("activeSession clears the session when refresh is rejected", async () => {
    const { service, store, fake } = setup();
    fake.refreshError = new RelayPlatformError("invalid_grant", "no", {
      statusCode: 401,
    });
    const state = RelayNodeStore.create({
      platformUrl: "https://platform.example.com",
      qwenpawId: "qp-1",
      name: "n",
    });
    store.save({
      ...state,
      accountId: "u1",
      session: { ...SESSION, expiresAt: 1 },
    });
    await expect(service.activeSession()).rejects.toThrow("no");
    expect(store.load()?.session).toBeNull();
  });

  test("logout revokes the refresh token and clears the session", async () => {
    const { service, store, fake } = setup();
    const state = RelayNodeStore.create({
      platformUrl: "https://platform.example.com",
      qwenpawId: "qp-1",
      name: "n",
    });
    store.save({ ...state, accountId: "u1", session: SESSION });
    await service.logout();
    expect(fake.revokedTokens).toEqual(["refresh-1"]);
    expect(store.load()?.session).toBeNull();
  });
});
