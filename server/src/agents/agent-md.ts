import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants as fsConstants } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import {
  assertRealPathInside,
  InvalidWorkspacePath,
  modifiedAt,
} from "../services/workspace-files.ts";

// Working/memory markdown files plus the strict text decoding
// ladder. Memory section dirs come from agent config
// running.reme_light_memory_config (daily_dir/digest_dir).

export function decodeTextBytes(data: Uint8Array): string {
  const hasBom =
    data.length >= 3 &&
    data[0] === 0xef &&
    data[1] === 0xbb &&
    data[2] === 0xbf;
  const ladder = hasBom
    ? ["utf-8-sig", "utf-8", "gbk", "windows-1252", "latin1"]
    : ["utf-8", "gbk", "windows-1252", "latin1"];
  for (const encoding of ladder) {
    if (encoding === "latin1") {
      const text = Buffer.from(data).toString("latin1");
      return normalizeNewlines(text);
    }
    try {
      const text = new TextDecoder(
        encoding as ConstructorParameters<typeof TextDecoder>[0],
        {
          fatal: true,
        },
      ).decode(data);
      return normalizeNewlines(text);
    } catch {
      continue;
    }
  }
  return normalizeNewlines(Buffer.from(data).toString("latin1"));
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function readTextFileWithEncodingFallback(path: string): string {
  if (!existsSync(path)) throw new Error("File not found: " + path);
  return decodeTextBytes(new Uint8Array(readFileSync(path)));
}

export interface MdFileInfo {
  filename: string;
  path: string;
  size: number;
  created_time: string;
  modified_time: string;
}

export class AgentMdManager {
  readonly workingDir: string;
  readonly memoryDir: string;
  readonly digestDir: string;

  constructor(
    workingDir: string,
    dailyDirName = "memory",
    digestDirName = "digest",
  ) {
    this.workingDir = workingDir;
    mkdirSync(this.workingDir, { recursive: true });
    this.memoryDir = join(this.workingDir, dailyDirName);
    mkdirSync(this.memoryDir, { recursive: true });
    this.digestDir = join(this.workingDir, digestDirName);
    mkdirSync(this.digestDir, { recursive: true });
  }

  static sanitizeMdName(mdName: string): string {
    const normalized = mdName.replace(/\\/g, "/");
    const parts = normalized.split("/");
    for (const part of parts) {
      if (part === "..") {
        throw new Error(
          "Invalid md_name '" + mdName + "': path traversal is not allowed",
        );
      }
    }
    const filename = parts[parts.length - 1] ?? "";
    if (!filename) {
      throw new Error("Invalid md_name '" + mdName + "': filename is empty");
    }
    return filename;
  }

  static normalizeMdPath(mdPath: string): string {
    const normalized = mdPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const parts = normalized.split("/");
    if (!normalized || parts.some((p) => p === "" || p === "." || p === "..")) {
      throw new Error("Invalid md_path '" + mdPath + "'");
    }
    if (!parts[parts.length - 1]!.endsWith(".md")) {
      parts[parts.length - 1] += ".md";
    }
    return parts.join("/");
  }

  static assertWithinDir(filePath: string, baseDir: string): void {
    const resolved = resolve(filePath);
    const base = resolve(baseDir);
    if (resolved !== base && !resolved.startsWith(base + sep)) {
      throw new Error(
        "Resolved path '" +
          filePath +
          "' escapes the allowed directory '" +
          baseDir +
          "'",
      );
    }
  }

  private safePath(baseDir: string, filePath: string): string {
    AgentMdManager.assertWithinDir(filePath, baseDir);
    try {
      assertRealPathInside(baseDir, filePath);
      if (lstatSync(filePath).isSymbolicLink()) {
        throw new Error("Symbolic links are not allowed for Markdown files");
      }
    } catch (exc) {
      if (exc instanceof InvalidWorkspacePath) {
        throw new Error("Resolved path escapes the allowed directory", {
          cause: exc,
        });
      }
      if ((exc as NodeJS.ErrnoException).code === "ENOENT") return filePath;
      throw exc;
    }
    return filePath;
  }

  private readSafeText(filePath: string): string {
    const fd = openSync(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    try {
      return decodeTextBytes(new Uint8Array(readFileSync(fd)));
    } finally {
      closeSync(fd);
    }
  }

  private info(filePath: string, filename: string): MdFileInfo {
    const info = statSync(filePath);
    return {
      filename,
      size: info.size,
      path: filePath,
      created_time: modifiedAt(info.ctimeMs),
      modified_time: modifiedAt(info.mtimeMs),
    };
  }

  listWorkingMds(): MdFileInfo[] {
    const files: string[] = [];
    for (const name of readdirSync(this.workingDir)) {
      if (name.endsWith(".md")) files.push(join(this.workingDir, name));
    }
    files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    const result: MdFileInfo[] = [];
    for (const f of files) {
      if (statSync(f).isFile()) result.push(this.info(f, basename(f)));
    }
    return result;
  }

  readWorkingMd(mdName: string): string {
    let name = AgentMdManager.sanitizeMdName(mdName);
    if (!name.endsWith(".md")) name += ".md";
    const filePath = join(this.workingDir, name);
    this.safePath(this.workingDir, filePath);
    if (!existsSync(filePath))
      throw new FileNotFoundError_("Working md file not found: " + name);
    return this.readSafeText(filePath).trim();
  }

  writeWorkingMd(mdName: string, content: string): void {
    let name = AgentMdManager.sanitizeMdName(mdName);
    if (!name.endsWith(".md")) name += ".md";
    const filePath = join(this.workingDir, name);
    this.safePath(this.workingDir, filePath);
    const fd = openSync(
      filePath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_TRUNC |
        fsConstants.O_NOFOLLOW,
      0o666,
    );
    try {
      writeFileSync(fd, content, "utf8");
    } finally {
      closeSync(fd);
    }
  }

  private memoryRoot(section: "daily" | "digest"): string {
    return section === "daily" ? this.memoryDir : this.digestDir;
  }

  memoryPathForReadWrite(
    mdPath: string,
    section?: "daily" | "digest" | null,
  ): string {
    const relPath = AgentMdManager.normalizeMdPath(mdPath);
    if (section) {
      const base = this.memoryRoot(section);
      const target = join(base, relPath);
      this.safePath(base, target);
      return target;
    }
    const digestPrefix = basename(this.digestDir);
    let baseDir: string;
    let target: string;
    if (relPath === digestPrefix + ".md") {
      baseDir = this.memoryDir;
      target = join(this.memoryDir, relPath);
    } else if (relPath.startsWith(digestPrefix + "/")) {
      baseDir = this.digestDir;
      target = join(this.digestDir, relPath.slice(digestPrefix.length + 1));
    } else {
      baseDir = this.memoryDir;
      target = join(this.memoryDir, relPath);
    }
    this.safePath(baseDir, target);
    return target;
  }

  listMemoryMds(section?: "daily" | "digest" | null): MdFileInfo[] {
    const result: MdFileInfo[] = [];
    const collect = (
      rootDir: string,
      prefix: string,
      excludeRoot: string | null,
    ) => {
      const walk = (dir: string) => {
        for (const dirent of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, dirent.name);
          if (dirent.isDirectory()) {
            walk(full);
          } else if (dirent.isFile() && dirent.name.endsWith(".md")) {
            if (
              excludeRoot &&
              resolve(full).startsWith(resolve(excludeRoot) + sep)
            )
              continue;
            const relToRoot = full
              .slice(rootDir.length + 1)
              .split(sep)
              .join("/");
            result.push(this.info(full, prefix + relToRoot));
          }
        }
      };
      if (existsSync(rootDir)) walk(rootDir);
    };
    const nestedExclude = (a: string, b: string): string | null => {
      const ra = resolve(a);
      const rb = resolve(b);
      if (rb !== ra && rb.startsWith(ra + sep)) return rb;
      return null;
    };
    const dailyEx = nestedExclude(this.memoryDir, this.digestDir);
    const digestEx = nestedExclude(this.digestDir, this.memoryDir);
    if (section === "daily") {
      collect(this.memoryDir, "", dailyEx);
    } else if (section === "digest") {
      collect(this.digestDir, "", digestEx);
    } else {
      collect(this.memoryDir, "", dailyEx);
      collect(this.digestDir, basename(this.digestDir) + "/", digestEx);
    }
    result.sort((a, b) =>
      a.modified_time < b.modified_time
        ? 1
        : a.modified_time > b.modified_time
          ? -1
          : 0,
    );
    return result;
  }

  readMemoryMd(mdName: string, section?: "daily" | "digest" | null): string {
    const filePath = this.memoryPathForReadWrite(mdName, section);
    if (!existsSync(filePath))
      throw new FileNotFoundError_("Memory md file not found: " + mdName);
    return this.readSafeText(filePath).trim();
  }

  writeMemoryMd(
    mdName: string,
    content: string,
    section?: "daily" | "digest" | null,
  ): void {
    const filePath = this.memoryPathForReadWrite(mdName, section);
    mkdirSync(join(filePath, ".."), { recursive: true });
    const fd = openSync(
      filePath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_TRUNC |
        fsConstants.O_NOFOLLOW,
      0o666,
    );
    try {
      writeFileSync(fd, content, "utf8");
    } finally {
      closeSync(fd);
    }
  }
}

export class FileNotFoundError_ extends Error {
  constructor(name: string) {
    super(name);
    this.name = "FileNotFoundError";
  }
}
