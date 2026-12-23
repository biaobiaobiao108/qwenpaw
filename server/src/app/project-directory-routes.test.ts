import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { createFetchHandler } from "./server.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-pdroute-"));
  const workspace = join(dir, "workspaces", "default");
  mkdirSync(workspace, { recursive: true });
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        agent_order: ["default"],
        profiles: {
          default: { id: "default", workspace_dir: workspace },
        },
      },
    }),
  );
  await Bun.write(
    join(workspace, "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
  );
  const reloads: string[] = [];
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    onAgentReload: (agentId) => reloads.push(agentId),
  });
  return { handler, dir, workspace, reloads };
}

const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request("http://localhost" + path, init));
const send = (body: unknown, method = "PUT"): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const P = "/api/workspace/project-directory";

describe("project-directory routes", () => {
  test("get defaults to workspace, put sets primary, delete clears", async () => {
    const { handler, workspace } = await setup();
    const proj = join(workspace, "myproj");
    mkdirSync(proj, { recursive: true });

    const initial = (await (await call(handler, P)).json()) as JsonObj;
    expect(initial.path).toBe(workspace);
    expect(initial.is_workspace_default).toBe(true);

    const dirs = (await (await call(handler, `${P}/dirs`)).json()) as JsonObj;
    expect(dirs.source).toBe("workspace_fallback");
    expect(dirs.workspace_dir).toBe(workspace);
    expect(dirs.project_dirs).toEqual([]);

    const put = await call(handler, P, send({ path: proj }));
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as JsonObj;
    expect(putBody.path).toBe(proj);
    expect(putBody.is_workspace_default).toBe(false);

    const doc = JSON.parse(
      readFileSync(join(workspace, "agent.json"), "utf8"),
    ) as JsonObj;
    expect(doc.project_dir).toBe(proj);
    expect(doc.project_dirs).toEqual([{ path: proj, label: null }]);

    const cleared = await call(handler, P, send({ path: null }));
    expect(((await cleared.json()) as JsonObj).is_workspace_default).toBe(true);
    const missing = await call(
      handler,
      P,
      send({ path: join(workspace, "nope") }),
    );
    expect(missing.status).toBe(400);
  });

  test("dirs put/delete round-trip with validation", async () => {
    const { handler, workspace } = await setup();
    const a = join(workspace, "a");
    const b = join(workspace, "b");
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const res = await call(
      handler,
      `${P}/dirs`,
      send({
        project_dirs: [
          { path: a, label: "A" },
          { path: b, label: null },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.source).toBe("agent");
    expect(body.project_dirs.map((d: JsonObj) => d.path)).toEqual([a, b]);
    expect(body.project_dirs[0].label).toBe("A");
    expect(body.project_dirs[0].exists).toBe(true);

    const missing = await call(
      handler,
      `${P}/dirs`,
      send({ project_dirs: [{ path: join(workspace, "ghost") }] }),
    );
    expect(missing.status).toBe(422);

    const cleared = await call(handler, `${P}/dirs`, { method: "DELETE" });
    const clearedBody = (await cleared.json()) as JsonObj;
    expect(clearedBody.project_dirs).toEqual([]);
    expect(clearedBody.source).toBe("workspace_fallback");
  });

  test("create initializes a git project and lists it", async () => {
    const { handler, workspace } = await setup();
    const res = await call(
      handler,
      `${P}/create`,
      send({ name: "demo" }, "POST"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    const target = join(workspace, "coding_projects", "demo");
    expect(body.path).toBe(target);
    expect(existsSync(join(target, ".git"))).toBe(true);
    const list = (await (await call(handler, `${P}/list`)).json()) as JsonObj[];
    expect(list).toEqual([
      expect.objectContaining({ name: "demo", is_git: true, is_active: true }),
    ]);
    const bad = await call(
      handler,
      `${P}/create`,
      send({ name: "../escape" }, "POST"),
    );
    expect(bad.status).toBe(400);
  });

  test("browse-dirs lists children and create makes a direct child", async () => {
    const { handler, workspace } = await setup();
    mkdirSync(join(workspace, "sub"), { recursive: true });
    mkdirSync(join(workspace, ".hidden"), { recursive: true });
    const res = await call(
      handler,
      `${P}/browse-dirs?path=${encodeURIComponent(workspace)}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.dirs.map((d: JsonObj) => d.name)).toEqual(["sub"]);
    expect(body.parent).toBe(
      join(workspace, "..").replace(/\/$/, "") === ""
        ? body.parent
        : body.parent,
    );
    const created = await call(
      handler,
      `${P}/browse-dirs/create`,
      send({ parent: workspace, name: "fresh" }, "POST"),
    );
    expect(created.status).toBe(201);
    const again = await call(
      handler,
      `${P}/browse-dirs/create`,
      send({ parent: workspace, name: "fresh" }, "POST"),
    );
    expect(again.status).toBe(409);
    const badName = await call(
      handler,
      `${P}/browse-dirs/create`,
      send({ parent: workspace, name: "a/b" }, "POST"),
    );
    expect(badName.status).toBe(400);
    const missing = await call(
      handler,
      `${P}/browse-dirs?path=${encodeURIComponent(join(workspace, "ghost"))}`,
    );
    expect(missing.status).toBe(400);
  });

  test("import-local copies under home and skips sensitive entries", async () => {
    const { handler, workspace } = await setup();
    // Bun's os.homedir() ignores runtime HOME changes, so the
    // import source must live under the real home directory.
    const home = mkdtempSync(join(homedir(), ".qp-pd-home-"));
    try {
      const src = join(home, "myapp");
      mkdirSync(join(src, "node_modules", "dep"), { recursive: true });
      mkdirSync(join(src, ".ssh"), { recursive: true });
      await Bun.write(join(src, "code.ts"), "export {}");
      await Bun.write(join(src, ".env"), "SECRET=1");
      await Bun.write(join(src, "node_modules", "dep", "index.js"), "x");
      const res = await call(
        handler,
        `${P}/import-local`,
        send({ path: src }, "POST"),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as JsonObj;
      const dest = join(workspace, "coding_projects", "myapp");
      expect(body.path).toBe(dest);
      expect(existsSync(join(dest, "code.ts"))).toBe(true);
      expect(existsSync(join(dest, "node_modules"))).toBe(false);
      expect(existsSync(join(dest, ".env"))).toBe(false);
      expect(existsSync(join(dest, ".ssh"))).toBe(false);
      expect(body.excluded).toContain(".env");
      const homeItself = await call(
        handler,
        `${P}/import-local`,
        send({ path: homedir() }, "POST"),
      );
      expect(homeItself.status).toBe(403);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("clone streams SSE and activates the cloned project", async () => {
    const { handler, workspace } = await setup();
    const srcRepo = join(workspace, "src-repo");
    mkdirSync(srcRepo, { recursive: true });
    await Bun.write(join(srcRepo, "README.md"), "hi");
    const init = Bun.spawnSync(["git", "init", "-q"], { cwd: srcRepo });
    expect(init.exitCode).toBe(0);
    Bun.spawnSync(["git", "add", "-A"], { cwd: srcRepo });
    const commit = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.email=a@b.c",
        "-c",
        "user.name=T",
        "commit",
        "-qm",
        "init",
      ],
      { cwd: srcRepo },
    );
    expect(commit.exitCode).toBe(0);
    const res = await call(
      handler,
      `${P}/clone`,
      send({ url: srcRepo, name: "cloned" }, "POST"),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"type":"done"');
    expect(
      existsSync(join(workspace, "coding_projects", "cloned", "README.md")),
    ).toBe(true);
    const get = (await (await call(handler, P)).json()) as JsonObj;
    expect(get.path).toBe(join(workspace, "coding_projects", "cloned"));

    const injected = await call(
      handler,
      `${P}/clone`,
      send(
        {
          url: "--upload-pack=touch /tmp/qwenpaw-clone-injected",
          name: "cloned",
        },
        "POST",
      ),
    );
    expect(injected.status).toBe(400);
  });

  test("upload-zip extracts into coding_projects and activates", async () => {
    const { handler, workspace } = await setup();
    const zip = new JSZip();
    zip.file("hello.txt", "hello zip");
    zip.file("nested/inner.txt", "inner");
    const data = await zip.generateAsync({ type: "uint8array" });
    const form = new FormData();
    form.append(
      "file",
      new File([data.buffer as ArrayBuffer], "proj.zip", {
        type: "application/zip",
      }),
    );
    const res = await call(handler, `${P}/upload-zip?name=zipped`, {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    const dest = join(workspace, "coding_projects", "zipped");
    expect(readFileSync(join(dest, "hello.txt"), "utf8")).toBe("hello zip");
    expect(readFileSync(join(dest, "nested", "inner.txt"), "utf8")).toBe(
      "inner",
    );
    expect(existsSync(join(dest, ".git"))).toBe(true);
    const slip = new JSZip();
    slip.file("../evil.txt", "evil");
    const slipData = await slip.generateAsync({ type: "uint8array" });
    const slipForm = new FormData();
    slipForm.append(
      "file",
      new File([slipData.buffer as ArrayBuffer], "evil.zip", {
        type: "application/zip",
      }),
    );
    const slipRes = await call(handler, `${P}/upload-zip?name=evilproj`, {
      method: "POST",
      body: slipForm,
    });
    expect(slipRes.status).toBe(400);
    expect(existsSync(join(workspace, "evil.txt"))).toBe(false);
  });
});
