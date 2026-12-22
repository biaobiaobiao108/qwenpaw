import { describe, expect, test } from "bun:test";
import {
  extractStatusCode,
  isContextOverflowError,
  isRequestBodyTooLarge,
} from "./error-utils.ts";

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status_code: status });
}

describe("extractStatusCode", () => {
  test("status_code property wins", () => {
    expect(extractStatusCode(httpError(400, "x"))).toBe(400);
    expect(extractStatusCode({ code: 413 })).toBe(413);
  });
  test("response status and body.error code", () => {
    expect(extractStatusCode({ response: { status: 502 } })).toBe(502);
    expect(extractStatusCode({ body: { error: { code: 429 } } })).toBe(429);
  });
  test("streaming and gateway message formats", () => {
    expect(
      extractStatusCode(new Error("Streaming response failed: [503] busy")),
    ).toBe(503);
    expect(extractStatusCode(new Error("status_code=502, contact admin"))).toBe(
      502,
    );
  });
  test("quoted success code is not a failure status", () => {
    expect(extractStatusCode(new Error("expected status_code=200"))).toBeNull();
    expect(extractStatusCode(new Error("plain"))).toBeNull();
  });
  test("boolean and out-of-range values rejected", () => {
    expect(extractStatusCode({ status_code: true })).toBeNull();
    expect(extractStatusCode({ status_code: 999 })).toBeNull();
  });
});

describe("isRequestBodyTooLarge", () => {
  test("413 status and message markers", () => {
    expect(isRequestBodyTooLarge(httpError(413, "x"))).toBe(true);
    expect(isRequestBodyTooLarge(new Error("Payload Too Large"))).toBe(true);
    expect(isRequestBodyTooLarge(new Error("Error code: 413 - too big"))).toBe(
      true,
    );
  });
  test("status below 400 vetoes message match", () => {
    expect(isRequestBodyTooLarge(httpError(200, "payload too large"))).toBe(
      false,
    );
  });
});

describe("isContextOverflowError", () => {
  test("400 plus overflow marker", () => {
    expect(
      isContextOverflowError(
        httpError(400, "This model's maximum context length is 8192 tokens"),
      ),
    ).toBe(true);
    expect(
      isContextOverflowError(new Error("Error code: 400 - prompt is too long")),
    ).toBe(true);
  });
  test("marker groups need every part", () => {
    expect(
      isContextOverflowError(
        httpError(
          400,
          "input token count (9000) exceeds the maximum number of tokens allowed",
        ),
      ),
    ).toBe(true);
    expect(
      isContextOverflowError(httpError(400, "input token count is high")),
    ).toBe(false);
  });
  test("bare 400 and other statuses are not overflow", () => {
    expect(isContextOverflowError(httpError(400, "bad tool schema"))).toBe(
      false,
    );
    expect(
      isContextOverflowError(httpError(413, "maximum context length exceeded")),
    ).toBe(false);
  });
});
