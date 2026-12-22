import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const skillsDir = join(import.meta.dir, "skills");
const mdFilesDir = join(import.meta.dir, "md-files");

function fileSet(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(root, full));
    }
  };
  walk(root);
  return out.sort();
}

describe("bilingual skills parity", () => {
  test("every -en skill has a -zh twin with identical file set", () => {
    const names = readdirSync(skillsDir).sort();
    const ens = names.filter((n) => n.endsWith("-en"));
    const zhs = names.filter((n) => n.endsWith("-zh"));
    expect(ens.length).toBeGreaterThan(0);
    expect(zhs).toEqual(ens.map((n) => `${n.slice(0, -3)}-zh`));
    for (const en of ens) {
      const zh = `${en.slice(0, -3)}-zh`;
      expect(fileSet(join(skillsDir, zh)), en).toEqual(
        fileSet(join(skillsDir, en)),
      );
    }
  });

  test("scripts/ files are byte-identical across languages", () => {
    for (const en of readdirSync(skillsDir).filter((n) => n.endsWith("-en"))) {
      const zh = `${en.slice(0, -3)}-zh`;
      const enScripts = join(skillsDir, en, "scripts");
      if (!existsSync(enScripts)) continue;
      for (const rel of fileSet(enScripts)) {
        const a = readFileSync(join(enScripts, rel));
        const b = readFileSync(join(skillsDir, zh, "scripts", rel));
        expect(a.equals(b), `${en}/scripts/${rel}`).toBe(true);
      }
    }
  });

  test("md-files en/zh file sets match", () => {
    expect(fileSet(join(mdFilesDir, "zh"))).toEqual(
      fileSet(join(mdFilesDir, "en")),
    );
  });
});
