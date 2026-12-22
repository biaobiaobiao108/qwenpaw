// Port of agents/skill_system/runtime_cache.py: cached parsing of runtime
// SKILL.md files. Python uses the file snapshot cache for signatures; TS
//Stat-based signatures (mtimeMs/size/ino) give the same hit/miss behavior.

import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseFrontmatter, singleLineLogValue } from "./store.ts";

export interface RuntimeSkill {
  name: string;
  description: string;
  dir: string;
  markdown: string;
  updatedAt: number;
}

interface ParsedEntry {
  signature: string;
  record: Omit<RuntimeSkill, "dir"> | null;
  byteSize: number;
}

export class RuntimeSkillCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, ParsedEntry>();
  private bytes = 0;

  constructor(opts: { maxEntries?: number; maxBytes?: number } = {}) {
    const maxEntries = opts.maxEntries ?? 256;
    const maxBytes = opts.maxBytes ?? 32 * 1024 * 1024;
    if (maxEntries <= 0 || maxBytes <= 0) {
      throw new Error("cache limits must be positive");
    }
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  private parse(skillDir: string): Omit<RuntimeSkill, "dir"> | null {
    const skillMd = join(skillDir, "SKILL.md");
    const data = readFileSync(skillMd);
    const st = statSync(skillMd);
    const signature = `${st.mtimeMs}:${st.size}:${st.ino}`;
    const key = resolve(skillMd);
    const cached = this.entries.get(key);
    if (cached && cached.signature === signature) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.record;
    }
    let record: Omit<RuntimeSkill, "dir"> | null;
    try {
      const content = new TextDecoder("utf-8", { fatal: true })
        .decode(data)
        .replaceAll("\r\n", "\n")
        .replaceAll("\r", "\n");
      const post = parseFrontmatter(content);
      const name = post.metadata["name"];
      const description = post.metadata["description"];
      if (!name || !description) {
        console.warn(
          `SKILL.md in ${singleLineLogValue(skillDir)} is missing required fields (name or description). Skipping.`,
        );
        record = null;
      } else {
        record = {
          name: String(name),
          description: String(description),
          markdown: post.content,
          updatedAt: st.mtimeMs / 1000,
        };
      }
    } catch (exc) {
      console.warn(
        `Failed to load skill from ${singleLineLogValue(skillDir)}: ${singleLineLogValue(exc)}`,
      );
      record = null;
    }
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.bytes -= previous.byteSize;
    }
    const parsed: ParsedEntry = {
      signature,
      record,
      byteSize: data.length,
    };
    if (parsed.byteSize <= this.maxBytes) {
      this.entries.set(key, parsed);
      this.bytes += parsed.byteSize;
      while (
        this.entries.size > this.maxEntries ||
        this.bytes > this.maxBytes
      ) {
        const first = this.entries.keys().next();
        if (first.done) break;
        const evicted = this.entries.get(first.value) as ParsedEntry;
        this.entries.delete(first.value);
        this.bytes -= evicted.byteSize;
      }
    }
    return record;
  }

  load(skillDirs: Iterable<string>): RuntimeSkill[] {
    const skills: RuntimeSkill[] = [];
    for (const rawDir of skillDirs) {
      const skillDir = resolve(rawDir);
      try {
        const record = this.parse(skillDir);
        if (record !== null) skills.push({ ...record, dir: skillDir });
      } catch (exc) {
        console.warn(
          `Failed to load skill from ${singleLineLogValue(skillDir)}: ${singleLineLogValue(exc)}`,
        );
        continue;
      }
    }
    return skills;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}

const runtimeSkillCache = new RuntimeSkillCache();

export function loadRuntimeSkills(skillDirs: Iterable<string>): RuntimeSkill[] {
  return runtimeSkillCache.load(skillDirs);
}

export function clearRuntimeSkillCache(): void {
  runtimeSkillCache.clear();
}
