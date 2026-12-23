import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import { EnvStore } from "./store.ts";

function makeStore() {
  const workingDir = mkdtempSync(join(tmpdir(), "qp-envs-"));
  const secretDir = join(workingDir, "secret");
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(
    join(secretDir, ".master_key"),
    "00".repeat(16) + "11".repeat(16),
    "utf8",
  );
  const secrets = new SecretStore(secretDir, {
    QWENPAW_DISABLE_KEYRING: "1",
  });
  return {
    workingDir,
    secretDir,
    secrets,
    store: new EnvStore(workingDir, secrets, secretDir),
  };
}

describe("env store decrypt failures", () => {
  test("undecryptable entry throws and envs.json is not quarantined away", () => {
    const { secretDir, secrets, store } = makeStore();
    const good = secrets.encrypt("value-1");
    const bad = secrets.encrypt("value-2").slice(0, -4) + "BBBB";
    writeFileSync(
      join(secretDir, "envs.json"),
      JSON.stringify({ GOOD: good, BAD: bad }),
      "utf8",
    );
    expect(() => store.loadSync()).toThrow(/Failed to decrypt/);
    expect(existsSync(join(secretDir, "envs.json"))).toBe(true);
    expect(readdirSync(secretDir).some((n) => n.includes("quarantine"))).toBe(
      false,
    );
  });
});
