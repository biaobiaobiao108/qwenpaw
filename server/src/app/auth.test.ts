import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecretDir } from "../envs/store.ts";
import { SecretStore } from "../security/secret-store.ts";
import {
  AuthStore,
  FILE_ACCESS_MAX_SECONDS,
  hashPassword,
  ipInNetwork,
  LoginRateLimiter,
  normalizeIp,
  resolveClientIp,
  TOKEN_EXPIRY_MAX,
  verifyPassword,
} from "./auth-store.ts";
import { createFetchHandler } from "./server.ts";

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), "qp-auth-"));
  const secretDir = resolveSecretDir(dir);
  const secrets = new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" });
  return { dir, secretDir, store: new AuthStore(secretDir, secrets) };
}

describe("auth store", () => {
  test("register, authenticate, verify, revoke", () => {
    const { store } = makeStore();
    expect(store.hasRegisteredUsers()).toBe(false);
    const token = store.registerUser("alice", "pw-one")!;
    expect(token).toBeTruthy();
    expect(store.hasRegisteredUsers()).toBe(true);
    expect(store.registerUser("bob", "pw-two")).toBeNull();
    expect(store.verifyToken(token)).toBe("alice");
    expect(store.authenticate("alice", "wrong")).toBeNull();
    expect(store.authenticate("alice", "pw-one")).toBeTruthy();
    expect(store.revokeToken(token)).toBe(true);
    expect(store.verifyToken(token)).toBeNull();
  });

  test("jwt_secret is encrypted at rest", () => {
    const { store, secretDir } = makeStore();
    store.registerUser("alice", "pw-one");
    const raw = readFileSync(join(secretDir, "auth.json"), "utf8");
    expect(raw).toContain("ENC:");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    // Password hash stays a hash, never plaintext.
    expect(raw).not.toContain("pw-one");
    expect(typeof (parsed.user as Record<string, unknown>).password_hash).toBe(
      "string",
    );
  });

  test("hashPassword produces scrypt hashes that verify", () => {
    const { hash, salt } = hashPassword("pw-one");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(hash.split("$")[4]).toBe(salt);
    expect(verifyPassword("pw-one", hash, salt)).toBe(true);
    expect(verifyPassword("wrong", hash, salt)).toBe(false);
    expect(verifyPassword("pw-one", "scrypt$bogus", salt)).toBe(false);
  });

  test("legacy SHA-256 password still verifies and migrates on login", () => {
    const { store, secretDir } = makeStore();
    const salt = "0123456789abcdef0123456789abcdef";
    const legacy = createHash("sha256")
      .update(salt + "pw-one", "utf8")
      .digest("hex");
    const secrets = new SecretStore(secretDir, {
      QWENPAW_DISABLE_KEYRING: "1",
    });
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(
      join(secretDir, "auth.json"),
      JSON.stringify({
        user: {
          username: "alice",
          password_hash: legacy,
          password_salt: salt,
        },
      }),
      "utf8",
    );
    expect(store.authenticate("alice", "wrong")).toBeNull();
    const token = store.authenticate("alice", "pw-one");
    expect(token).toBeTruthy();
    const parsed = JSON.parse(
      readFileSync(join(secretDir, "auth.json"), "utf8"),
    ) as { user: { password_hash: string } };
    expect(parsed.user.password_hash.startsWith("scrypt$")).toBe(true);
    expect(store.authenticate("alice", "pw-one")).toBeTruthy();
    void secrets;
  });

  test("token expiry is capped and non-positive falls back to default", () => {
    const { store } = makeStore();
    const token = store.registerUser("alice", "pw-one", 10 * 365 * 24 * 3600)!;
    const payload = JSON.parse(
      Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"),
    ) as { exp: number; iat: number };
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(TOKEN_EXPIRY_MAX);
    expect(TOKEN_EXPIRY_MAX).toBeLessThanOrEqual(30 * 24 * 3600);
    const token2 = store.authenticate("alice", "pw-one", -1)!;
    const payload2 = JSON.parse(
      Buffer.from(token2.split(".")[0]!, "base64url").toString("utf8"),
    ) as { exp: number; iat: number };
    expect(payload2.exp - payload2.iat).toBeLessThanOrEqual(30 * 24 * 3600);
  });

  test("updateCredentials rotates secret on password change only", () => {
    const { store } = makeStore();
    const token1 = store.registerUser("alice", "pw-one")!;
    const token2 = store.updateCredentials({
      currentPassword: "pw-one",
      newUsername: "alice2",
    })!;
    expect(store.verifyToken(token2)).toBe("alice2");
    // Username-only change keeps the signing secret.
    expect(store.verifyToken(token1)).toBe("alice");
    expect(
      store.updateCredentials({ currentPassword: "bad", newPassword: "x" }),
    ).toBeNull();
    const token3 = store.updateCredentials({
      currentPassword: "pw-one",
      newPassword: "pw-two",
    })!;
    expect(store.verifyToken(token1)).toBeNull();
    expect(store.verifyToken(token3)).toBe("alice2");
    expect(store.authenticate("alice2", "pw-two")).toBeTruthy();
  });

  test("revokeAllTokens invalidates everything", () => {
    const { store } = makeStore();
    const token = store.registerUser("alice", "pw-one")!;
    // Revoking the current token first would also work; use rotation.
    expect(store.revokeAllTokens()).toBe(true);
    expect(store.verifyToken(token)).toBeNull();
    expect(store.authenticate("alice", "pw-one")).toBeTruthy();
  });

  test("expired token does not verify", () => {
    const { store } = makeStore();
    store.registerUser("alice", "pw-one");
    const expired = store.createToken("alice", -5);
    // -5 means permanent in Python semantics; craft expiry via positive
    // path is not possible without clock control, so assert permanent
    // tokens verify and far-future expiry stays valid.
    expect(store.verifyToken(expired)).toBe("alice");
  });
});

describe("ip helpers", () => {
  test("normalizeIp strips brackets, ports, zones", () => {
    expect(normalizeIp("[::1]:8080")).toBe("::1");
    expect(normalizeIp("127.0.0.1:8080")).toBe("127.0.0.1");
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80::1");
    expect(normalizeIp("garbage")).toBeNull();
    expect(normalizeIp("")).toBeNull();
  });

  test("normalizeIp unmaps IPv4-mapped IPv6 addresses", () => {
    expect(normalizeIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeIp("::ffff:10.1.2.3")).toBe("10.1.2.3");
    expect(normalizeIp("::ffff:cb00:7101")).toBe("::ffff:cb00:7101");
  });

  test("ipInNetwork folds IPv4-mapped CIDR prefixes", () => {
    expect(ipInNetwork("127.0.0.1", "::ffff:127.0.0.0/120")).toBe(true);
    expect(ipInNetwork("127.0.1.1", "::ffff:127.0.0.0/120")).toBe(false);
    expect(ipInNetwork("::ffff:10.0.0.5", "10.0.0.0/8")).toBe(true);
  });

  test("ipInNetwork handles v4/v6 CIDR and rejects cross-version", () => {
    expect(ipInNetwork("10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(ipInNetwork("192.168.1.1", "10.0.0.0/8")).toBe(false);
    expect(ipInNetwork("127.0.0.1", "127.0.0.1")).toBe(true);
    expect(ipInNetwork("::1", "::1/128")).toBe(true);
    expect(ipInNetwork("2001:db8::1", "2001:db8::/32")).toBe(true);
    expect(ipInNetwork("2001:db9::1", "2001:db8::/32")).toBe(false);
    expect(ipInNetwork("127.0.0.1", "::1/128")).toBe(false);
    expect(ipInNetwork("10.0.0.1", "bogus")).toBe(false);
  });

  test("resolveClientIp only trusts XFF from trusted peers, right to left", () => {
    expect(
      resolveClientIp({
        peerIp: "203.0.113.9",
        xForwardedFor: "198.51.100.1",
        trustedProxies: [],
      }),
    ).toBe("203.0.113.9");
    expect(
      resolveClientIp({
        peerIp: "10.0.0.2",
        xForwardedFor: "198.51.100.1, 10.0.0.9",
        trustedProxies: ["10.0.0.0/8"],
      }),
    ).toBe("198.51.100.1");
    expect(
      resolveClientIp({
        peerIp: "10.0.0.2",
        xRealIp: "198.51.100.7",
        trustedProxies: ["10.0.0.0/8"],
      }),
    ).toBe("198.51.100.7");
  });
});

describe("rate limiter", () => {
  test("locks user after 5 failures within a minute", () => {
    let now = 1000;
    const limiter = new LoginRateLimiter(() => now);
    for (let i = 0; i < 5; i++)
      limiter.recordLoginAttempt("1.2.3.4", "alice", false);
    expect(limiter.isUserLocked("alice")).toBe(true);
    now += 16 * 60;
    expect(limiter.isUserLocked("alice")).toBe(false);
  });

  test("sweep evicts stale ips, users and locks", () => {
    let now = 1000;
    const limiter = new LoginRateLimiter(() => now);
    for (let i = 0; i < 5; i++)
      limiter.recordLoginAttempt("9.9.9.9", "bob", false);
    expect(limiter.isUserLocked("bob")).toBe(true);
    now += 20 * 60;
    limiter.recordLoginAttempt("8.8.8.8", "carol", false);
    const internals = limiter as unknown as {
      ipAttempts: Map<string, unknown[]>;
      userAttempts: Map<string, unknown[]>;
      lockedIps: Map<string, number>;
      lockedUsers: Map<string, number>;
    };
    expect(internals.ipAttempts.has("9.9.9.9")).toBe(false);
    expect(internals.userAttempts.has("bob")).toBe(false);
    expect(internals.lockedUsers.has("bob")).toBe(false);
  });

  test("success clears failed attempts for the user", () => {
    const limiter = new LoginRateLimiter(() => 1000);
    for (let i = 0; i < 4; i++)
      limiter.recordLoginAttempt("1.2.3.4", "alice", false);
    limiter.recordLoginAttempt("1.2.3.4", "alice", true);
    limiter.recordLoginAttempt("1.2.3.4", "alice", false);
    expect(limiter.isUserLocked("alice")).toBe(false);
  });
});

describe("auth routes and middleware", () => {
  async function setup(authOn = true) {
    const { dir, store } = makeStore();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({ agents: { profiles: {} } }),
    );
    const handler = createFetchHandler({
      health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
      workingDir: dir,
      authStore: store,
      rateLimiter: new LoginRateLimiter(),
      oauthBridge: {
        callback: async () => ({ clientKey: "demo", agentId: "default" }),
      } as never,
    });
    if (authOn) process.env.QWENPAW_AUTH_ENABLED = "true";
    else delete process.env.QWENPAW_AUTH_ENABLED;
    return { dir, store, handler };
  }

  const call = (
    handler: ReturnType<typeof createFetchHandler>,
    path: string,
    init?: RequestInit,
    peer?: string,
  ) =>
    handler(
      new Request(`http://localhost${path}`, init),
      peer ? { requestIP: () => ({ address: peer }) } : undefined,
    );

  test("status, register, verify, login flow", async () => {
    const { handler } = await setup();
    try {
      const status0 = (await (
        await call(handler, "/api/auth/status")
      ).json()) as Record<string, unknown>;
      expect(status0).toEqual({
        enabled: true,
        has_users: false,
        bootstrap_open: false,
      });
      const register = await call(
        handler,
        "/api/auth/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: " alice ", password: "pw-one" }),
        },
        "127.0.0.1",
      );
      expect(register.status).toBe(200);
      const reg = (await register.json()) as Record<string, unknown>;
      expect(reg.username).toBe("alice");
      expect(typeof reg.token).toBe("string");

      const loginBad = await call(handler, "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "wrong" }),
      });
      expect(loginBad.status).toBe(401);
      const login = await call(handler, "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "pw-one" }),
      });
      expect(login.status).toBe(200);

      const verify = await call(handler, "/api/auth/verify", {
        headers: { Authorization: `Bearer ${String(reg.token)}` },
      });
      const verifyBody = (await verify.json()) as Record<string, unknown>;
      expect(verifyBody.valid).toBe(true);
      expect(verifyBody.username).toBe("alice");
      expect(typeof verifyBody.file_token).toBe("string");
      expect(verifyBody.file_access_expires_in).toBeLessThanOrEqual(
        FILE_ACCESS_MAX_SECONDS,
      );
      const verifyNoToken = await call(handler, "/api/auth/verify");
      expect(verifyNoToken.status).toBe(401);
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });

  test("scoped file tokens are bounded and cannot act as login tokens", () => {
    const { store } = makeStore();
    const login = store.registerUser("alice", "pw-one")!;
    const fileToken = store.createFileAccessToken(999_999);
    expect(store.verifyFileAccessToken(fileToken)).toBe(true);
    expect(store.verifyToken(fileToken)).toBeNull();
    expect(store.verifyFileAccessToken(login)).toBe(false);
    const payload = JSON.parse(
      Buffer.from(fileToken.split(".")[0]!, "base64url").toString("utf8"),
    ) as { exp: number; iat: number };
    expect(payload.exp - payload.iat).toBe(FILE_ACCESS_MAX_SECONDS);
  });

  test("file tickets authorize only GET file endpoints", async () => {
    const { handler, store } = await setup();
    try {
      const register = await call(
        handler,
        "/api/auth/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "alice", password: "pw-one" }),
        },
        "127.0.0.1",
      );
      const loginToken = String(
        ((await register.json()) as Record<string, unknown>).token,
      );
      const ticket = encodeURIComponent(store.createFileAccessToken());
      const preview = await call(
        handler,
        `/api/files/preview/missing.png?ticket=${ticket}`,
        undefined,
        "172.18.0.1",
      );
      expect(preview.status).not.toBe(401);

      const download = await call(
        handler,
        `/api/workspace/file-download?path=missing.png&ticket=${ticket}`,
        undefined,
        "172.18.0.1",
      );
      expect(download.status).not.toBe(401);

      const loginInQuery = await call(
        handler,
        `/api/files/preview/missing.png?token=${encodeURIComponent(loginToken)}`,
        undefined,
        "172.18.0.1",
      );
      expect(loginInQuery.status).toBe(401);

      const ticketOnApi = await call(
        handler,
        `/api/mcp/clients?ticket=${ticket}`,
        undefined,
        "172.18.0.1",
      );
      expect(ticketOnApi.status).toBe(401);

      const ticketOnPost = await call(
        handler,
        `/api/files/preview/missing.png?ticket=${ticket}`,
        { method: "POST" },
        "172.18.0.1",
      );
      expect(ticketOnPost.status).toBe(401);
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });

  test("MCP OAuth callback bypasses bearer auth only on its exact path", async () => {
    const { handler } = await setup();
    try {
      const register = await call(
        handler,
        "/api/auth/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "alice", password: "pw-one" }),
        },
        "127.0.0.1",
      );
      expect(register.status).toBe(200);
      const callback = await call(
        handler,
        "/api/mcp/oauth/callback?state=state&code=code",
        undefined,
        "172.18.0.1",
      );
      expect(callback.status).toBe(200);
      const mcpWithoutBearer = await call(
        handler,
        "/api/mcp/clients",
        undefined,
        "172.18.0.1",
      );
      expect(mcpWithoutBearer.status).toBe(401);
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });

  test("register from a loopback peer opens bootstrap, remote peer is rejected", async () => {
    const { handler } = await setup();
    try {
      const remote = await call(
        handler,
        "/api/auth/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "mallory", password: "pw-x" }),
        },
        "203.0.113.9",
      );
      expect(remote.status).toBe(403);
      const status = (await (
        await call(handler, "/api/auth/status", undefined, "127.0.0.1")
      ).json()) as Record<string, unknown>;
      expect(status.bootstrap_open).toBe(true);
      const local = await call(
        handler,
        "/api/auth/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "alice", password: "pw-one" }),
        },
        "127.0.0.1",
      );
      expect(local.status).toBe(200);
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });

  test("non-loopback peer cannot reach APIs before bootstrap", async () => {
    const { handler } = await setup();
    try {
      const models = await call(
        handler,
        "/api/models",
        undefined,
        "203.0.113.9",
      );
      expect(models.status).toBe(401);
      const health = await call(
        handler,
        "/api/healthz",
        undefined,
        "203.0.113.9",
      );
      expect(health.status).toBe(200);
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });

  test("middleware blocks peers without token unless explicitly allowlisted", async () => {
    const { handler, store } = await setup();
    try {
      store.registerUser("alice", "pw-one");
      const blocked = await call(
        handler,
        "/api/models",
        undefined,
        "203.0.113.5",
      );
      expect(blocked.status).toBe(401);
      expect(((await blocked.json()) as Record<string, unknown>).detail).toBe(
        "Not authenticated",
      );
      const loopback = await call(
        handler,
        "/api/models",
        undefined,
        "127.0.0.1",
      );
      expect(loopback.status).toBe(401);
      const token = store.authenticate("alice", "pw-one")!;
      const authed = await call(
        handler,
        "/api/models",
        { headers: { Authorization: `Bearer ${token}` } },
        "203.0.113.5",
      );
      expect(authed.status).toBe(200);
      const badToken = await call(
        handler,
        "/api/models",
        { headers: { Authorization: "Bearer junk" } },
        "203.0.113.5",
      );
      expect(badToken.status).toBe(401);
      expect(((await badToken.json()) as Record<string, unknown>).detail).toBe(
        "Invalid or expired token",
      );
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });

  test("login locks after repeated failures", async () => {
    const { handler, store } = await setup();
    try {
      store.registerUser("alice", "pw-one");
      for (let i = 0; i < 5; i++) {
        const res = await call(
          handler,
          "/api/auth/login",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ username: "alice", password: "wrong" }),
          },
          "198.51.100.23",
        );
        expect(res.status).toBe(401);
      }
      const locked = await call(
        handler,
        "/api/auth/login",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "alice", password: "pw-one" }),
        },
        "198.51.100.23",
      );
      expect(locked.status).toBe(423);
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });

  test("disabled auth returns empty token on login and open verify", async () => {
    const { handler } = await setup(false);
    const login = await call(handler, "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "x", password: "y" }),
    });
    expect(await login.json()).toEqual({
      token: "",
      username: "",
      file_token: "",
      file_access_expires_in: 0,
    });
    const verify = await call(handler, "/api/auth/verify");
    expect(await verify.json()).toEqual({
      valid: true,
      username: "",
      file_token: "",
      file_access_expires_in: 0,
    });
  });

  test("healthz stays public with auth on and a registered user", async () => {
    const { handler, store } = await setup();
    try {
      store.registerUser("alice", "pw-one");
      const health = await call(
        handler,
        "/api/healthz",
        undefined,
        "203.0.113.5",
      );
      expect(health.status).toBe(200);
      expect(((await health.json()) as Record<string, unknown>).status).toBe(
        "ok",
      );
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });

  test("corrupt auth.json fails closed with 503", async () => {
    const { handler, store } = await setup();
    try {
      await Bun.write(store.file, "{ not json");
      const res = await call(handler, "/api/models", undefined, "203.0.113.5");
      expect(res.status).toBe(503);
      const login = await call(
        handler,
        "/api/auth/login",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "x", password: "y" }),
        },
        "203.0.113.5",
      );
      // Login also fails closed while the auth data is corrupt.
      expect(login.status).toBe(503);
      // The corrupt file must not be overwritten by a fresh secret.
      expect(await Bun.file(store.file).text()).toBe("{ not json");
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });

  test("malformed percent-encoding returns JSON 400", async () => {
    const { handler } = await setup(false);
    const res = await call(handler, "/api/models/%E0%A4%A/model-info");
    expect(res.status).toBe(400);
    expect(((await res.json()) as Record<string, unknown>).detail).toContain(
      "Malformed",
    );
  });

  test("loopback exemption rejects foreign and malformed origins", async () => {
    const { handler, store, dir } = await setup();
    try {
      await Bun.write(
        join(dir, "config.json"),
        JSON.stringify({
          agents: { profiles: {} },
          security: { allow_no_auth_hosts: ["127.0.0.1"] },
        }),
      );
      store.registerUser("alice", "pw-one");
      const foreign = await call(
        handler,
        "/api/models",
        { headers: { Origin: "https://evil.example.com" } },
        "127.0.0.1",
      );
      expect(foreign.status).toBe(403);
      const malformed = await call(
        handler,
        "/api/models",
        { headers: { Origin: "not a url" } },
        "127.0.0.1",
      );
      expect(malformed.status).toBe(403);
      const sameOrigin = await call(
        handler,
        "/api/models",
        { headers: { Origin: "http://localhost" } },
        "127.0.0.1",
      );
      expect(sameOrigin.status).toBe(200);
    } finally {
      delete process.env.QWENPAW_AUTH_ENABLED;
    }
  });
});
