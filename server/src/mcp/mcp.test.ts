import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import {
  classifyMcpBinding,
  parseEnvTemplate,
  planEnvRefBindings,
} from "./binding.ts";
import {
  McpHttpError,
  McpConfigService,
  validateClientKey,
} from "./config-service.ts";
import {
  driverPolicyFromMcpAccessUpdate,
  mcpAccessPolicyFromCard,
} from "./policy.ts";
import { defaultPolicy, type DriverCard } from "./types.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-mcp-"));
  const workspace = join(dir, "ws");
  const secretDir = join(dir, "secret");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  const secretStore = new SecretStore(secretDir);
  const service = new McpConfigService({
    workspaceDir: workspace,
    secretStore,
  });
  return { dir, workspace, secretDir, secretStore, service };
}

function httpClient(overrides: JsonObj = {}): JsonObj {
  return {
    name: "Remote",
    transport: "streamable_http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer abc123" },
    env: { MY_KEY: "s3cr3t", NODE_ENV: "prod" },
    ...overrides,
  };
}

describe("binding classification", () => {
  test("headers and env classification", () => {
    expect(classifyMcpBinding("headers", "Authorization")).toBe("secret");
    expect(classifyMcpBinding("headers", "X-Api-Key")).toBe("secret");
    expect(classifyMcpBinding("headers", "Accept")).toBe("public");
    expect(classifyMcpBinding("env", "MY_TOKEN")).toBe("secret");
    expect(classifyMcpBinding("env", "NODE_ENV")).toBe("public");
    expect(classifyMcpBinding("env", "SOME_FLAG")).toBe("secret");
  });

  test("env template parsing and single-ref plan", () => {
    expect(parseEnvTemplate("${MY_KEY}")?.isSingle).toBe(true);
    expect(parseEnvTemplate("prefix-${MY_KEY}")?.isSingle).toBe(true);
    expect(parseEnvTemplate("prefix-${MY_KEY}-${OTHER}")?.isSingle).toBe(false);
    expect(parseEnvTemplate("plain")).toBeNull();
    const plan = planEnvRefBindings({ FOO: "${MY_KEY}", BAR: "x-${MY_KEY}" });
    expect(plan.envBindings.FOO).toEqual({
      source: "credential",
      credential: "env_my_key",
      field: "value",
    });
    expect(plan.envAliases.env_my_key).toBe("MY_KEY");
  });
});

describe("policy translation", () => {
  test("roundtrip card -> access policy -> rules", () => {
    const card: DriverCard = {
      name: "x",
      protocol: "mcp",
      endpoint: { transport: "stdio", command: "bun" },
      credentials: {},
      config: {},
      enabled: true,
      policy: {
        default_effect: "ask",
        rules: [
          {
            subject: "*",
            effect: "allow",
            target: { kind: "tool", name: "echo" },
            principal: {
              source_type: "*",
              source_value: "*",
              subject_type: "*",
              subject_value: "*",
            },
            condition: null,
          },
          {
            subject: "channel:telegram",
            effect: "deny",
            target: { kind: "tool", name: "*" },
            principal: {
              source_type: "",
              source_value: "",
              subject_type: "",
              subject_value: "",
            },
            condition: null,
          },
          {
            subject: "*",
            effect: "deny",
            target: { kind: "tool", name: "rm" },
            principal: {
              source_type: "channel",
              source_value: "console",
              subject_type: "user",
              subject_value: "u1",
            },
            condition: null,
          },
        ],
      },
    };
    const access = mcpAccessPolicyFromCard(card);
    expect(access.default_effect).toBe("ask");
    expect(access.tool_defaults).toEqual([
      { tool_name: "echo", effect: "allow" },
    ]);
    expect(access.client_overrides).toEqual([
      {
        source_type: "channel",
        source_value: "telegram",
        subject_type: "all",
        subject_value: "",
        effect: "deny",
      },
    ]);
    expect(access.tool_overrides).toEqual([
      {
        tool_name: "rm",
        source_type: "channel",
        source_value: "console",
        subject_type: "user",
        subject_value: "u1",
        effect: "deny",
      },
    ]);
    const rebuilt = driverPolicyFromMcpAccessUpdate(card.policy, access);
    const again = mcpAccessPolicyFromCard({ ...card, policy: rebuilt });
    expect(again.tool_defaults).toEqual(access.tool_defaults);
    expect(again.client_overrides).toEqual(access.client_overrides);
    expect(again.tool_overrides).toEqual(access.tool_overrides);
  });

  test("unmanaged rules are preserved on update", () => {
    const existing = {
      default_effect: "deny" as const,
      rules: [
        {
          subject: "*",
          effect: "allow" as const,
          target: { kind: "file", name: "/tmp/x" },
          principal: {
            source_type: "",
            source_value: "",
            subject_type: "",
            subject_value: "",
          },
          condition: null,
        },
      ],
    };
    const updated = driverPolicyFromMcpAccessUpdate(existing, {
      default_effect: "deny",
      client_overrides: [],
      tool_defaults: [{ tool_name: "echo", effect: "ask" }],
      tool_overrides: [],
      unmanaged_rules_count: 0,
    });
    expect(updated.rules).toHaveLength(2);
    expect(updated.rules[0]?.target.kind).toBe("file");
    expect(updated.rules[1]?.target.name).toBe("echo");
  });

  test("validation errors", () => {
    const base = {
      default_effect: "deny" as const,
      client_overrides: [],
      tool_defaults: [],
      tool_overrides: [],
      unmanaged_rules_count: 0,
    };
    expect(() =>
      driverPolicyFromMcpAccessUpdate(defaultPolicy(), {
        ...base,
        tool_defaults: [{ tool_name: " ", effect: "allow" }],
      }),
    ).toThrow("MCP tool default name is empty");
    expect(() =>
      driverPolicyFromMcpAccessUpdate(defaultPolicy(), {
        ...base,
        tool_overrides: [
          {
            tool_name: "echo",
            source_type: "channel",
            source_value: "",
            subject_type: "all",
            subject_value: "",
            effect: "allow",
          },
        ],
      }),
    ).toThrow("MCP policy source value is empty");
    expect(() =>
      driverPolicyFromMcpAccessUpdate(defaultPolicy(), {
        ...base,
        client_overrides: [
          {
            source_type: "channel",
            source_value: "console",
            subject_type: "user",
            subject_value: "",
            effect: "deny",
          },
        ],
      }),
    ).toThrow("MCP policy user value is empty");
  });
});

describe("McpConfigService", () => {
  test("create encrypts secrets at rest and writes the card", () => {
    const { workspace, service } = setup();
    const info = service.createClient("remote", httpClient());
    expect(info.key).toBe("remote");
    expect(info.transport).toBe("streamable_http");
    expect(existsSync(join(workspace, "drivers", "mcp", "remote.yaml"))).toBe(
      true,
    );
    const credText = readFileSync(join(workspace, "credentials.yaml"), "utf8");
    expect(credText).toContain("ENC:");
    expect(credText).not.toContain("s3cr3t");
    expect(credText).not.toContain("abc123");
    expect(credText).not.toContain("prod");
    const card = service.loadCard("remote");
    expect(card.credentials.static?.ref).toStartWith("mcp/remote/static/");
    const record = service.credentialStore.get(
      card.credentials.static?.ref ?? "",
    );
    expect(record.secrets.MY_KEY).toBe("s3cr3t");
  });

  test("duplicate create and reserved keys are rejected", () => {
    const { service } = setup();
    service.createClient("remote", httpClient());
    expect(() => service.createClient("remote", httpClient())).toThrow(
      "already exists. Use PUT to update",
    );
    expect(() => validateClientKey("tools/x")).toThrow(McpHttpError);
    expect(() => validateClientKey("oauth/start")).toThrow(McpHttpError);
    expect(() => service.createClient("policy/x", httpClient())).toThrow(
      "must not start with reserved prefix",
    );
  });

  test("display name uniqueness", () => {
    const { service } = setup();
    service.createClient("one", httpClient({ name: "Same" }));
    expect(() =>
      service.createClient("two", httpClient({ name: "one" })),
    ).toThrow("conflicts with existing MCP client key 'one'");
    expect(() =>
      service.createClient("three", httpClient({ name: "SAME" })),
    ).toThrow("already exists for MCP client 'one'");
  });

  test("missing client is 404", () => {
    const { service } = setup();
    try {
      service.loadCard("nope");
      throw new Error("should have thrown");
    } catch (exc) {
      expect(exc).toBeInstanceOf(McpHttpError);
      expect((exc as McpHttpError).status).toBe(404);
    }
  });

  test("masked secret restore on update; tools null does not clear", () => {
    const { service } = setup();
    const created = service.createClient(
      "remote",
      httpClient({ tools: ["echo"] }),
    );
    const masked = (created.headers as JsonObj).Authorization as string;
    expect(masked).toBe("Be*********23");
    const info = service.updateClient("remote", {
      headers: { Authorization: masked },
    });
    expect(info.tools).toEqual(["echo"]);
    const card = service.loadCard("remote");
    const record = service.credentialStore.get(
      card.credentials.static?.ref ?? "",
    );
    expect(record.secrets.authorization).toBe("Bearer abc123");
    service.updateClient("remote", { tools: null });
    expect(service.loadCard("remote").config.tools).toEqual(["echo"]);
    service.updateClient("remote", {
      headers: { Authorization: "Bearer new" },
    });
    const card2 = service.loadCard("remote");
    const record2 = service.credentialStore.get(
      card2.credentials.static?.ref ?? "",
    );
    expect(record2.secrets.authorization).toBe("Bearer new");
  });

  test("env single-ref becomes env: binding, not a stored secret", () => {
    const { workspace, service } = setup();
    process.env.QP_TEST_MCP_KEY = "from-env";
    try {
      service.createClient("envclient", {
        name: "EnvClient",
        transport: "stdio",
        command: "bun",
        args: [],
        env: {
          TOKEN: "${QP_TEST_MCP_KEY}",
          GREETING: "hi-${QP_TEST_MCP_KEY}",
        },
      });
      const card = service.loadCard("envclient");
      expect(card.credentials.env_qp_test_mcp_key?.ref).toBe(
        "env:QP_TEST_MCP_KEY",
      );
      const envBinding = card.endpoint.env as Record<string, JsonObj>;
      expect(envBinding.TOKEN).toEqual({
        source: "credential",
        credential: "env_qp_test_mcp_key",
        field: "value",
      });
      expect(envBinding.GREETING?.format).toBe("hi-{value}");
      const credPath = join(workspace, "credentials.yaml");
      const credText = existsSync(credPath)
        ? readFileSync(credPath, "utf8")
        : "";
      expect(credText).not.toContain("from-env");
    } finally {
      delete process.env.QP_TEST_MCP_KEY;
    }
  });

  test("toggle and delete", () => {
    const { workspace, service } = setup();
    service.createClient("remote", httpClient());
    const toggled = service.toggleClient("remote");
    expect(toggled.enabled).toBe(false);
    expect(service.toggleClient("remote").enabled).toBe(true);
    const result = service.deleteClient("remote");
    expect(result.message).toBe("MCP client 'remote' deleted successfully");
    expect(existsSync(join(workspace, "drivers", "mcp", "remote.yaml"))).toBe(
      false,
    );
    expect(service.credentialStore.listRefs()).toHaveLength(0);
  });

  test("policy get/update through the service", () => {
    const { service } = setup();
    service.createClient("remote", httpClient());
    const before = service.getPolicy("remote");
    expect(before.default_effect).toBe("ask");
    expect(before.client_overrides).toEqual([]);
    const after = service.updatePolicy("remote", {
      default_effect: "ask",
      client_overrides: [],
      tool_defaults: [{ tool_name: "echo", effect: "allow" }],
      tool_overrides: [],
      unmanaged_rules_count: 0,
    });
    expect(after.default_effect).toBe("ask");
    expect(after.tool_defaults).toEqual([
      { tool_name: "echo", effect: "allow" },
    ]);
    expect(service.getPolicy("remote").tool_defaults).toEqual(
      after.tool_defaults,
    );
  });

  test("access principals dedupe by identity keeping the latest", () => {
    const { dir, workspace } = setup();
    void dir;
    const chats = [
      {
        id: "c1",
        channel: "console",
        user_id: "u1",
        name: "Old",
        session_id: "s1",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "c2",
        channel: "console",
        user_id: "u1",
        name: "New",
        session_id: "s2",
        updated_at: "2026-02-01T00:00:00.000Z",
      },
      {
        id: "c3",
        channel: "telegram",
        user_id: "u9",
        name: "",
        session_id: "s3",
        updated_at: "2026-01-15T00:00:00.000Z",
      },
      {
        id: "c4",
        channel: "",
        user_id: "uX",
        name: "Skip",
        session_id: "s4",
        updated_at: "2026-03-01T00:00:00.000Z",
      },
    ];
    const service = new McpConfigService({
      workspaceDir: workspace,
      secretStore: new SecretStore(join(dir, "secret3")),
      chatsLoader: () => chats as never,
    });
    const principals = service.listAccessPrincipals();
    expect(principals).toHaveLength(2);
    expect(principals[0]?.subject_value).toBe("u1");
    expect(principals[0]?.label).toBe("console / u1 (New)");
    expect(principals[0]?.chat_id).toBe("c2");
    expect(principals[1]?.label).toBe("telegram / u9");
  });
});
