import { describe, expect, test } from "bun:test";
import {
  bodyLimitForPath,
  declaredBodyTooLarge,
  DEFAULT_BODY_LIMIT_BYTES,
  enforceRequestBodyLimit,
  UPLOAD_BODY_LIMIT_BYTES,
} from "./request-body-limit.ts";

describe("request body limits", () => {
  test("upload paths keep the large cap, other paths are tight", () => {
    expect(bodyLimitForPath("/api/workspace/file-upload")).toBe(
      UPLOAD_BODY_LIMIT_BYTES,
    );
    expect(bodyLimitForPath("/api/backups/import")).toBe(
      UPLOAD_BODY_LIMIT_BYTES,
    );
    expect(bodyLimitForPath("/api/skills/pool/upload-zip")).toBe(
      UPLOAD_BODY_LIMIT_BYTES,
    );
    expect(bodyLimitForPath("/api/auth/login")).toBe(DEFAULT_BODY_LIMIT_BYTES);
    expect(bodyLimitForPath("/api/models")).toBe(DEFAULT_BODY_LIMIT_BYTES);
    expect(bodyLimitForPath("/")).toBe(DEFAULT_BODY_LIMIT_BYTES);
  });

  test("declared content-length over the limit is rejected", () => {
    const big = new Request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-length": String(64 * 1024 * 1024) },
    });
    expect(declaredBodyTooLarge(big, DEFAULT_BODY_LIMIT_BYTES)).toBe(true);
    const small = new Request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-length": "1024" },
    });
    expect(declaredBodyTooLarge(small, DEFAULT_BODY_LIMIT_BYTES)).toBe(false);
    const none = new Request("http://localhost/api/auth/login", {
      method: "POST",
    });
    expect(declaredBodyTooLarge(none, DEFAULT_BODY_LIMIT_BYTES)).toBe(false);
  });

  test("streams are counted and rejected without Content-Length", async () => {
    const makeRequest = (size: number) =>
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(size).fill(97));
            controller.close();
          },
        }),
      });
    const rejected = await enforceRequestBodyLimit(makeRequest(2048), 1024);
    expect(rejected).toBeInstanceOf(Response);
    expect((rejected as Response).status).toBe(413);

    const accepted = await enforceRequestBodyLimit(makeRequest(512), 1024);
    expect(accepted).toBeInstanceOf(Request);
    expect((await (accepted as Request).text()).length).toBe(512);
  });
});
