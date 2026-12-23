import { describe, expect, test } from "bun:test";
import {
  filterEnvForChild,
  isAllowedChildEnvKey,
  isSecretEnvKey,
} from "./child-env.ts";

describe("child env filtering", () => {
  test("keeps runtime basics and operator vars, drops app and secret-shaped vars", () => {
    const out = filterEnvForChild({
      PATH: "/usr/bin",
      HOME: "/root",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      XDG_RUNTIME_DIR: "/run/user/0",
      MY_CUSTOM_SETTING: "operator-set",
      QWENPAW_AUTH_PASSWORD: "hunter2",
      QWENPAW_AUTH_USERNAME: "admin",
      QWENPAW_RUNTIME_INTERNAL_TOKEN: "rt-secret",
      QWENPAW_SECRET_DIR: "/app/working.secret",
      QWENPAW_WORKING_DIR: "/app/working",
      QWENPAW_LLM_RATE_LIMIT_JITTER: "1",
      OPENAI_API_KEY: "sk-host",
      AWS_SECRET_ACCESS_KEY: "aws-host",
      GITHUB_TOKEN: "gh-host",
      EMPTY: "",
      UNDEF: undefined,
    });
    expect(out.PATH).toBe("/usr/bin");
    expect(out.LANG).toBe("C.UTF-8");
    expect(out.MY_CUSTOM_SETTING).toBe("operator-set");
    expect(out.OPENAI_API_KEY).toBeUndefined();
    expect(out.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.QWENPAW_AUTH_PASSWORD).toBeUndefined();
    expect(out.QWENPAW_AUTH_USERNAME).toBeUndefined();
    expect(out.QWENPAW_RUNTIME_INTERNAL_TOKEN).toBeUndefined();
    expect(out.QWENPAW_SECRET_DIR).toBeUndefined();
    expect(out.QWENPAW_WORKING_DIR).toBeUndefined();
    expect(out.QWENPAW_LLM_RATE_LIMIT_JITTER).toBeUndefined();
    expect(out.EMPTY).toBe("");
    expect(out.UNDEF).toBeUndefined();
  });

  test("extra bindings bypass the secret-shape list but not blocked keys", () => {
    const out = filterEnvForChild(
      {},
      { GOOD: "1", APP_API_KEY: "explicit", QWENPAW_AUTH_PASSWORD: "x" },
    );
    expect(out).toEqual({ GOOD: "1", APP_API_KEY: "explicit" });
  });

  test("allowlist predicate", () => {
    expect(isAllowedChildEnvKey("PATH")).toBe(true);
    expect(isAllowedChildEnvKey("QWENPAW_SECRET_DIR")).toBe(false);
    expect(isAllowedChildEnvKey("SOME_API_KEY")).toBe(false);
    expect(isSecretEnvKey("my_password")).toBe(true);
    expect(isSecretEnvKey("MY_CUSTOM_SETTING")).toBe(false);
  });
});
