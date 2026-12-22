import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AuditStore } from "./audit.ts";
import { ReceiptStore, receiptsPath } from "./receipts.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "qp-store-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("receipt store", () => {
  test("put/get roundtrip and conflict on different value", () => {
    const store = new ReceiptStore(receiptsPath(tempDir(), "telegram"));
    store.put("telegram:42", { text: "hi" });
    expect(store.get("telegram:42")).toEqual({ text: "hi" });
    store.put("telegram:42", { text: "hi" }); // same value: no-op
    expect(() => store.put("telegram:42", { text: "other" })).toThrow(
      "RESPONSE_RECEIPT_CONFLICT",
    );
  });

  test("list filters by namespace and resolve stamps the row", () => {
    const store = new ReceiptStore(receiptsPath(tempDir(), "qq"));
    store.put("qq:1", { a: 1 });
    store.put("other:2", { b: 2 });
    expect(store.list("qq").map((r) => r.key)).toEqual(["qq:1"]);
    const resolved = store.resolve("qq:1", "  checked  ");
    expect(resolved.resolution_note).toBe("checked");
    expect(resolved.resolved_at_ms).toBeGreaterThan(0);
    expect(() => store.resolve("qq:missing", "x")).toThrow(
      "RESPONSE_RECEIPT_UNKNOWN",
    );
  });

  test("schema matches the Python store (PRAGMA table_info)", () => {
    const path = receiptsPath(tempDir(), "discord");
    new ReceiptStore(path).put("discord:1", { ok: true });
    const db = new Database(path, { readonly: true });
    const cols = (
      db.query("PRAGMA table_info(receipts)").all() as Array<
        Record<string, unknown>
      >
    ).map((r) => String(r.name));
    db.close();
    expect(cols).toEqual([
      "key",
      "namespace",
      "value",
      "resolution_note",
      "resolved_at_ms",
    ]);
  });
});

describe("audit store", () => {
  test("append and query by agent/tool", () => {
    const store = new AuditStore(join(tempDir(), "audit.sqlite3"));
    store.append({
      ts: 1000,
      workspace_dir: "/ws",
      agent_id: "default",
      session_id: "s1",
      tool_name: "shell",
      target: "ls",
      decision: "allow",
      reason: "ok",
      extra: { x: 1 },
    });
    store.append({
      ts: 2000,
      workspace_dir: "/ws",
      agent_id: "qa",
      session_id: "s2",
      tool_name: "shell",
      target: "rm",
      decision: "deny",
    });
    expect(store.query({ agent_id: "default" }).map((e) => e.target)).toEqual([
      "ls",
    ]);
    expect(store.query({ tool_name: "shell" }).length).toBe(2);
    expect(store.query({ sinceMs: 1500 }).map((e) => e.agent_id)).toEqual([
      "qa",
    ]);
  });
});
