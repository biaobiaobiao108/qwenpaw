// Config mode is env > config > "block". The app-config section
// (security.skill_scanner) is injected via deps; without it,
// env/default behavior applies. The executor timeout is a deadline
// checked between files/analyzers.
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { configPath, resolveWorkingDir } from "../../config/root-config.ts";
import { pythonIsoformat, ScanResult, type Finding } from "./models.ts";
import { ScanTimeoutError, SkillScanner } from "./scanner.ts";

export { ScanResult, SkillFile, findingToDict } from "./models.ts";
export type { Finding, Severity, ThreatCategory } from "./models.ts";
export {
  PatternAnalyzer,
  RuleLoader,
  SecurityRule,
} from "./pattern-analyzer.ts";
export { ScanPolicy } from "./scan-policy.ts";
export { SkillScanner } from "./scanner.ts";
export type { Analyzer } from "./scanner.ts";

export class SkillsError extends Error {
  readonly details: Record<string, unknown> | null;
  readonly errorCode = "SKILLS_ERROR";
  constructor(message: string, details: Record<string, unknown> | null = null) {
    super(message);
    this.name = "SkillsError";
    this.details = details;
  }
}

export class SkillScanError extends SkillsError {
  readonly result: ScanResult;
  constructor(result: ScanResult) {
    const findings = result.findings;
    const loc = (f: Finding): string =>
      f.lineNumber !== null
        ? `(${f.filePath ?? ""}:${f.lineNumber})`
        : `(${f.filePath ?? ""})`;
    const summary = findings
      .slice(0, 5)
      .map((f) => `[${f.severity}] ${f.title} ${loc(f)}`)
      .join("; ");
    const truncated =
      findings.length > 5 ? ` (and ${findings.length - 5} more)` : "";
    super(
      `Security scan of skill '${result.skillName}' found ${findings.length} issue(s) ` +
        `(max severity: ${result.maxSeverity}): ${summary}${truncated}`,
    );
    this.name = "SkillScanError";
    this.result = result;
  }
}

export interface SkillScannerConfigLike {
  mode?: string;
  timeout?: number;
  whitelist?: Array<{
    skill_name: string;
    content_hash?: string;
    added_at?: string;
  }>;
}

export interface ScanSkillDirectoryDeps {
  config?: SkillScannerConfigLike | null;
  workingDir?: string;
}

const VALID_MODES = new Set(["block", "warn", "off"]);

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function normalizeSkillScannerConfig(
  value: unknown,
): SkillScannerConfigLike {
  const raw = record(value);
  if (!raw) return {};
  const config: SkillScannerConfigLike = {};
  if (typeof raw["mode"] === "string" && VALID_MODES.has(raw["mode"])) {
    config.mode = raw["mode"];
  }
  if (typeof raw["timeout"] === "number" && Number.isFinite(raw["timeout"])) {
    config.timeout = raw["timeout"];
  }
  if (Array.isArray(raw["whitelist"])) {
    config.whitelist = raw["whitelist"].flatMap((entry) => {
      const item = record(entry);
      const skillName = item?.["skill_name"];
      if (typeof skillName !== "string" || !skillName.trim()) return [];
      return [
        {
          skill_name: skillName.trim(),
          ...(typeof item?.["content_hash"] === "string"
            ? { content_hash: item["content_hash"] }
            : {}),
          ...(typeof item?.["added_at"] === "string"
            ? { added_at: item["added_at"] }
            : {}),
        },
      ];
    });
  }
  return config;
}

export function readSkillScannerConfig(
  workingDir: string = resolveWorkingDir(),
): SkillScannerConfigLike {
  const path = configPath(workingDir);
  if (!existsSync(path)) return {};
  try {
    const root = record(JSON.parse(readFileSync(path, "utf8")));
    const security = record(root?.["security"]);
    return normalizeSkillScannerConfig(security?.["skill_scanner"]);
  } catch (exc) {
    console.warn(`Failed to load skill scanner config: ${String(exc)}`);
    return {};
  }
}

function getScanMode(cfg: SkillScannerConfigLike | null | undefined): string {
  const env = process.env["QWENPAW_SKILL_SCAN_MODE"] ?? "";
  if (env) {
    const val = env.toLowerCase().trim();
    if (VALID_MODES.has(val)) return val;
  }
  if (cfg?.mode) return cfg.mode;
  return "block";
}

function scanTimeout(cfg: SkillScannerConfigLike | null | undefined): number {
  return cfg?.timeout ?? 30.0;
}

export function computeSkillContentHash(skillDir: string): string {
  const h = createHash("sha256");
  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      let lst;
      try {
        lst = lstatSync(p);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) walk(p);
      else if (lst.isFile()) files.push(p);
    }
  };
  try {
    walk(skillDir);
  } catch {
    // OSError: hash of what was collected so far (best-effort).
  }
  files.sort();
  for (const p of files) {
    try {
      h.update(readFileSync(p));
    } catch {
      // skip unreadable
    }
  }
  return h.digest("hex");
}

export function isSkillWhitelisted(
  skillName: string,
  skillDir: string | null = null,
  cfg: SkillScannerConfigLike | null | undefined = undefined,
): boolean {
  if (!cfg) return false;
  for (const entry of cfg.whitelist ?? []) {
    if (entry.skill_name !== skillName) continue;
    if (!entry.content_hash) return true;
    if (skillDir !== null) {
      if (computeSkillContentHash(skillDir) === entry.content_hash) return true;
    } else {
      return true;
    }
  }
  return false;
}

// Blocked history persistence

const BLOCKED_HISTORY_FILE = "skill_scanner_blocked.json";

function blockedHistoryPath(deps?: ScanSkillDirectoryDeps): string {
  return join(deps?.workingDir ?? resolveWorkingDir(), BLOCKED_HISTORY_FILE);
}

export interface BlockedSkillRecord {
  skill_name: string;
  blocked_at: string;
  max_severity: string;
  findings: Array<Record<string, unknown>>;
  content_hash: string;
  action: string;
}

function findingToRecord(f: Finding): Record<string, unknown> {
  return {
    severity: f.severity,
    title: f.title,
    description: f.description,
    file_path: f.filePath,
    line_number: f.lineNumber,
    rule_id: f.ruleId,
  };
}

function recordBlockedSkill(
  result: ScanResult,
  skillDir: string,
  action: string,
  deps?: ScanSkillDirectoryDeps,
): void {
  const record: BlockedSkillRecord = {
    skill_name: result.skillName,
    blocked_at: pythonIsoformat(new Date()),
    max_severity: result.maxSeverity,
    findings: result.findings.map(findingToRecord),
    content_hash: computeSkillContentHash(skillDir),
    action,
  };
  const path = blockedHistoryPath(deps);
  try {
    let existing: unknown[] = [];
    if (existsSync(path)) {
      existing = JSON.parse(readFileSync(path, "utf8")) as unknown[];
    }
    existing.push(record);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(existing, null, 2), "utf8");
  } catch (exc) {
    console.warn(`Failed to record blocked skill: ${String(exc)}`);
  }
}

export function getBlockedHistory(
  deps?: ScanSkillDirectoryDeps,
): BlockedSkillRecord[] {
  const path = blockedHistoryPath(deps);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Array<
      Record<string, unknown>
    >;
    return data.map((d) => ({
      skill_name: String(d["skill_name"] ?? ""),
      blocked_at: String(d["blocked_at"] ?? ""),
      max_severity: String(d["max_severity"] ?? ""),
      findings: (d["findings"] as Array<Record<string, unknown>>) ?? [],
      content_hash: String(d["content_hash"] ?? ""),
      action: String(d["action"] ?? "blocked"),
    }));
  } catch (exc) {
    console.warn(`Failed to load blocked history: ${String(exc)}`);
    return [];
  }
}

export function clearBlockedHistory(deps?: ScanSkillDirectoryDeps): void {
  const path = blockedHistoryPath(deps);
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch (exc) {
    console.warn(`Failed to clear blocked history: ${String(exc)}`);
  }
}

export function removeBlockedEntry(
  index: number,
  deps?: ScanSkillDirectoryDeps,
): boolean {
  const path = blockedHistoryPath(deps);
  if (!existsSync(path)) return false;
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as unknown[];
    if (index >= 0 && index < data.length) {
      data.splice(index, 1);
      writeFileSync(path, JSON.stringify(data, null, 2), "utf8");
      return true;
    }
    return false;
  } catch (exc) {
    console.warn(`Failed to remove blocked entry: ${String(exc)}`);
    return false;
  }
}

// Lazy singleton scanner

let scannerInstance: SkillScanner | null = null;

function getScanner(): SkillScanner {
  if (scannerInstance === null) scannerInstance = new SkillScanner();
  return scannerInstance;
}

// Scan result cache (mtime-based)

const MAX_CACHE_ENTRIES = 64;
const scanCache = new Map<string, [number, ScanResult]>();

function getDirMtime(skillDir: string): number {
  let latest: number;
  try {
    latest = statSync(skillDir).mtimeMs / 1000;
  } catch {
    return 0.0;
  }
  try {
    for (const entry of readdirSync(skillDir, { withFileTypes: true })) {
      const p = join(skillDir, entry.name);
      let lst;
      try {
        lst = lstatSync(p);
      } catch {
        continue;
      }
      if (lst.isFile() && !lst.isSymbolicLink()) {
        latest = Math.max(latest, lst.mtimeMs / 1000);
      }
    }
  } catch {
    // keep latest
  }
  return latest;
}

function getCachedResult(skillDir: string): ScanResult | null {
  const entry = scanCache.get(skillDir);
  if (!entry) return null;
  const [cachedMtime, cachedResult] = entry;
  if (getDirMtime(skillDir) === cachedMtime) {
    console.debug(
      `Returning cached scan result for '${cachedResult.skillName}'`,
    );
    return cachedResult;
  }
  return null;
}

function storeCachedResult(skillDir: string, result: ScanResult): void {
  scanCache.delete(skillDir);
  scanCache.set(skillDir, [getDirMtime(skillDir), result]);
  while (scanCache.size > MAX_CACHE_ENTRIES) {
    const oldest = scanCache.keys().next().value as string;
    scanCache.delete(oldest);
  }
}

export function scanSkillDirectory(
  skillDir: string,
  opts: {
    skillName?: string | null;
    block?: boolean | null;
    timeout?: number | null;
    deps?: ScanSkillDirectoryDeps;
  } = {},
): ScanResult | null {
  const cfg = opts.deps?.config ?? null;
  const mode = getScanMode(cfg);
  if (mode === "off") return null;

  const resolvedDir = resolve(skillDir);
  const effectiveName = opts.skillName ?? basename(resolvedDir);

  if (isSkillWhitelisted(effectiveName, resolvedDir, cfg)) {
    console.debug(`Skill '${effectiveName}' is whitelisted, skipping scan`);
    return null;
  }

  const effectiveTimeout = opts.timeout ?? scanTimeout(cfg);

  let result = getCachedResult(resolvedDir);
  if (result === null) {
    const scanner = getScanner();
    try {
      result = scanner.scanSkill(resolvedDir, {
        skillName: opts.skillName ?? null,
        deadlineMs: performance.now() + effectiveTimeout * 1000,
      });
    } catch (err) {
      if (err instanceof ScanTimeoutError) {
        console.warn(
          `Security scan of skill '${effectiveName}' timed out after ${Math.round(effectiveTimeout)}s`,
        );
        return null;
      }
      throw err;
    }
    storeCachedResult(resolvedDir, result);
  }

  if (!result.isSafe) {
    const shouldBlock = opts.block ?? mode === "block";
    if (shouldBlock) {
      recordBlockedSkill(result, resolvedDir, "blocked", opts.deps);
      throw new SkillScanError(result);
    }
    recordBlockedSkill(result, resolvedDir, "warned", opts.deps);
    console.warn(
      `Skill '${result.skillName}' has ${result.findings.length} security finding(s) ` +
        `(max severity: ${result.maxSeverity}) but blocking is disabled \u2013 proceeding anyway.`,
    );
  }

  return result;
}
