import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "../../backup/zip.ts";
import { SkillsError } from "./models.ts";
import {
  ConfigurationException,
  SkillImportCancelled,
  clearGithubCacheForTests,
  httpFetch,
  installSkillFromHub,
  lobehubZipToBundle,
  prepareInstallPayload,
  resetHubFetch,
  searchHubSkills,
  setHubFetch,
} from "./hub.ts";
import { SkillService } from "./workspace-service.ts";

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-hub-"));
  for (const key of [
    "QWENPAW_SKILLS_HUB_HTTP_RETRIES",
    "QWENPAW_SKILLS_HUB_HTTP_BACKOFF_BASE",
    "QWENPAW_SKILLS_HUB_HTTP_BACKOFF_CAP",
    "QWENPAW_GITHUB_CACHE_TTL",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env["QWENPAW_SKILLS_HUB_HTTP_RETRIES"] = "2";
  process.env["QWENPAW_SKILLS_HUB_HTTP_BACKOFF_BASE"] = "0.1";
  process.env["QWENPAW_SKILLS_HUB_HTTP_BACKOFF_CAP"] = "0.5";
  clearGithubCacheForTests();
});

afterEach(() => {
  resetHubFetch();
  clearGithubCacheForTests();
  rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function buildZip(entries: Array<{ name: string; data?: string }>): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, "utf8");
    const data = Buffer.from(e.data ?? "", "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBytes.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cdStart = offset;
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(cdStart, 16);
  return new Uint8Array(Buffer.concat([...parts, cd, end]));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("hub httpFetch", () => {
  test("retries retryable statuses with backoff then succeeds", async () => {
    let calls = 0;
    setHubFetch(async () => {
      calls += 1;
      if (calls < 3) return new Response("busy", { status: 503 });
      return jsonResponse({ ok: true });
    });
    const body = await httpFetch("https://clawhub.ai/api/v1/search");
    expect(calls).toBe(3);
    expect(JSON.parse(new TextDecoder().decode(body))).toEqual({ ok: true });
  });

  test("429 and 5xx surface SkillsError after retries", async () => {
    setHubFetch(async () => new Response("slow down", { status: 429 }));
    await expect(httpFetch("https://clawhub.ai/x")).rejects.toThrow(
      "Hub returned 429 (Too Many Requests) after 2 retries. Try again later.",
    );
    setHubFetch(async () => new Response("boom", { status: 500 }));
    await expect(httpFetch("https://clawhub.ai/x")).rejects.toThrow(
      "Hub returned 500 after 2 retries. Try again later.",
    );
  });

  test("github 403 rate limit and 409 ambiguous slug mapping", async () => {
    setHubFetch(async () =>
      jsonResponse({ message: "API rate limit exceeded" }, 403),
    );
    await expect(httpFetch("https://api.github.com/repos/o/r")).rejects.toThrow(
      "GitHub API rate limit exceeded. Set GITHUB_TOKEN to increase the limit, then retry.",
    );
    setHubFetch(async () =>
      jsonResponse({ code: "AMBIGUOUS_SKILL_SLUG", message: "pick one" }, 409),
    );
    let caught: unknown = null;
    try {
      await httpFetch("https://clawhub.ai/api/v1/skills/x");
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(SkillsError);
    expect((caught as Error).message).toContain("AMBIGUOUS_SKILL_SLUG");
    expect((caught as Error).message).toContain("pick one");
  });

  test("max_bytes must be positive; content-length over limit rejects", async () => {
    setHubFetch(async () => new Response("x", { status: 200 }));
    await expect(
      httpFetch("https://clawhub.ai/x", { maxBytes: 0 }),
    ).rejects.toBeInstanceOf(ConfigurationException);
    setHubFetch(
      async () =>
        new Response("123456", {
          status: 200,
          headers: { "content-length": "6" },
        }),
    );
    await expect(
      httpFetch("https://clawhub.ai/x", { maxBytes: 3 }),
    ).rejects.toThrow("exceeds limit 3");
  });
});

describe("searchHubSkills", () => {
  test("normalizes items with owner handles and canonical urls", async () => {
    setHubFetch(async (url) => {
      expect(String(url)).toContain("/api/v1/search");
      return jsonResponse([
        {
          slug: "alpha",
          displayName: "Alpha",
          summary: "First skill",
          owner: { handle: "bob", displayName: "Bob L", image: "http://img" },
        },
        { name: "beta", canonicalUrl: "/bob/skills/beta" },
        { description: "no slug or name" },
      ]);
    });
    const results = await searchHubSkills("alp", { limit: 5 });
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      slug: "alpha",
      name: "Alpha",
      description: "First skill",
      version: "",
      sourceUrl: "https://clawhub.ai/bob/skills/alpha",
      author: "Bob L",
      iconUrl: "http://img",
    });
    expect(results[1]?.sourceUrl).toBe("https://clawhub.ai/bob/skills/beta");
  });
});

describe("lobehubZipToBundle", () => {
  test("keeps root and references/scripts files, skips nested extras", async () => {
    const zip = buildZip([
      {
        name: "SKILL.md",
        data: "---\nname: lobey\ndescription: L\n---\n\nL\n",
      },
      { name: "references/r.md", data: "ref\n" },
      { name: "deep/nested/x.txt", data: "skip\n" },
    ]);
    const bundle = await lobehubZipToBundle("ident1", zip);
    expect(bundle["name"]).toBe("lobey");
    const files = bundle["files"] as Record<string, string>;
    expect(Object.keys(files).sort()).toEqual(["SKILL.md", "references/r.md"]);
  });
});

describe("installSkillFromHub", () => {
  test("clawhub slug flow installs into the workspace", async () => {
    const md = "---\nname: clawdy\ndescription: C\n---\n\nClaw body.\n";
    setHubFetch(async (url) => {
      const u = String(url);
      if (u.includes("/api/v1/skills/clawdy/versions/")) {
        return jsonResponse({
          version: { version: "1.0.0", files: [{ path: "SKILL.md" }] },
        });
      }
      if (u.includes("/api/v1/skills/clawdy/file")) {
        return new Response(md, { status: 200 });
      }
      if (u.includes("/api/v1/skills/clawdy")) {
        return jsonResponse({
          skill: { slug: "clawdy", displayName: "clawdy" },
          latestVersion: { version: "1.0.0" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    const wsDir = join(dir, "ws");
    const result = await installSkillFromHub({
      workspaceDir: wsDir,
      bundleUrl: "https://clawhub.ai/clawdy",
      enable: true,
    });
    expect(result.name).toBe("clawdy");
    expect(result.enabled).toBe(true);
    expect(result.installedFrom).toBe("clawhub");
    const svc = new SkillService(wsDir);
    expect(svc.listAllSkills().map((s) => s.name)).toEqual(["clawdy"]);
    expect(svc.listAvailableSkills().map((s) => s.name)).toEqual(["clawdy"]);
  });

  test("github tree url flow installs via contents API", async () => {
    const md = "---\nname: foo\ndescription: F\n---\n\nFoo body.\n";
    const b64 = Buffer.from(md, "utf8").toString("base64");
    setHubFetch(async (url) => {
      const u = String(url);
      if (u === "https://api.github.com/repos/owner/repo") {
        return jsonResponse({
          full_name: "owner/repo",
          default_branch: "main",
        });
      }
      if (
        u.includes("/contents/skills%2Ffoo%2FSKILL.md") ||
        u.includes("/contents/skills/foo/SKILL.md")
      ) {
        return jsonResponse({ type: "file", content: b64 });
      }
      if (u.includes("/contents/skills/foo")) {
        return jsonResponse([]);
      }
      if (u.includes("/contents/")) {
        return new Response("not found", { status: 404 });
      }
      return new Response("unexpected " + u, { status: 500 });
    });
    const wsDir = join(dir, "ws-gh");
    const result = await installSkillFromHub({
      workspaceDir: wsDir,
      bundleUrl: "https://github.com/owner/repo/tree/main/skills/foo",
    });
    expect(result.name).toBe("foo");
    expect(result.installedFrom).toBe("github");
    expect(result.sourceUrl).toBe("https://github.com/owner/repo");
    const manifest = JSON.parse(
      readFileSync(join(wsDir, "skill.json"), "utf8"),
    ) as { skills: Record<string, { installed_from?: string }> };
    expect(manifest.skills["foo"]?.installed_from).toBe("github");
  });

  test("conflict raises SkillConflictError with hub conflict detail", async () => {
    const md = "---\nname: clawdy\ndescription: C\n---\n\nClaw body.\n";
    setHubFetch(async (url) => {
      const u = String(url);
      if (u.includes("/file")) return new Response(md, { status: 200 });
      if (u.includes("/versions/")) {
        return jsonResponse({
          version: { version: "1", files: [{ path: "SKILL.md" }] },
        });
      }
      return jsonResponse({
        skill: { slug: "clawdy", displayName: "clawdy" },
        latestVersion: { version: "1" },
      });
    });
    const wsDir = join(dir, "ws-conflict");
    await installSkillFromHub({
      workspaceDir: wsDir,
      bundleUrl: "https://clawhub.ai/clawdy",
    });
    let caught: unknown = null;
    try {
      await installSkillFromHub({
        workspaceDir: wsDir,
        bundleUrl: "https://clawhub.ai/clawdy",
      });
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(SkillsError);
    const detail = (caught as { detail?: Record<string, unknown> }).detail;
    expect(detail?.["reason"]).toBe("conflict");
    expect(detail?.["skill_name"]).toBe("clawdy");
  });

  test("invalid bundle url and cancellation guards", async () => {
    await expect(
      prepareInstallPayload({ bundleUrl: "not-a-url", version: "" }),
    ).rejects.toBeInstanceOf(ConfigurationException);
    setHubFetch(async () => jsonResponse({}));
    await expect(
      installSkillFromHub({
        workspaceDir: join(dir, "ws-cancel"),
        bundleUrl: "https://clawhub.ai/clawdy",
        cancelChecker: () => true,
      }),
    ).rejects.toBeInstanceOf(SkillImportCancelled);
  });
});
