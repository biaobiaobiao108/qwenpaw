// Port of security/skill_scanner/scanner.py: the SkillScanner
// orchestrator — file discovery with symlink/boundary guards, analyzer
// run with per-analyzer failure isolation, and finding de-duplication.
// Discovery order follows the filesystem walk (readdir order), as in
// Python's Path.rglob; the max-files cap makes order observable only
// past the cap.
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { ScanResult, SkillFile, type Finding } from "./models.ts";
import { PatternAnalyzer } from "./pattern-analyzer.ts";
import { ScanPolicy } from "./scan-policy.ts";

export interface Analyzer {
  readonly name: string;
  analyze(skillDir: string, files: SkillFile[], skillName?: string): Finding[];
}

// Fallback extensions to skip when the policy's file_classification
// section has no inert/archive entries. Kept as a safety net only;
// prefer configuring extensions via the ScanPolicy YAML.
const FALLBACK_SKIP_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".ico",
  ".svg",
  ".webp",
  ".woff",
  ".woff2",
  ".eot",
  ".ttf",
  ".otf",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".o",
  ".a",
  ".pyc",
  ".pyo",
  ".class",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".lock",
]);

const FALLBACK_MAX_FILES = 500;
const FALLBACK_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

export class ScanTimeoutError extends Error {}

export class SkillScanner {
  readonly policy: ScanPolicy;
  private readonly analyzers: Analyzer[];
  private readonly maxFiles: number;
  private readonly maxFileSize: number;
  private readonly skipExt: Set<string>;

  constructor(
    analyzers: Analyzer[] | null = null,
    opts: {
      policy?: ScanPolicy | null;
      skipExtensions?: Set<string> | null;
      maxFiles?: number | null;
      maxFileSize?: number | null;
    } = {},
  ) {
    this.policy = opts.policy ?? ScanPolicy.default();
    if (analyzers !== null) {
      this.analyzers = [...analyzers];
    } else {
      this.analyzers = SkillScanner.defaultAnalyzers(this.policy);
    }

    const policyLimits = this.policy.fileLimits;
    this.maxFiles =
      opts.maxFiles ?? policyLimits.maxFileCount ?? FALLBACK_MAX_FILES;
    // Python: explicit > policy > fallback, with falsy policy values
    // falling through to the fallback.
    this.maxFiles =
      opts.maxFiles ?? (policyLimits.maxFileCount || FALLBACK_MAX_FILES);
    this.maxFileSize =
      opts.maxFileSize ??
      (policyLimits.maxFileSizeBytes || FALLBACK_MAX_FILE_SIZE);

    const policyFc = this.policy.fileClassification;
    const policySkip = new Set([
      ...policyFc.inertExtensions,
      ...policyFc.archiveExtensions,
    ]);
    const baseSkip =
      policySkip.size > 0 ? policySkip : FALLBACK_SKIP_EXTENSIONS;
    this.skipExt = new Set([...baseSkip, ...(opts.skipExtensions ?? [])]);
  }

  registerAnalyzer(analyzer: Analyzer): void {
    this.analyzers.push(analyzer);
  }

  scanSkill(
    skillDir: string,
    opts: { skillName?: string | null; deadlineMs?: number } = {},
  ): ScanResult {
    const t0 = performance.now();
    const skillPath = resolve(skillDir);
    const name = opts.skillName ?? basename(skillPath);

    const deadlineExceeded = (): boolean =>
      opts.deadlineMs !== undefined && performance.now() > opts.deadlineMs;

    let isDir: boolean;
    try {
      isDir = statSync(skillPath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      console.warn(`Skill directory does not exist: ${skillPath}`);
      return new ScanResult({
        skillName: name,
        skillDirectory: skillPath,
        scanDurationSeconds: (performance.now() - t0) / 1000,
      });
    }

    const files = this.discoverFiles(skillPath, deadlineExceeded);
    console.debug(`Discovered ${files.length} scannable files in ${skillPath}`);

    const allFindings: Finding[] = [];
    const analyzersUsed: string[] = [];
    const analyzersFailed: Array<Record<string, string>> = [];

    for (const analyzer of this.analyzers) {
      if (deadlineExceeded())
        throw new ScanTimeoutError("scan deadline exceeded");
      try {
        const findings = analyzer.analyze(skillPath, files, name);
        allFindings.push(...findings);
        analyzersUsed.push(analyzer.name);
      } catch (exc) {
        console.error(
          `Analyzer '${analyzer.name}' failed: ${String(exc)}`,
          exc,
        );
        analyzersFailed.push({ analyzer: analyzer.name, error: String(exc) });
      }
    }

    let unique: Finding[];
    if (this.policy.ruleScoping.dedupeDuplicateFindings) {
      const seen = new Set<string>();
      unique = [];
      for (const f of allFindings) {
        if (!seen.has(f.id)) {
          seen.add(f.id);
          unique.push(f);
        }
      }
    } else {
      unique = allFindings;
    }

    const elapsed = (performance.now() - t0) / 1000;
    const result = new ScanResult({
      skillName: name,
      skillDirectory: skillPath,
      findings: unique,
      scanDurationSeconds: Math.round(elapsed * 10000) / 10000,
      analyzersUsed,
      analyzersFailed,
    });

    console.info(
      `Scan of '${name}' completed in ${elapsed.toFixed(2)}s \u2013 ${unique.length} finding(s), safe=${result.isSafe ? "True" : "False"}`,
    );
    return result;
  }

  private discoverFiles(
    skillDir: string,
    deadlineExceeded: () => boolean,
  ): SkillFile[] {
    const result: SkillFile[] = [];
    const realBase = (() => {
      try {
        return realpathSync(skillDir);
      } catch {
        return skillDir;
      }
    })();

    const walk = (dir: string): boolean => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch (exc) {
        console.warn(`Cannot walk ${skillDir}: ${String(exc)}`);
        return false;
      }
      for (const entry of entries) {
        if (deadlineExceeded())
          throw new ScanTimeoutError("scan deadline exceeded");
        const p = join(dir, entry.name);
        // Skip symlinks to prevent path-traversal attacks where a
        // malicious skill symlinks to sensitive files outside the
        // skill directory (e.g. /etc/shadow).
        let lst;
        try {
          lst = lstatSync(p);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) {
          console.warn(`Skipping symlink ${p}`);
          continue;
        }
        if (lst.isDirectory()) {
          if (!walk(p)) return false;
          continue;
        }
        if (!lst.isFile()) continue;
        // Even for non-symlink entries, resolve and verify the real
        // path stays within the skill directory boundary.
        let real: string;
        try {
          real = realpathSync(p);
        } catch {
          continue;
        }
        if (!(real === realBase || real.startsWith(realBase + sep))) {
          console.warn(
            `Skipping file outside skill directory: ${p} -> ${real}`,
          );
          continue;
        }
        const dot = p.lastIndexOf(".");
        const suffix = dot >= 0 ? p.slice(dot).toLowerCase() : "";
        if (this.skipExt.has(suffix)) continue;
        let size: number;
        try {
          size = statSync(real).size;
        } catch {
          continue;
        }
        if (size > this.maxFileSize) {
          console.debug(`Skipping large file ${p} (${size} bytes)`);
          continue;
        }
        if (result.length >= this.maxFiles) {
          console.warn(`Hit max file cap (${this.maxFiles}) for ${skillDir}`);
          return false;
        }
        result.push(SkillFile.fromPath(p, skillDir));
      }
      return true;
    };

    if (existsSync(skillDir)) walk(skillDir);
    return result;
  }

  private static defaultAnalyzers(policy: ScanPolicy | null): Analyzer[] {
    const analyzers: Analyzer[] = [];
    try {
      analyzers.push(new PatternAnalyzer(null, policy));
    } catch (exc) {
      console.error(`Failed to load PatternAnalyzer: ${String(exc)}`, exc);
    }
    return analyzers;
  }
}
