import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeQueryErrorDump } from "./query-error-dump.ts";

let dir: string;
let prevEnv: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-qed-"));
  prevEnv = process.env["QWENPAW_QUERY_ERROR_DUMP_DIR"];
  process.env["QWENPAW_QUERY_ERROR_DUMP_DIR"] = dir;
});

afterEach(() => {
  if (prevEnv === undefined) delete process.env["QWENPAW_QUERY_ERROR_DUMP_DIR"];
  else process.env["QWENPAW_QUERY_ERROR_DUMP_DIR"] = prevEnv;
  rmSync(dir, { recursive: true, force: true });
});

describe("writeQueryErrorDump", () => {
  test("writes bounded record without input field", () => {
    const request = {
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      input: "secret user content",
      model: "gpt-5",
    };
    const path = writeQueryErrorDump(request, new Error("boom"), "gpt-5");
    expect(path).not.toBeNull();
    const payload = JSON.parse(readFileSync(path!, "utf8")) as Record<
      string,
      unknown
    >;
    expect(payload["exception_type"]).toBe("Error");
    expect(payload["exception_message"]).toBe("boom");
    expect(payload["model_name"]).toBe("gpt-5");
    expect(payload["ts_utc"]).toMatch(/Z$/);
    const req = payload["request"] as Record<string, unknown>;
    expect(req["input"]).toBeUndefined();
    expect(req["model"]).toBe("gpt-5");
    const info = payload["request_info"] as Record<string, unknown>;
    expect(info["session_id"]).toBe("s1");
  });

  test("oversized request params are omitted with marker", () => {
    const request = { session_id: "s", blob: "x".repeat(20000) };
    const path = writeQueryErrorDump(request, new Error("e"));
    const payload = JSON.parse(readFileSync(path!, "utf8")) as Record<
      string,
      unknown
    >;
    const req = payload["request"] as Record<string, unknown>;
    expect(req["_omitted"]).toContain("exceeded the size limit");
    expect(payload["truncated"]).toBe(true);
  });

  test("each call writes its own file", () => {
    writeQueryErrorDump({}, new Error("a"));
    writeQueryErrorDump({}, new Error("b"));
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(2);
  });
});
