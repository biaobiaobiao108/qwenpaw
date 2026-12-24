import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetchHandler } from "./server.ts";
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-ws-"));
  const project = join(dir, "project");
  const workspace = join(dir, "workspaces", "default");
  await Bun.$`mkdir -p ${project}/sub ${workspace}/memory`.quiet();
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: { default: { id: "default", workspace_dir: workspace } },
      },
    }),
  );
  await Bun.write(
    join(workspace, "agent.json"),
    JSON.stringify({
      id: "default",
      name: "Main",
      backend: "qwenpaw",
      project_dirs: [{ path: project }],
    }),
  );
  await Bun.write(join(project, "a.txt"), "alpha\nbeta\n");
  await Bun.write(join(project, "img.png"), new Uint8Array([0x89, 0x50]));
  await Bun.write(join(project, "sub", "b.md"), "# Title\n");
  await Bun.write(join(project, ".hidden"), "secret");
  await Bun.write(join(workspace, "SOUL.md"), "soul content");
  await Bun.write(join(workspace, "memory", "2026-01-01.md"), "today memory");
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
  });
  return { dir, project, workspace, handler };
}
const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request("http://localhost" + path, init));
const put = (
  body: unknown,
  headers: Record<string, string> = {},
): RequestInit => ({
  method: "PUT",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
describe("workspace file routes", () => {
  test("tree lists page, skips dotfiles, cursor paginates", async () => {
    const { handler } = await setup();
    const res = await call(handler, "/api/workspace/tree?path=&limit=2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      directory: string;
      entries: Array<Record<string, unknown>>;
      has_more: boolean;
      next_cursor: string | null;
    };
    expect(body.directory).toBe("");
    expect(body.entries.map((e) => e.name)).not.toContain(".hidden");
    expect(body.entries.map((e) => e.name)).toContain("sub");
    if (body.has_more) {
      expect(body.next_cursor).toBeTruthy();
      const page2 = (await (
        await call(
          handler,
          "/api/workspace/tree?path=&limit=2&cursor=" + body.next_cursor,
        )
      ).json()) as { entries: Array<Record<string, unknown>> };
      const names1 = body.entries.map((e) => e.name);
      expect(
        page2.entries.map((e) => e.name).some((n) => names1.includes(n)),
      ).toBe(false);
    }
    expect(
      (await call(handler, "/api/workspace/tree?cursor=!!!bad!!!")).status,
    ).toBe(400);
    expect((await call(handler, "/api/workspace/tree?path=../")).status).toBe(
      400,
    );
    expect(
      (await call(handler, "/api/workspace/tree?root=elsewhere")).status,
    ).toBe(400);
  });
  test("bound project root selection by absolute path", async () => {
    const { handler, project } = await setup();
    expect(
      (
        await call(
          handler,
          "/api/workspace/tree?root=project:" + encodeURIComponent(project),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          handler,
          "/api/workspace/tree?root=project:" + encodeURIComponent("/tmp"),
        )
      ).status,
    ).toBe(403);
  });
  test("tree creates a missing bound root instead of 404", async () => {
    const { handler, dir } = await setup();
    const missing = join(dir, "not-created-yet");
    await Bun.write(
      join(dir, "workspaces", "default", "agent.json"),
      JSON.stringify({
        id: "default",
        name: "Main",
        backend: "qwenpaw",
        project_dirs: [{ path: missing }],
      }),
    );
    const res = await call(
      handler,
      "/api/workspace/tree?root=project:" + encodeURIComponent(missing),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { entries: unknown[] }).entries).toEqual([]);
    expect(existsSync(missing)).toBe(true);
    const sub = await call(
      handler,
      "/api/workspace/tree?path=nope&root=project:" +
        encodeURIComponent(missing),
    );
    expect(sub.status).toBe(404);
  });
  test("file-metadata, file-content chunk and optimistic save", async () => {
    const { handler, project } = await setup();
    const meta = (await (
      await call(handler, "/api/workspace/file-metadata?path=a.txt")
    ).json()) as Record<string, unknown>;
    expect(meta.path).toBe("a.txt");
    expect(meta.size).toBe(11);
    expect(String(meta.etag)).toMatch(/^W\//);
    const chunk = (await (
      await call(
        handler,
        "/api/workspace/file-content?path=a.txt&offset=6&limit=4",
      )
    ).json()) as Record<string, unknown>;
    expect(chunk.content).toBe("beta");
    expect(chunk.eof).toBe(false);
    expect(chunk.next_offset).toBe(10);
    const stale = await call(
      handler,
      "/api/workspace/file-content?path=a.txt",
      put({ content: "x" }, { "If-Match": 'W/"0-0"' }),
    );
    expect(stale.status).toBe(409);
    const saved = await call(
      handler,
      "/api/workspace/file-content?path=a.txt",
      put(
        { content: "alpha\nbeta\ngamma\n" },
        { "If-Match": String(meta.etag) },
      ),
    );
    expect(saved.status).toBe(200);
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe(
      "alpha\nbeta\ngamma\n",
    );
  });
  test("file-download streams with disposition and etag", async () => {
    const { handler } = await setup();
    const res = await call(handler, "/api/workspace/file-download?path=a.txt");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("alpha\nbeta\n");
    expect(res.headers.get("content-disposition")).toContain("a.txt");
    expect(res.headers.get("etag")).toMatch(/^W\//);
  });
  test("code-files list/read/write incl 304 and binary preview", async () => {
    const { handler, project } = await setup();
    const list = (await (
      await call(handler, "/api/workspace/code-files")
    ).json()) as Array<Record<string, unknown>>;
    const paths = list.map((f) => f.path);
    expect(paths).toContain("a.txt");
    expect(paths).toContain("sub/b.md");
    expect(paths).not.toContain(".hidden");
    const read = await call(handler, "/api/workspace/code-files/a.txt");
    expect(read.status).toBe(200);
    const etag = read.headers.get("etag")!;
    expect(
      (
        await call(handler, "/api/workspace/code-files/a.txt", {
          headers: { "If-None-Match": etag },
        })
      ).status,
    ).toBe(304);
    expect(
      (
        await call(
          handler,
          "/api/workspace/code-files/sub/new.txt",
          put({ content: "created" }),
        )
      ).status,
    ).toBe(200);
    expect(readFileSync(join(project, "sub", "new.txt"), "utf8")).toBe(
      "created",
    );
    const binary = await call(handler, "/api/workspace/binary-files/img.png");
    expect(binary.status).toBe(200);
    expect(binary.headers.get("content-type")).toBe("image/png");
    expect(
      (await call(handler, "/api/workspace/binary-files/a.txt")).status,
    ).toBe(415);
  });
  test("md working files and memory files roundtrip", async () => {
    const { handler, workspace } = await setup();
    const list = (await (
      await call(handler, "/api/workspace/files")
    ).json()) as Array<Record<string, unknown>>;
    expect(list.map((f) => f.filename)).toContain("SOUL.md");
    const read = (await (
      await call(handler, "/api/workspace/files/SOUL")
    ).json()) as Record<string, unknown>;
    expect(read.content).toBe("soul content");
    expect((await call(handler, "/api/workspace/files/NOPE")).status).toBe(404);
    const heartbeat = await call(handler, "/api/workspace/files/HEARTBEAT.md");
    expect(heartbeat.status).toBe(200);
    expect(((await heartbeat.json()) as Record<string, unknown>).content).toBe(
      "",
    );
    expect(
      (await call(handler, "/api/workspace/files/..%2Fsecret")).status,
    ).not.toBe(200);
    const memList = (await (
      await call(handler, "/api/workspace/memory")
    ).json()) as Array<Record<string, unknown>>;
    expect(memList.length).toBeGreaterThan(0);
    const memRead = (await (
      await call(handler, "/api/workspace/memory/2026-01-01?section=daily")
    ).json()) as Record<string, unknown>;
    expect(memRead.content).toBe("today memory");
    expect(
      (
        await call(
          handler,
          "/api/workspace/memory/2026-01-02?section=daily",
          put({ content: "new memory" }),
        )
      ).status,
    ).toBe(200);
    expect(existsSync(join(workspace, "memory", "2026-01-02.md"))).toBe(true);
  });
});
function uploadInit(
  entries: Array<[string, string]>,
  query: string,
): RequestInit {
  const form = new FormData();
  for (const [name, content] of entries)
    form.append("files", new File([content], name));
  void query;
  return { method: "POST", body: form };
}
describe("workspace html-file-uri", () => {
  test("resolves html uri and rejects other types", async () => {
    const s = await setup();
    await Bun.write(join(s.project, "page.html"), "<p>hi</p>");
    await Bun.write(join(s.project, "note.htm"), "<p>hi</p>");
    const res = await call(
      s.handler,
      "/api/workspace/html-file-uri?path=page.html",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { uri: string };
    expect(body.uri.startsWith("file://")).toBe(true);
    expect(decodeURIComponent(body.uri).endsWith("/page.html")).toBe(true);
    expect(
      (await call(s.handler, "/api/workspace/html-file-uri?path=a.txt")).status,
    ).toBe(400);
    expect(
      (await call(s.handler, "/api/workspace/html-file-uri?path=missing.html"))
        .status,
    ).toBe(404);
    expect(
      (
        await call(
          s.handler,
          "/api/workspace/html-file-uri?path=..%2Fpage.html",
        )
      ).status,
    ).toBe(400);
    expect(
      (await call(s.handler, "/api/workspace/html-file-uri?path=note.htm"))
        .status,
    ).toBe(200);
  });
});
describe("workspace file-upload", () => {
  test("uploads files into a subdirectory", async () => {
    const s = await setup();
    const res = await call(
      s.handler,
      "/api/workspace/file-upload?path=sub",
      uploadInit(
        [
          ["up1.txt", "one"],
          ["up2.md", "two"],
        ],
        "",
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      files: Array<{
        name: string;
        path: string;
        size: number;
        status: string;
      }>;
    };
    expect(body.files.map((f) => f.status)).toEqual(["uploaded", "uploaded"]);
    expect(body.files.map((f) => f.path)).toEqual([
      "sub/up1.txt",
      "sub/up2.md",
    ]);
    expect(readFileSync(join(s.project, "sub", "up1.txt"), "utf8")).toBe("one");
    expect(readFileSync(join(s.project, "sub", "up2.md"), "utf8")).toBe("two");
  });
  test("conflict policies: 409, skip, rename, overwrite", async () => {
    const s = await setup();
    const first = await call(
      s.handler,
      "/api/workspace/file-upload?path=sub",
      uploadInit([["dup.txt", "v1"]], ""),
    );
    expect(first.status).toBe(200);
    const clash = await call(
      s.handler,
      "/api/workspace/file-upload?path=sub",
      uploadInit([["dup.txt", "v2"]], ""),
    );
    expect(clash.status).toBe(409);
    const clashBody = (await clash.json()) as {
      detail: { code: string; files: string[] };
    };
    expect(clashBody.detail.code).toBe("upload_conflict");
    expect(clashBody.detail.files).toEqual(["dup.txt"]);
    expect(readFileSync(join(s.project, "sub", "dup.txt"), "utf8")).toBe("v1");
    const skipped = await call(
      s.handler,
      "/api/workspace/file-upload?path=sub&conflict=skip",
      uploadInit([["dup.txt", "v2"]], ""),
    );
    const skipBody = (await skipped.json()) as {
      files: Array<{ status: string }>;
    };
    expect(skipBody.files[0]?.status).toBe("skipped");
    expect(readFileSync(join(s.project, "sub", "dup.txt"), "utf8")).toBe("v1");
    const renamed = await call(
      s.handler,
      "/api/workspace/file-upload?path=sub&conflict=rename",
      uploadInit([["dup.txt", "v2"]], ""),
    );
    const renBody = (await renamed.json()) as {
      files: Array<{ path: string; status: string }>;
    };
    expect(renBody.files[0]?.status).toBe("uploaded");
    expect(renBody.files[0]?.path).toBe("sub/dup (1).txt");
    expect(readFileSync(join(s.project, "sub", "dup (1).txt"), "utf8")).toBe(
      "v2",
    );
    const over = await call(
      s.handler,
      "/api/workspace/file-upload?path=sub&conflict=overwrite",
      uploadInit([["dup.txt", "v3"]], ""),
    );
    expect(over.status).toBe(200);
    expect(readFileSync(join(s.project, "sub", "dup.txt"), "utf8")).toBe("v3");
    const badPolicy = await call(
      s.handler,
      "/api/workspace/file-upload?path=sub&conflict=explode",
      uploadInit([["x.txt", "x"]], ""),
    );
    expect(badPolicy.status).toBe(400);
  });
  test("rejects reserved names and missing directory", async () => {
    const s = await setup();
    const reserved = await call(
      s.handler,
      "/api/workspace/file-upload?path=sub",
      uploadInit([["CON.txt", "x"]], ""),
    );
    expect(reserved.status).toBe(400);
    const missing = await call(
      s.handler,
      "/api/workspace/file-upload?path=nope",
      uploadInit([["x.txt", "x"]], ""),
    );
    expect(missing.status).toBe(404);
    const dupInBatch = await call(
      s.handler,
      "/api/workspace/file-upload?path=sub",
      uploadInit(
        [
          ["same.txt", "1"],
          ["same.txt", "2"],
        ],
        "",
      ),
    );
    expect(dupInBatch.status).toBe(409);
    expect(existsSync(join(s.project, "sub", "same.txt"))).toBe(false);
  });
});
describe("workspace watch SSE", () => {
  test("emits connected then file_change for a new file", async () => {
    const s = await setup();
    const res = await call(s.handler, "/api/workspace/watch");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    if (!res.body) throw new Error("watch response has no body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const pump = (async () => {
      while (buffer.indexOf("newfile.txt") < 0) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    })();
    await Bun.write(join(s.project, "newfile.txt"), "fresh");
    const raced = await Promise.race([
      pump.then(() => "ok" as const),
      Bun.sleep(5000).then(() => "timeout" as const),
    ]);
    expect(buffer).toContain('{"type": "connected"}');
    expect(raced).toBe("ok");
    expect(buffer).toContain("file_change");
    expect(buffer).toContain("newfile.txt");
    await reader.cancel().catch(() => undefined);
    res.body.cancel().catch(() => undefined);
  });
});
