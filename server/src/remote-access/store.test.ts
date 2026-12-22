import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import {
  RelayNodeStateError,
  RelayNodeStore,
  type RelayNodeState,
} from "./store.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-relay-store-"));
  const secrets = new SecretStore(dir, { QWENPAW_DISABLE_KEYRING: "1" });
  const store = new RelayNodeStore(join(dir, "platform-node.json"), secrets);
  return { dir, secrets, store };
}

function fullState(): RelayNodeState {
  return {
    ...RelayNodeStore.create({
      platformUrl: "https://platform.example.com",
      qwenpawId: "qp-1",
      name: "测试节点",
    }),
    accountId: "u1",
    accountName: "User One",
    runtimeId: "rt-1",
    registeredNode: {
      nodeId: "11111111-2222-3333-4444-555555555555",
      credential: "cred-secret",
      dpopNonce: "nonce-1",
      credentialGeneration: 3,
    },
    session: {
      userId: "u1",
      displayName: "User One",
      accessToken: "access-secret",
      refreshToken: "refresh-secret",
      expiresAt: 1893456000,
    },
  };
}

describe("RelayNodeStore", () => {
  test("missing file loads as null", () => {
    const { store } = setup();
    expect(store.load()).toBeNull();
  });

  test("save/load round-trips encrypted secrets", () => {
    const { store } = setup();
    const state = fullState();
    store.save(state);
    const loaded = store.load();
    expect(loaded).not.toBeNull();
    expect(loaded!.platformUrl).toBe(state.platformUrl);
    expect(loaded!.registeredNode).toEqual(state.registeredNode);
    expect(loaded!.session).toEqual(state.session);
    expect(Array.from(loaded!.privateKey)).toEqual(
      Array.from(state.privateKey),
    );
    // Secrets are stored encrypted, not as plaintext.
    const raw = readFileSync(store.path, "utf8");
    expect(raw).not.toContain("cred-secret");
    expect(raw).not.toContain("access-secret");
  });

  test("corrupt file raises RelayNodeStateError with cause", () => {
    const { store } = setup();
    writeFileSync(store.path, "{not json");
    let caught: unknown = null;
    try {
      store.load();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RelayNodeStateError);
    expect((caught as RelayNodeStateError).cause).toBeInstanceOf(Error);
  });

  test("quarantine moves the file aside", () => {
    const { dir, store } = setup();
    writeFileSync(store.path, "{}");
    store.quarantine();
    expect(existsSync(store.path)).toBe(false);
    const restored = readdirSync(dir).filter((name) =>
      name.endsWith(".corrupt"),
    );
    expect(restored).toHaveLength(1);
    expect(restored[0]).toStartWith("platform-node.json.");
  });

  test("defaultPath joins platform-node.json", () => {
    expect(RelayNodeStore.defaultPath("/secrets")).toBe(
      "/secrets/platform-node.json",
    );
  });
});
