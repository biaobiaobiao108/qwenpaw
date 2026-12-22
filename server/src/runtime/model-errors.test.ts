import { describe, expect, test } from "bun:test";
import {
  ModelContextLengthExceededException,
  ModelExecutionException,
  ModelQuotaExceededException,
  ModelTimeoutException,
  UnauthorizedModelAccessException,
  UnknownAgentException,
  convertModelException,
  getMaxImagePixels,
  imagePixelLimitHint,
  isModelRelatedError,
} from "./model-errors.ts";

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status_code: status });
}

describe("convertModelException", () => {
  test("status mapping: 401/403 unauthorized, 429 quota", () => {
    const model = "gpt-5";
    expect(
      convertModelException(httpError(401, "bad creds"), model),
    ).toBeInstanceOf(UnauthorizedModelAccessException);
    expect(convertModelException(httpError(403, "no"), model)).toBeInstanceOf(
      UnauthorizedModelAccessException,
    );
    const quota = convertModelException(httpError(429, "slow down"), model);
    expect(quota).toBeInstanceOf(ModelQuotaExceededException);
    expect(quota.errorCode).toBe("MODEL_QUOTA_EXCEEDED");
    expect(quota.message).toContain("Reason: slow down");
  });

  test("keyword mapping: timeout and context length", () => {
    expect(
      convertModelException(new Error("request timeout after 30s"), "m"),
    ).toBeInstanceOf(ModelTimeoutException);
    const ctx = convertModelException(
      httpError(400, "This model's maximum context length is 8192"),
      "m",
    );
    expect(ctx).toBeInstanceOf(ModelContextLengthExceededException);
    expect(
      convertModelException(new Error("invalid api key provided"), "m"),
    ).toBeInstanceOf(UnauthorizedModelAccessException);
  });

  test("unrelated errors become UnknownAgentException with original message", () => {
    const converted = convertModelException(new Error("disk full"), "m");
    expect(converted).toBeInstanceOf(UnknownAgentException);
    expect(converted.message).toBe("disk full");
    expect(converted.errorCode).toBe("UNKNOWN_AGENT_ERROR");
  });

  test("model-related default is ModelExecutionException with details", () => {
    const converted = convertModelException(
      httpError(503, "upstream unavailable"),
      "gpt-5",
    );
    expect(converted).toBeInstanceOf(ModelExecutionException);
    expect((converted as ModelExecutionException).model).toBe("gpt-5");
    expect(converted.details["status_code"]).toBe(503);
    expect(converted.details["original_error_type"]).toBe("Error");
  });

  test("body error message extracted into Reason summary", () => {
    const err = Object.assign(new Error("wrapper"), {
      status_code: 500,
      body: { error: { message: "backend exploded badly" } },
    });
    const converted = convertModelException(err, "m");
    expect(converted.message).toContain("Reason: backend exploded badly");
  });

  test("unknown model defaults to 'unknown'", () => {
    const converted = convertModelException(httpError(500, "boom"));
    expect(converted.message).toContain("Model 'unknown' execution failed");
  });
});

describe("isModelRelatedError", () => {
  test("status_code presence qualifies, plain errors do not", () => {
    expect(isModelRelatedError(httpError(500, "x"))).toBe(true);
    expect(isModelRelatedError(new Error("token budget exhausted"))).toBe(true);
    expect(isModelRelatedError(new Error("file not found"))).toBe(false);
  });
});

describe("imagePixelLimitHint", () => {
  test("provider limit parsed from message", () => {
    const prev = process.env["QWENPAW_MAX_IMAGE_PIXELS"];
    delete process.env["QWENPAW_MAX_IMAGE_PIXELS"];
    try {
      const hint = imagePixelLimitHint(
        new Error("image exceeds maximum allowed pixels: 1,048,576"),
      );
      expect(hint).toContain("QWENPAW_MAX_IMAGE_PIXELS=1048576");
      expect(imagePixelLimitHint(new Error("plain failure"))).toBeNull();
      expect(imagePixelLimitHint(new Error("image file not found"))).toBeNull();
    } finally {
      if (prev !== undefined) process.env["QWENPAW_MAX_IMAGE_PIXELS"] = prev;
    }
  });

  test("getMaxImagePixels parsing", () => {
    expect(getMaxImagePixels(undefined)).toBe(0);
    expect(getMaxImagePixels("")).toBe(0);
    expect(getMaxImagePixels("123")).toBe(123);
    expect(() => getMaxImagePixels("abc")).toThrow(
      "must be zero or a positive integer",
    );
    expect(() => getMaxImagePixels("-5")).toThrow(
      "must be zero or a positive integer",
    );
  });
});
