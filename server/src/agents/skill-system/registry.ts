// Port of agents/skill_system/registry.py: skill registries, builtin
// sync, runtime resolution, and env overrides.
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveWorkingDir } from "../../config/root-config.ts";
import { pythonJsonDumps } from "../../runtime/schemas.ts";
import { parseYaml } from "./yaml.ts";
import {
  SkillsError,
  type BuiltinSkillIdentity,
  type BuiltinSkillVariant,
  type SkillRequirements,
} from "./models.ts";
import { compareVersions } from "./pep440.ts";
import { validatedOrigin } from "./installation-origin.ts";
import {
  buildSkillMetadata,
  classifyPoolSkillSource,
  copyPoolSkillAutomation,
  copySkillDir,
  defaultPoolManifest,
  defaultWorkspaceManifest,
  extractVersion,
  getPoolSkillManifestPath,
  getSkillPoolDir,
  getSkillPoolDirs,
  getWorkspaceSkillManifestPath,
  getWorkspaceSkillsDir,
  isIgnoredSkillEntry,
  isPoolBuiltinEntry,
  isPrimaryPoolSkillDir,
  loadSkillFrontmatterFromDir,
  mutateJson,
  mutatePoolManifest,
  normalizeSkillManifestEntry,
  parseSkillRequirements,
  readPoolSkillAutomation,
  readFrontmatterSafeFromPath,
  readSkillManifest,
  readSkillPoolManifest,
  safeSkillDir,
  singleLineLogValue,
  writeJsonAtomic,
  type JsonRecord,
} from "./store.ts";

export const BUILTIN_SKILL_LANGUAGES: readonly string[] = ["en", "zh"];
const BUILTIN_SKILL_DIR_RE = /^(?<name>.+)-(?<language>en|zh)$/;

// --- Builtin skill language preference ---

// Per-working-dir cache: Python reads the single global WORKING_DIR
// settings file; keying by dir keeps that semantics in production
// (one working dir) without cross-test poisoning.
const builtinLanguagePreferenceCache = new Map<string, string>();
let builtinLanguagePreferenceOverride: string | null = null;
let packagedRegistryCache: Map<
  string,
  Map<string, BuiltinSkillVariant>
> | null = null;

export function normalizeBuiltinSkillLanguage(
  language: string | null | undefined,
  fallback: string = "en",
): string {
  const normalized = String(language ?? "")
    .trim()
    .toLowerCase();
  if ((BUILTIN_SKILL_LANGUAGES as readonly string[]).includes(normalized))
    return normalized;
  if (fallback === "") return "";
  return (BUILTIN_SKILL_LANGUAGES as readonly string[]).includes(fallback)
    ? fallback
    : "en";
}

export function getBuiltinSkillLanguagePreference(
  workingDir: string = resolveWorkingDir(),
): string {
  if (builtinLanguagePreferenceOverride !== null)
    return builtinLanguagePreferenceOverride;
  const cacheKey = resolve(workingDir);
  const cached = builtinLanguagePreferenceCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const settingsPath = join(workingDir, "settings.json");
  let payload: JsonRecord;
  try {
    payload = JSON.parse(readFileSync(settingsPath, "utf8")) as JsonRecord;
  } catch {
    payload = {};
  }
  const explicit = normalizeBuiltinSkillLanguage(
    typeof payload["builtin_skill_language"] === "string"
      ? (payload["builtin_skill_language"] as string)
      : null,
    "",
  );
  let result: string;
  if (explicit) {
    result = explicit;
  } else {
    const uiLang = String(payload["language"] ?? "")
      .trim()
      .toLowerCase();
    result = uiLang.startsWith("zh") ? "zh" : "en";
  }
  builtinLanguagePreferenceCache.set(cacheKey, result);
  return result;
}

export function setBuiltinSkillLanguagePreference(language: string): void {
  builtinLanguagePreferenceOverride = normalizeBuiltinSkillLanguage(language);
}

// --- Packaged builtin discovery + variant selection ---

export function parseBuiltinSkillIdentity(
  rawName: string,
): BuiltinSkillIdentity | null {
  const normalized = String(rawName ?? "").trim();
  if (!normalized) return null;
  const m = BUILTIN_SKILL_DIR_RE.exec(normalized);
  if (!m || !m.groups) return null;
  return {
    name: String(m.groups["name"] ?? "").trim(),
    language: String(m.groups["language"] ?? "").trim(),
    sourceName: normalized,
  };
}

export function canonicalBuiltinSkillName(
  rawName: string,
  registry: Map<string, Map<string, BuiltinSkillVariant>> | null = null,
): string {
  const normalized = String(rawName ?? "").trim();
  const identity = parseBuiltinSkillIdentity(normalized);
  if (identity === null) return normalized;
  if (registry !== null && !registry.has(identity.name)) return normalized;
  return identity.name;
}

export function getBuiltinSkillsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "skills");
}

function iterPackagedBuiltinDirs(): string[] {
  const builtinDir = getBuiltinSkillsDir();
  if (!existsSync(builtinDir)) return [];
  const result: string[] = [];
  for (const name of readdirSync(builtinDir).sort()) {
    if (isIgnoredSkillEntry(name)) continue;
    const p = join(builtinDir, name);
    try {
      if (statSync(p).isDirectory() && existsSync(join(p, "SKILL.md")))
        result.push(p);
    } catch {
      continue;
    }
  }
  return result;
}

function iterPackagedBuiltinVariants(): BuiltinSkillVariant[] {
  const variants: BuiltinSkillVariant[] = [];
  for (const skillDir of iterPackagedBuiltinDirs()) {
    const skillMdPath = join(skillDir, "SKILL.md");
    const identity = parseBuiltinSkillIdentity(basename(skillDir));
    if (identity === null) continue;
    const post = readFrontmatterSafeFromPath(skillMdPath, identity.name);
    variants.push({
      name: identity.name,
      language: identity.language,
      sourceName: identity.sourceName,
      skillDir,
      skillMdPath,
      description: String(post["description"] ?? ""),
      versionText: extractVersion(post),
    });
  }
  return variants;
}

export function getPackagedBuiltinRegistry(): Map<
  string,
  Map<string, BuiltinSkillVariant>
> {
  if (packagedRegistryCache !== null) return packagedRegistryCache;
  const registry = new Map<string, Map<string, BuiltinSkillVariant>>();
  for (const variant of iterPackagedBuiltinVariants()) {
    let byLang = registry.get(variant.name);
    if (!byLang) {
      byLang = new Map();
      registry.set(variant.name, byLang);
    }
    byLang.set(variant.language, variant);
  }
  packagedRegistryCache = registry;
  return registry;
}

export function refreshPackagedBuiltinRegistry(): void {
  packagedRegistryCache = null;
}

export function selectBuiltinVariant(
  registry: Map<string, Map<string, BuiltinSkillVariant>>,
  skillName: string,
  language: string | null = null,
  opts: {
    preferredLanguage?: string | null;
    workingDir?: string | undefined;
  } = {},
): BuiltinSkillVariant | null {
  const canonicalName = canonicalBuiltinSkillName(skillName, registry);
  const variants = registry.get(canonicalName);
  if (!variants || variants.size === 0) return null;
  const fallback =
    opts.preferredLanguage ??
    getBuiltinSkillLanguagePreference(opts.workingDir);
  const resolved = normalizeBuiltinSkillLanguage(language, fallback);
  const found = variants.get(resolved);
  if (found) return found;
  const sorted = [...variants.values()].sort((a, b) =>
    a.language < b.language ? -1 : a.language > b.language ? 1 : 0,
  );
  return sorted[0] ?? null;
}

export function getPackagedBuiltinVersions(
  workingDir: string = resolveWorkingDir(),
): Record<string, string> {
  const registry = getPackagedBuiltinRegistry();
  const versions: Record<string, string> = {};
  for (const skillName of [...registry.keys()].sort()) {
    const variant = selectBuiltinVariant(registry, skillName, null, {
      workingDir,
    });
    versions[skillName] = variant ? variant.versionText : "";
  }
  return versions;
}

export function resolveBuiltinSkillDir(
  name: string,
  opts: {
    preferredLanguage?: string | null;
    workingDir?: string | undefined;
  } = {},
): string | null {
  const registry = getPackagedBuiltinRegistry();
  const variant = selectBuiltinVariant(registry, name, null, opts);
  return variant ? variant.skillDir : null;
}

// --- Skill config -> environment variable overrides ---

function stringifySkillEnvValue(value: unknown): string {
  if (typeof value === "string") return value;
  return pythonJsonDumps(value);
}

function skillConfigEnvVarName(skillName: string): string {
  const normalized = [...String(skillName ?? "").toUpperCase()]
    .map((ch) => (/[A-Z0-9]/.test(ch) ? ch : "_"))
    .join("");
  const stripped = normalized.replace(/^_+|_+$/g, "");
  return `QWENPAW_SKILL_CONFIG_${stripped || "DEFAULT"}`;
}

export function buildSkillConfigEnvOverrides(
  skillName: string,
  config: JsonRecord,
  requireEnvs: string[],
): Record<string, string> {
  const overrides: Record<string, string> = {};
  const normalizedRequired = requireEnvs
    .map((e) => String(e).trim())
    .filter((e) => e !== "");
  const requiredSet = new Set(normalizedRequired);
  for (const [key, value] of Object.entries(config)) {
    if (!requiredSet.has(key)) continue;
    if (value === null || value === "") continue;
    overrides[key] = stringifySkillEnvValue(value);
  }
  overrides[skillConfigEnvVarName(skillName)] = pythonJsonDumps(config);
  return overrides;
}

interface ActiveEnvEntry {
  baseline: string | null;
  value: string;
  count: number;
}

const activeSkillEnvEntries = new Map<string, ActiveEnvEntry>();

function acquireSkillEnvKey(key: string, value: string): boolean {
  const active = activeSkillEnvEntries.get(key);
  if (active !== undefined) {
    if (active.value !== value) return false;
    active.count += 1;
    if (process.env[key] === undefined) process.env[key] = value;
    return true;
  }
  if (process.env[key] !== undefined) return false;
  activeSkillEnvEntries.set(key, { baseline: null, value, count: 1 });
  process.env[key] = value;
  return true;
}

function releaseSkillEnvKey(key: string): void {
  const active = activeSkillEnvEntries.get(key);
  if (active === undefined) return;
  active.count -= 1;
  if (active.count > 0) {
    if (process.env[key] === undefined) process.env[key] = active.value;
    return;
  }
  activeSkillEnvEntries.delete(key);
  delete process.env[key];
}

export interface SkillConfigEnvSession {
  release: () => void;
}

export function acquireSkillConfigEnvOverrides(
  workspaceDir: string,
  channelName: string,
): SkillConfigEnvSession {
  const manifest = readSkillManifest(workspaceDir);
  const entriesRaw = manifest["skills"];
  const entries: JsonRecord = isRecord(entriesRaw) ? entriesRaw : {};
  const activeKeys: string[] = [];
  for (const skillName of resolveEffectiveSkills(workspaceDir, channelName)) {
    const entryRaw = entries[skillName];
    const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {};
    const configRaw = entry["config"];
    const config: JsonRecord = isRecord(configRaw) ? configRaw : {};
    if (!isRecord(configRaw) || Object.keys(config).length === 0) continue;
    const requirementsRaw = entry["requirements"];
    const requirements: JsonRecord = isRecord(requirementsRaw)
      ? requirementsRaw
      : {};
    const requireEnvsRaw = requirements["require_envs"];
    const requireEnvs = Array.isArray(requireEnvsRaw)
      ? (requireEnvsRaw as unknown[]).map(String)
      : [];
    const overrides = buildSkillConfigEnvOverrides(
      skillName,
      config,
      requireEnvs,
    );
    for (const [envKey, envValue] of Object.entries(overrides)) {
      if (!acquireSkillEnvKey(envKey, envValue)) {
        console.warn(
          `Skipped env override '${envKey}' for skill '${skillName}'`,
        );
        continue;
      }
      activeKeys.push(envKey);
    }
  }
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      for (const key of [...activeKeys].reverse()) releaseSkillEnvKey(key);
    },
  };
}

export function applySkillConfigEnvOverrides<T>(
  workspaceDir: string,
  channelName: string,
  fn: () => T,
): T {
  const session = acquireSkillConfigEnvOverrides(workspaceDir, channelName);
  try {
    return fn();
  } finally {
    session.release();
  }
}

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// --- Builtin import candidate building ---

export function resolvePoolBuiltinLanguage(
  skillName: string,
  entry: JsonRecord,
  registry: Map<string, Map<string, BuiltinSkillVariant>>,
  opts: {
    preferredLanguage?: string | null;
    workingDir?: string | undefined;
  } = {},
): string {
  const canonicalName = canonicalBuiltinSkillName(skillName, registry);
  const variants = registry.get(canonicalName);
  if (!variants || variants.size === 0) return "";

  const configured = String(entry["builtin_language"] ?? "")
    .trim()
    .toLowerCase();
  if ((BUILTIN_SKILL_LANGUAGES as readonly string[]).includes(configured)) {
    return configured;
  }

  const sourceIdentity = parseBuiltinSkillIdentity(
    String(entry["builtin_source_name"] ?? "").trim(),
  );
  if (sourceIdentity !== null && sourceIdentity.name === canonicalName) {
    return sourceIdentity.language;
  }

  // Migration fallback: match pool SKILL.md content against packaged
  // variants by SHA-256 hash, then guess from CJK character density.
  let poolContent: string;
  try {
    poolContent = readFileSync(
      join(getSkillPoolDir(opts.workingDir), canonicalName, "SKILL.md"),
      "utf8",
    );
  } catch {
    poolContent = "";
  }
  if (poolContent) {
    const poolHash = createHash("sha256")
      .update(poolContent, "utf8")
      .digest("hex");
    const matching: string[] = [];
    for (const [lang, variant] of variants) {
      let content: string;
      try {
        content = readFileSync(variant.skillMdPath, "utf8");
      } catch {
        continue;
      }
      const h = createHash("sha256").update(content, "utf8").digest("hex");
      if (h === poolHash) matching.push(lang);
    }
    if (matching.length === 1) return matching[0] as string;
    const cjkCount = (poolContent.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const guessed = cjkCount >= 32 ? "zh" : "en";
    if (variants.has(guessed)) return guessed;
  }

  const fallback =
    opts.preferredLanguage ??
    getBuiltinSkillLanguagePreference(opts.workingDir);
  return variants.has(fallback)
    ? fallback
    : ([...variants.keys()].sort()[0] as string);
}

export function compareBuiltinVersions(
  current: string,
  packaged: string,
): string {
  if (current === packaged) return "current";
  const cmp = compareVersions(current, packaged);
  if (cmp === null) return "conflict";
  if (cmp < 0) return "outdated";
  if (cmp > 0) return "ahead";
  return "current";
}

export function getBuiltinVersionStatus(
  current: string,
  packaged: string,
): string {
  const status = compareBuiltinVersions(current, packaged);
  return status === "ahead" ? "current" : status;
}

interface BuiltinLanguageSpec {
  language: string;
  description: string;
  version_text: string;
  source_name: string;
  status: string;
}

function buildBuiltinLanguageSpec(
  language: string,
  variant: BuiltinSkillVariant,
  variants: Map<string, BuiltinSkillVariant>,
  current: JsonRecord,
  currentLanguage: string = "",
): BuiltinLanguageSpec {
  let status: string;
  if (Object.keys(current).length === 0) {
    status = "missing";
  } else {
    const currentSource = String(current["source"] ?? "");
    const currentVersionText = String(current["version_text"] ?? "");
    const currentVariant = variants.get(currentLanguage);
    if (currentSource !== "builtin") {
      status = "conflict";
    } else if (currentVariant !== undefined) {
      status = getBuiltinVersionStatus(
        currentVersionText,
        currentVariant.versionText,
      );
    } else {
      status = (BUILTIN_SKILL_LANGUAGES as readonly string[]).includes(
        currentLanguage,
      )
        ? "removed"
        : "conflict";
    }
  }
  return {
    language,
    description: variant.description,
    version_text: variant.versionText,
    source_name: variant.sourceName,
    status,
  };
}

export interface BuiltinImportCandidate {
  name: string;
  description: string;
  version_text: string;
  current_version_text: string;
  current_source: string;
  current_language: string;
  available_languages: string[];
  languages: Record<string, BuiltinLanguageSpec>;
  status: string;
}

export function buildBuiltinImportCandidate(
  skillName: string,
  opts: {
    poolSkills: JsonRecord;
    registry: Map<string, Map<string, BuiltinSkillVariant>>;
    preferredLanguage?: string | null;
    workingDir?: string | undefined;
  },
): BuiltinImportCandidate {
  const pref =
    opts.preferredLanguage ??
    getBuiltinSkillLanguagePreference(opts.workingDir);
  const canonicalName = canonicalBuiltinSkillName(skillName, opts.registry);
  const variants =
    opts.registry.get(canonicalName) ?? new Map<string, BuiltinSkillVariant>();
  const current = normalizeSkillManifestEntry(opts.poolSkills[canonicalName]);
  const currentVersionText = String(current["version_text"] ?? "");
  const currentSource = String(current["source"] ?? "");
  let currentLanguage = "";
  if (Object.keys(current).length > 0 && currentSource === "builtin") {
    currentLanguage = resolvePoolBuiltinLanguage(
      canonicalName,
      current,
      opts.registry,
      {
        preferredLanguage: pref,
        workingDir: opts.workingDir,
      },
    );
  }
  const preferredVariant = selectBuiltinVariant(
    opts.registry,
    canonicalName,
    pref,
    {
      preferredLanguage: pref,
      workingDir: opts.workingDir,
    },
  );
  const preferredLang = preferredVariant ? preferredVariant.language : "";
  const languageSpecs: Record<string, BuiltinLanguageSpec> = {};
  for (const language of [...variants.keys()].sort()) {
    languageSpecs[language] = buildBuiltinLanguageSpec(
      language,
      variants.get(language) as BuiltinSkillVariant,
      variants,
      current,
      currentLanguage,
    );
  }
  return {
    name: canonicalName,
    description: preferredVariant ? preferredVariant.description : "",
    version_text: preferredVariant ? preferredVariant.versionText : "",
    current_version_text: currentVersionText,
    current_source: currentSource,
    current_language: currentLanguage,
    available_languages: [...variants.keys()].sort(),
    languages: languageSpecs,
    status: String(languageSpecs[preferredLang]?.status ?? "") || "missing",
  };
}

export function listBuiltinImportCandidates(
  workingDir: string = resolveWorkingDir(),
): BuiltinImportCandidate[] {
  const registry = getPackagedBuiltinRegistry();
  if (registry.size === 0) return [];
  const pref = getBuiltinSkillLanguagePreference(workingDir);
  const manifest = readSkillPoolManifest(workingDir);
  const poolSkillsRaw = manifest["skills"];
  const poolSkills: JsonRecord = isRecord(poolSkillsRaw) ? poolSkillsRaw : {};
  const candidates: BuiltinImportCandidate[] = [];
  for (const skillName of [...registry.keys()].sort()) {
    candidates.push(
      buildBuiltinImportCandidate(skillName, {
        poolSkills,
        registry,
        preferredLanguage: pref,
        workingDir,
      }),
    );
  }
  return candidates;
}

function normalizeBuiltinImportRequests(
  selectedImports: JsonRecord[],
  registry: Map<string, Map<string, BuiltinSkillVariant>>,
  candidates: Record<string, BuiltinImportCandidate>,
  preferredLanguage: string = "en",
): [Array<[string, string]>, string[], string[]] {
  const normalized: Array<[string, string]> = [];
  const unknown: string[] = [];
  const unsupported: string[] = [];
  for (const item of selectedImports) {
    const rawName = String(
      item["skill_name"] ?? item["source_name"] ?? "",
    ).trim();
    const aliasIdentity = parseBuiltinSkillIdentity(rawName);
    const skName = canonicalBuiltinSkillName(rawName, registry);
    const requestedLang = String(item["language"] ?? "")
      .trim()
      .toLowerCase();
    const fallbackLang =
      aliasIdentity !== null ? aliasIdentity.language : preferredLanguage;
    const lang = normalizeBuiltinSkillLanguage(requestedLang, fallbackLang);
    if (!(skName in candidates)) {
      unknown.push(rawName || skName || "<empty>");
    } else if (!(registry.get(skName)?.has(lang) ?? false)) {
      unsupported.push(`${skName}:${lang}`);
    } else {
      normalized.push([skName, lang]);
    }
  }
  return [normalized, unknown, unsupported];
}

function collectBuiltinImportConflicts(
  normalizedImports: Array<[string, string]>,
  candidates: Record<string, BuiltinImportCandidate>,
): JsonRecord[] {
  const conflicts: JsonRecord[] = [];
  for (const [skillName, language] of normalizedImports) {
    const candidate = candidates[skillName] as BuiltinImportCandidate;
    const curSrc = String(candidate.current_source ?? "");
    const curLang = String(candidate.current_language ?? "");
    const langSpec =
      candidate.languages[language] ?? ({} as BuiltinLanguageSpec);
    let status = String(langSpec.status ?? "");
    const currentVersion = String(candidate.current_version_text ?? "");
    const sourceVersion = String(langSpec.version_text ?? "");
    if (!curSrc) continue;
    if (curSrc === "builtin" && curLang && curLang !== language) {
      status = "language_switch";
    } else if (
      status === "current" &&
      compareBuiltinVersions(currentVersion, sourceVersion) === "ahead"
    ) {
      status = "conflict";
    } else if (status !== "conflict" && status !== "outdated") {
      continue;
    }
    conflicts.push({
      skill_name: skillName,
      language,
      status,
      source_name: String(langSpec.source_name ?? ""),
      source_version_text: sourceVersion,
      current_version_text: currentVersion,
      current_source: curSrc,
      current_language: curLang,
    });
  }
  return conflicts;
}

export function importBuiltinSkills(
  imports: JsonRecord[] | null = null,
  opts: { overwriteConflicts?: boolean; workingDir?: string | undefined } = {},
): {
  imported: string[];
  updated: string[];
  unchanged: string[];
  conflicts: JsonRecord[];
} {
  const workingDir = opts.workingDir ?? resolveWorkingDir();
  const poolDir = getSkillPoolDir(workingDir);
  mkdirSync(poolDir, { recursive: true });

  const registry = getPackagedBuiltinRegistry();
  const pref = getBuiltinSkillLanguagePreference(workingDir);
  let selectedImports: JsonRecord[];
  if (imports === null) {
    selectedImports = [];
    for (const skillName of [...registry.keys()].sort()) {
      const variant = selectBuiltinVariant(registry, skillName, pref, {
        preferredLanguage: pref,
        workingDir,
      });
      if (variant !== null) {
        selectedImports.push({
          skill_name: skillName,
          language: variant.language,
        });
      }
    }
  } else {
    selectedImports = imports;
  }

  const imported: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  const conflicts: JsonRecord[] = [];

  mutatePoolManifest((payload) => {
    if (!isRecord(payload["skills"])) payload["skills"] = {};
    const skills = payload["skills"] as JsonRecord;
    const candidates: Record<string, BuiltinImportCandidate> = {};
    for (const skillName of [...registry.keys()].sort()) {
      candidates[skillName] = buildBuiltinImportCandidate(skillName, {
        poolSkills: skills,
        registry,
        preferredLanguage: pref,
        workingDir,
      });
    }
    const [normalizedImports, unknown, unsupported] =
      normalizeBuiltinImportRequests(
        selectedImports,
        registry,
        candidates,
        pref,
      );
    if (unknown.length > 0) {
      throw new SkillsError(
        `Unknown builtin skill(s): ${[...unknown].sort().join(", ")}`,
      );
    }
    if (unsupported.length > 0) {
      throw new SkillsError(
        `Unsupported builtin language selection(s): ${[...unsupported].sort().join(", ")}`,
      );
    }
    conflicts.push(
      ...collectBuiltinImportConflicts(normalizedImports, candidates),
    );
    if (conflicts.length > 0 && !opts.overwriteConflicts) return false;

    const builtinNames = [...registry.keys()].sort();
    const namesChanged =
      JSON.stringify(payload["builtin_skill_names"] ?? []) !==
      JSON.stringify(builtinNames);
    payload["builtin_skill_names"] = builtinNames;
    for (const [skillName, language] of normalizedImports) {
      const variant = (
        registry.get(skillName) as Map<string, BuiltinSkillVariant>
      ).get(language) as BuiltinSkillVariant;
      const target = safeSkillDir(poolDir, skillName);
      const existingRaw = skills[skillName];
      const existing: JsonRecord = isRecord(existingRaw) ? existingRaw : {};

      if (!existsSync(target)) {
        copySkillDir(variant.skillDir, target);
        imported.push(skillName);
      } else if (
        existing["source"] === "builtin" &&
        resolvePoolBuiltinLanguage(skillName, existing, registry, {
          preferredLanguage: pref,
          workingDir,
        }) === language &&
        compareBuiltinVersions(
          String(existing["version_text"] ?? ""),
          variant.versionText,
        ) === "current"
      ) {
        unchanged.push(skillName);
        continue;
      } else {
        copySkillDir(variant.skillDir, target);
        updated.push(skillName);
      }

      const entry = buildSkillMetadata(skillName, target, {
        source: "builtin",
        protected: false,
      });
      entry["builtin_language"] = language;
      entry["builtin_source_name"] = variant.sourceName;
      if ("config" in existing) entry["config"] = existing["config"];
      if ("tags" in existing) entry["tags"] = existing["tags"];
      copyPoolSkillAutomation(existing, entry);
      skills[skillName] = entry;
    }
    return imported.length > 0 || updated.length > 0 || namesChanged;
  }, workingDir);

  return { imported, updated, unchanged, conflicts };
}

export function migratePoolBuiltinLanguageFields(
  workingDir: string = resolveWorkingDir(),
): boolean {
  const registry = getPackagedBuiltinRegistry();
  if (registry.size === 0) return false;
  const preferredLanguage = getBuiltinSkillLanguagePreference(workingDir);
  const changed = mutatePoolManifest((payload) => {
    if (!isRecord(payload["skills"])) payload["skills"] = {};
    const skills = payload["skills"] as JsonRecord;
    let anyChanged = false;
    for (const [skillName, entryRaw] of Object.entries(skills)) {
      if (!isPoolBuiltinEntry(entryRaw as JsonRecord)) continue;
      const entry = entryRaw as JsonRecord;
      const variants = registry.get(skillName);
      if (!variants || variants.size === 0) continue;
      let language = resolvePoolBuiltinLanguage(skillName, entry, registry, {
        preferredLanguage,
        workingDir,
      });
      if (!language) {
        language = variants.has(preferredLanguage)
          ? preferredLanguage
          : ([...variants.keys()].sort()[0] as string);
      }
      const variant = variants.get(language);
      if (!variant) continue;
      if (entry["builtin_language"] !== language) {
        entry["builtin_language"] = language;
        anyChanged = true;
      }
      if (entry["builtin_source_name"] !== variant.sourceName) {
        entry["builtin_source_name"] = variant.sourceName;
        anyChanged = true;
      }
    }
    return anyChanged;
  }, workingDir);
  return Boolean(changed);
}

export function ensureSkillPoolInitialized(
  workingDir: string = resolveWorkingDir(),
): boolean {
  const poolDir = getSkillPoolDir(workingDir);
  let created = false;
  if (!existsSync(poolDir)) {
    mkdirSync(poolDir, { recursive: true });
    created = true;
  }
  const manifestPath = getPoolSkillManifestPath(workingDir);
  if (!existsSync(manifestPath)) {
    writeJsonAtomic(manifestPath, defaultPoolManifest());
    created = true;
  }
  if (created) {
    importBuiltinSkills(null, { workingDir });
  } else {
    migratePoolBuiltinLanguageFields(workingDir);
  }
  return created;
}

// --- Manifest reconciliation (pool + workspace) ---

function discoverPoolSkillDirs(
  workingDir: string = resolveWorkingDir(),
): Map<string, string> {
  const discovered = new Map<string, string>();
  for (const root of getSkillPoolDirs(workingDir)) {
    let isDir: boolean;
    try {
      isDir = statSync(root).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;
    for (const name of readdirSync(root).sort()) {
      if (isIgnoredSkillEntry(name)) continue;
      const path = join(root, name);
      try {
        if (!statSync(path).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!existsSync(join(path, "SKILL.md"))) continue;
      if (discovered.has(name)) {
        console.warn(
          `Skill '${name}' in '${root}' is shadowed by '${dirname(discovered.get(name) as string)}'; skipping`,
        );
        continue;
      }
      discovered.set(name, path);
    }
  }
  return discovered;
}

function buildReconciledPoolEntry(
  skillName: string,
  skillDir: string,
  existing: JsonRecord,
  opts: {
    registry: Map<string, Map<string, BuiltinSkillVariant>>;
    builtinNames: string[];
    preferredLanguage: string;
    workingDir: string;
  },
): JsonRecord {
  const isExternal = !isPrimaryPoolSkillDir(skillDir, opts.workingDir);
  let source: string;
  let protectedFlag: boolean;
  if (isExternal) {
    source = "customized";
    protectedFlag = false;
  } else {
    [source, protectedFlag] = classifyPoolSkillSource(
      skillName,
      skillDir,
      existing,
      opts.builtinNames,
    );
  }
  const newEntry = buildSkillMetadata(skillName, skillDir, {
    source,
    protected: protectedFlag,
  });
  newEntry["external"] = isExternal;
  if (!isExternal && (source === "builtin" || isPoolBuiltinEntry(existing))) {
    const language = resolvePoolBuiltinLanguage(
      skillName,
      Object.keys(existing).length > 0 ? existing : newEntry,
      opts.registry,
      {
        preferredLanguage: opts.preferredLanguage,
        workingDir: opts.workingDir,
      },
    );
    if (language) {
      newEntry["builtin_language"] = language;
      const variant = opts.registry.get(skillName)?.get(language);
      if (variant) newEntry["builtin_source_name"] = variant.sourceName;
    }
  }
  if ("config" in existing) newEntry["config"] = existing["config"];
  if (existing["tags"] !== null && existing["tags"] !== undefined) {
    newEntry["tags"] = existing["tags"];
  }
  newEntry["installation_origin"] = validatedOrigin(
    existing["installation_origin"] ?? null,
  );
  if (existing["installed_from"]) {
    newEntry["installed_from"] = existing["installed_from"];
  }
  copyPoolSkillAutomation(existing, newEntry);
  return newEntry;
}

export function reconcilePoolManifest(
  workingDir: string = resolveWorkingDir(),
): JsonRecord {
  const poolDir = getSkillPoolDir(workingDir);
  mkdirSync(poolDir, { recursive: true });
  const manifestPath = getPoolSkillManifestPath(workingDir);
  if (!existsSync(manifestPath)) {
    writeJsonAtomic(manifestPath, defaultPoolManifest());
  }
  const registry = getPackagedBuiltinRegistry();
  const pref = getBuiltinSkillLanguagePreference(workingDir);
  const builtinNames = [...registry.keys()].sort();

  return mutatePoolManifest((payload) => {
    if (!isRecord(payload["skills"])) payload["skills"] = {};
    if (!("builtin_skill_names" in payload))
      payload["builtin_skill_names"] = [];
    const skills = payload["skills"] as JsonRecord;
    const discovered = discoverPoolSkillDirs(workingDir);
    for (const skillName of [...discovered.keys()].sort()) {
      const skillDir = discovered.get(skillName) as string;
      const rawExisting = skills[skillName];
      const existing = normalizeSkillManifestEntry(rawExisting);
      if (
        rawExisting !== null &&
        rawExisting !== undefined &&
        rawExisting !== existing &&
        !isRecord(rawExisting)
      ) {
        console.warn(
          `Malformed pool manifest entry for '${skillName}'; rebuilding from disk`,
        );
      }
      try {
        skills[skillName] = buildReconciledPoolEntry(
          skillName,
          skillDir,
          existing,
          {
            registry,
            builtinNames,
            preferredLanguage: pref,
            workingDir,
          },
        );
      } catch (exc) {
        console.warn(
          `Skipping pool skill '${skillName}' during reconcile`,
          exc,
        );
      }
    }
    for (const skillName of Object.keys(skills)) {
      if (!discovered.has(skillName)) delete skills[skillName];
    }
    return payload;
  }, workingDir);
}

export function reconcileWorkspaceManifest(workspaceDir: string): JsonRecord {
  mkdirSync(workspaceDir, { recursive: true });
  const workspaceSkillsDir = getWorkspaceSkillsDir(workspaceDir);
  mkdirSync(workspaceSkillsDir, { recursive: true });
  const manifestPath = getWorkspaceSkillManifestPath(workspaceDir);
  const builtinVersions = getPackagedBuiltinVersions();
  if (!existsSync(manifestPath)) {
    writeJsonAtomic(manifestPath, defaultWorkspaceManifest());
  }

  let reconciled: JsonRecord | null = null;
  const result = mutateJson(
    manifestPath,
    defaultWorkspaceManifest(),
    (payload) => {
      const original = JSON.stringify(payload);
      if (!isRecord(payload["skills"])) payload["skills"] = {};
      const skills = payload["skills"] as JsonRecord;
      const discovered = new Map<string, string>();
      for (const name of readdirSync(workspaceSkillsDir)) {
        if (isIgnoredSkillEntry(name)) continue;
        const p = join(workspaceSkillsDir, name);
        try {
          if (!statSync(p).isDirectory()) continue;
        } catch {
          continue;
        }
        if (existsSync(join(p, "SKILL.md"))) discovered.set(name, p);
      }

      for (const skillName of [...discovered.keys()].sort()) {
        const skillDir = discovered.get(skillName) as string;
        const rawExisting = skills[skillName];
        const existing = normalizeSkillManifestEntry(rawExisting);
        if (
          rawExisting !== null &&
          rawExisting !== undefined &&
          !isRecord(rawExisting)
        ) {
          console.warn(
            `Malformed workspace manifest entry for '${skillName}'; rebuilding from disk`,
          );
        }
        try {
          const enabled = Boolean(existing["enabled"] ?? false);
          const channels = existing["channels"] ?? ["all"];
          let source: unknown;
          if (Object.keys(existing).length > 0) {
            source = existing["source"] ?? "customized";
          } else {
            source = skillName in builtinVersions ? "builtin" : "customized";
          }
          const metadata = buildSkillMetadata(skillName, skillDir, {
            source: String(source),
            protected: false,
          });
          const entry: JsonRecord = {
            enabled,
            channels,
            preload: existing["preload"] === true,
            source,
            metadata,
            requirements: metadata["requirements"],
            updated_at: metadata["updated_at"],
          };
          if ("config" in existing) entry["config"] = existing["config"];
          if (existing["tags"] !== null && existing["tags"] !== undefined) {
            entry["tags"] = existing["tags"];
          }
          entry["installation_origin"] = validatedOrigin(
            existing["installation_origin"] ?? null,
          );
          if (existing["installed_from"]) {
            entry["installed_from"] = existing["installed_from"];
          }
          skills[skillName] = entry;
        } catch (exc) {
          console.warn(
            `Skipping workspace skill '${skillName}' during reconcile`,
            exc,
          );
        }
      }
      for (const skillName of Object.keys(skills)) {
        if (!discovered.has(skillName)) delete skills[skillName];
      }
      reconciled = payload;
      return JSON.stringify(payload) !== original ? payload : false;
    },
  );
  if (reconciled === null) {
    throw new Error("reconcileWorkspaceManifest: mutator did not run");
  }
  if (result === false) return reconciled;
  return result as JsonRecord;
}

// --- Workspace listing + runtime skill resolution ---

function pythonTitle(value: string): string {
  return value
    .toLowerCase()
    .replace(
      /(^|[^a-zA-Z])([a-z])/g,
      (_m, pre: string, ch: string) => pre + ch.toUpperCase(),
    );
}

export function listWorkspaces(
  workingDir: string = resolveWorkingDir(),
): Array<{ agent_id: string; agent_name: string; workspace_dir: string }> {
  const workspaces: Array<{
    agent_id: string;
    agent_name: string;
    workspace_dir: string;
  }> = [];
  try {
    const cfgPath = join(
      workingDir,
      process.env.QWENPAW_CONFIG_FILE ?? "config.json",
    );
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as JsonRecord;
    const agents = isRecord(cfg["agents"]) ? cfg["agents"] : {};
    const profiles = isRecord(agents["profiles"]) ? agents["profiles"] : {};
    for (const agentId of Object.keys(profiles).sort()) {
      const profile = profiles[agentId] as JsonRecord;
      const workspaceDir = expandUserPath(
        String(profile["workspace_dir"] ?? ""),
      );
      // Python reads the name from <workspace>/agent.json (fallback
      // profile: agent_id.title()); the root config profile carries
      // no name of its own.
      let agentName = pythonTitle(agentId);
      try {
        const raw = JSON.parse(
          readFileSync(join(workspaceDir, "agent.json"), "utf8"),
        ) as JsonRecord;
        if (typeof raw["name"] === "string" && raw["name"]) {
          agentName = raw["name"] as string;
        }
      } catch {
        // missing agent.json: keep the title-cased fallback
      }
      workspaces.push({
        agent_id: agentId,
        agent_name: agentName || agentId,
        workspace_dir: workspaceDir,
      });
    }
  } catch (exc) {
    console.warn(`Failed to load configured workspaces: ${String(exc)}`);
  }
  return workspaces;
}

function expandUserPath(p: string): string {
  return p.replace(/^~(?=$|\/)/, process.env.HOME ?? "");
}

export function skillEnvKey(key: string): string {
  return key;
}

function shellExecutionPath(inheritedPath: string | undefined): string {
  const pythonBin = dirname(process.execPath);
  return inheritedPath ? pythonBin + delimiter + inheritedPath : pythonBin;
}

function whichSync(binary: string, pathEnv: string | undefined): string | null {
  const searchPath = pathEnv ?? "";
  const exts = [""];
  const dirs = searchPath === "" ? ["."] : searchPath.split(delimiter);
  const hasSep = binary.includes("/") || binary.includes("\\");
  const candidates: string[] = [];
  if (hasSep) {
    for (const ext of exts) candidates.push(binary + ext);
  } else {
    for (const d of dirs) {
      for (const ext of exts)
        candidates.push(join(d === "" ? "." : d, binary + ext));
    }
  }
  for (const cand of candidates) {
    try {
      const st = statSync(cand);
      if (!st.isFile()) continue;
      accessSync(cand, constants.X_OK);
      return cand;
    } catch {
      continue;
    }
  }
  return null;
}

function validateCardName(name: string): void {
  if (!name || typeof name !== "string") {
    throw new Error("DriverCard.name must be a non-empty string");
  }
  if (
    name.includes("\u0000") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..")
  ) {
    throw new Error(
      "DriverCard.name must not contain path separators, null bytes, or '..'",
    );
  }
  if (name === "." || name === "..") {
    throw new Error("DriverCard.name must be a safe file name");
  }
}

function cardPathsForName(cardsDir: string, name: string): string[] {
  validateCardName(name);
  const paths: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) paths.push(p);
    }
  };
  let isDir: boolean;
  try {
    isDir = statSync(cardsDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return [];
  walk(cardsDir);
  return paths
    .filter((p) => {
      const lower = p.toLowerCase();
      if (!lower.endsWith(".yaml") && !lower.endsWith(".yml")) return false;
      const rel = p
        .slice(cardsDir.length)
        .split(sep)
        .filter((x) => x !== "");
      if (rel.length < 2) return false;
      if (rel.some((part) => part.startsWith("."))) return false;
      const stem = basename(p).replace(/\.(yaml|yml)$/i, "");
      return stem === name;
    })
    .sort();
}

function loadCardMinimal(path: string): {
  name: unknown;
  protocol: unknown;
  enabled: unknown;
} {
  const raw = parseYaml(readFileSync(path, "utf8"));
  if (!isRecord(raw)) {
    throw new Error(`DriverCard YAML must be a mapping: ${path}`);
  }
  const required = ["name", "protocol", "endpoint"];
  const missing = required.filter((k) => !(k in raw)).sort();
  if (missing.length > 0) {
    throw new Error(
      `DriverCard ${path} missing required fields: ${missing.join(", ")}`,
    );
  }
  return {
    name: raw["name"],
    protocol: raw["protocol"],
    enabled: raw["enabled"] ?? true,
  };
}

export function checkSkillDependencies(
  requirements: SkillRequirements,
  env: Record<string, string>,
  workspaceDir: string | null,
): string[] {
  const missing: string[] = [];
  for (const envName of requirements.requireEnvs) {
    if (!env[skillEnvKey(envName)]) {
      missing.push(`Environment variable not set: ${envName}`);
    }
  }
  const searchPath = shellExecutionPath(env["PATH"]);
  for (const binary of requirements.requireBins) {
    if (whichSync(binary, searchPath) === null) {
      missing.push(`CLI binary not found on PATH: ${binary}`);
    }
  }
  if (workspaceDir !== null) {
    for (const name of requirements.requireMcps) {
      try {
        const paths = cardPathsForName(join(workspaceDir, "drivers"), name);
        if (paths.length === 0) {
          missing.push(`MCP server not configured: ${name}`);
          continue;
        }
        const card = loadCardMinimal(paths[0] as string);
        if (card.name !== name || card.protocol !== "mcp") {
          missing.push(`MCP server configuration is invalid: ${name}`);
        } else if (!card.enabled) {
          missing.push(`MCP server is disabled: ${name}`);
        }
      } catch {
        missing.push(`MCP server configuration is invalid: ${name}`);
      }
    }
  }
  return missing;
}

export function skillDependencyEnvironment(
  environments: Array<Record<string, string>>,
  skillName: string,
  config: unknown,
  requireEnvs: string[],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const source of environments) {
    for (const [key, value] of Object.entries(source)) {
      env[skillEnvKey(key)] = value;
    }
  }
  if (isRecord(config) && Object.keys(config).length > 0) {
    const overrides = buildSkillConfigEnvOverrides(
      skillName,
      config,
      requireEnvs,
    );
    for (const [key, value] of Object.entries(overrides)) {
      const k = skillEnvKey(key);
      if (!(k in env)) env[k] = value;
    }
  }
  return env;
}

export function resolveEffectiveSkills(
  workspaceDir: string,
  channelName: string,
): string[] {
  const manifest = readSkillManifest(workspaceDir);
  const skillsRaw = manifest["skills"];
  const skills: JsonRecord = isRecord(skillsRaw) ? skillsRaw : {};
  const skillsDir = getWorkspaceSkillsDir(workspaceDir);
  const resolved: string[] = [];
  for (const skillName of Object.keys(skills).sort()) {
    const entryRaw = skills[skillName];
    const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {};
    if (!entry["enabled"]) continue;
    const channelsRaw = entry["channels"];
    const channels =
      Array.isArray(channelsRaw) && channelsRaw.length > 0
        ? channelsRaw
        : ["all"];
    if (!channels.includes("all") && !channels.includes(channelName)) continue;
    const skillDir = join(skillsDir, skillName);
    if (!existsSync(skillDir)) continue;
    let errors: string[];
    try {
      const post = loadSkillFrontmatterFromDir(skillDir);
      const [requirements, parseErrors] = parseSkillRequirements(post);
      if (parseErrors.length === 0) {
        const env = skillDependencyEnvironment(
          [process.env as Record<string, string>],
          skillName,
          entry["config"],
          requirements.requireEnvs,
        );
        errors = checkSkillDependencies(requirements, env, workspaceDir);
      } else {
        errors = parseErrors;
      }
    } catch (exc) {
      errors = [String(exc)];
    }
    if (errors.length > 0) {
      console.error(
        `Skipping skill '${singleLineLogValue(skillName)}' in workspace ${singleLineLogValue(workspaceDir)}: ${singleLineLogValue(errors.join("; "))}`,
      );
      continue;
    }
    resolved.push(skillName);
  }
  return resolved;
}

export function selectPreloadSkills(
  workspaceDir: string,
  effectiveSkills: Iterable<string>,
): string[] {
  const manifest = readSkillManifest(workspaceDir);
  const entriesRaw = manifest["skills"];
  const entries: JsonRecord = isRecord(entriesRaw) ? entriesRaw : {};
  const selected: string[] = [];
  for (const name of effectiveSkills) {
    const entry = normalizeSkillManifestEntry(entries[name]);
    if (entry["preload"] === true) selected.push(name);
  }
  return selected;
}

// --- Workspace inventory cache + lazy reconcile ---

interface FileSignature {
  mtimeNs: string;
  ctimeNs: string;
  size: number;
  dev: string;
  ino: string;
}

function pathSignature(path: string): FileSignature | null {
  try {
    const st = statSync(path);
    return {
      mtimeNs: String(Math.round(st.mtimeMs * 1_000_000)),
      ctimeNs: String(Math.round(st.ctimeMs * 1_000_000)),
      size: st.size,
      dev: String(st.dev),
      ino: String(st.ino),
    };
  } catch {
    return null;
  }
}

interface WorkspaceInventory {
  manifest: FileSignature | null;
  skills: Array<[string, FileSignature, FileSignature]>;
}

const MAX_WORKSPACE_INVENTORIES = 256;
const workspaceInventories = new Map<string, WorkspaceInventory>();

function workspaceSkillInventory(workspaceDir: string): WorkspaceInventory {
  const manifest = getWorkspaceSkillManifestPath(workspaceDir);
  const skillRoot = getWorkspaceSkillsDir(workspaceDir);
  const skills: Array<[string, FileSignature, FileSignature]> = [];
  let children: string[];
  try {
    children = readdirSync(skillRoot).sort();
  } catch {
    children = [];
  }
  for (const name of children) {
    if (isIgnoredSkillEntry(name)) continue;
    const child = join(skillRoot, name);
    let childSig: FileSignature | null;
    try {
      if (!statSync(child).isDirectory()) continue;
      childSig = pathSignature(child);
    } catch {
      continue;
    }
    if (childSig === null) continue;
    const signature = pathSignature(join(child, "SKILL.md"));
    if (signature !== null) skills.push([name, childSig, signature]);
  }
  return { manifest: pathSignature(manifest), skills };
}

function skillsInventoryEqual(
  a: Array<[string, FileSignature, FileSignature]>,
  b: Array<[string, FileSignature, FileSignature]>,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function rememberWorkspaceInventory(
  key: string,
  inventory: WorkspaceInventory,
): void {
  workspaceInventories.delete(key);
  workspaceInventories.set(key, inventory);
  while (workspaceInventories.size > MAX_WORKSPACE_INVENTORIES) {
    const oldest = workspaceInventories.keys().next().value as string;
    workspaceInventories.delete(oldest);
  }
}

export function ensureSkillsInitialized(workspaceDir: string): void {
  const resolvedDir = resolve(expandUserPath(workspaceDir));
  const key = resolvedDir;
  const current = workspaceSkillInventory(resolvedDir);
  const cached = workspaceInventories.get(key);
  if (
    cached !== undefined &&
    JSON.stringify(cached.manifest) === JSON.stringify(current.manifest) &&
    skillsInventoryEqual(cached.skills, current.skills)
  ) {
    workspaceInventories.delete(key);
    workspaceInventories.set(key, cached);
    return;
  }
  reconcileWorkspaceManifest(resolvedDir);
  const reconciled = workspaceSkillInventory(resolvedDir);
  if (skillsInventoryEqual(reconciled.skills, current.skills)) {
    rememberWorkspaceInventory(key, reconciled);
  }
}

// --- Builtin sync status + update notices ---

export function getPoolBuiltinSyncStatus(
  opts: { poolSkills?: JsonRecord | null; workingDir?: string } = {},
): Record<string, JsonRecord> {
  const workingDir = opts.workingDir ?? resolveWorkingDir();
  const registry = getPackagedBuiltinRegistry();
  if (registry.size === 0) return {};
  const pref = getBuiltinSkillLanguagePreference(workingDir);
  let poolSkills: JsonRecord;
  if (opts.poolSkills !== undefined && opts.poolSkills !== null) {
    poolSkills = opts.poolSkills;
  } else {
    const manifest = readSkillPoolManifest(workingDir);
    const raw = manifest["skills"];
    poolSkills = isRecord(raw) ? raw : {};
  }
  const result: Record<string, JsonRecord> = {};
  for (const [name, variants] of registry) {
    const poolEntryRaw = poolSkills[name];
    if (poolEntryRaw === undefined || poolEntryRaw === null) continue;
    if (!isPoolBuiltinEntry(poolEntryRaw as JsonRecord)) continue;
    const poolEntry = poolEntryRaw as JsonRecord;
    const language = resolvePoolBuiltinLanguage(name, poolEntry, registry, {
      preferredLanguage: pref,
      workingDir,
    });
    const variant = variants.get(language);
    if (!variant) {
      result[name] = {
        sync_status: "removed",
        latest_version_text: "",
        available_languages: [...variants.keys()].sort(),
      };
      continue;
    }
    const currentVersionText = String(poolEntry["version_text"] ?? "");
    const status = getBuiltinVersionStatus(
      currentVersionText,
      variant.versionText,
    );
    result[name] = {
      sync_status: status === "current" ? "synced" : status,
      latest_version_text: status === "outdated" ? variant.versionText : "",
      available_languages: [...variants.keys()].sort(),
    };
  }
  for (const [name, poolEntryRaw] of Object.entries(poolSkills)) {
    if (!isPoolBuiltinEntry(poolEntryRaw as JsonRecord)) continue;
    if (registry.has(name)) continue;
    result[name] = {
      sync_status: "removed",
      latest_version_text: "",
      available_languages: [],
    };
  }
  return result;
}

function canonicalJsonStringify(value: unknown): string {
  const dump = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(dump).join(",")}]`;
    if (isRecord(v)) {
      return `{${Object.keys(v)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${dump(v[k])}`)
        .join(",")}}`;
    }
    return JSON.stringify(v) ?? "null";
  };
  return dump(value);
}

function builtinNoticeFingerprint(payload: unknown): string {
  return createHash("sha256")
    .update(canonicalJsonStringify(payload), "utf8")
    .digest("hex");
}

export function getPoolBuiltinUpdateNotice(
  workingDir: string = resolveWorkingDir(),
): JsonRecord {
  const registry = getPackagedBuiltinRegistry();
  const pref = getBuiltinSkillLanguagePreference(workingDir);
  const manifest = readSkillPoolManifest(workingDir);
  const poolSkillsRaw = manifest["skills"];
  const poolSkills: JsonRecord = isRecord(poolSkillsRaw) ? poolSkillsRaw : {};

  const previousBuiltinNames = new Set<string>();
  const prevRaw = manifest["builtin_skill_names"];
  if (Array.isArray(prevRaw)) {
    for (const n of prevRaw) {
      const s = String(n).trim();
      if (s) previousBuiltinNames.add(s);
    }
  }
  const currentBuiltinNames = new Set(registry.keys());

  const added: BuiltinImportCandidate[] = [];
  const missing: BuiltinImportCandidate[] = [];
  const updated: BuiltinImportCandidate[] = [];
  const removed: Array<BuiltinImportCandidate | JsonRecord> = [];

  for (const name of [...currentBuiltinNames].sort()) {
    const candidate = buildBuiltinImportCandidate(name, {
      poolSkills,
      registry,
      preferredLanguage: pref,
      workingDir,
    });
    const candidateStatus = String(candidate.status ?? "");
    if (candidateStatus === "removed") {
      removed.push(candidate);
      continue;
    }
    if (!previousBuiltinNames.has(name)) {
      added.push(candidate);
      continue;
    }
    if (candidateStatus === "missing") {
      missing.push(candidate);
      continue;
    }
    if (candidateStatus !== "current") {
      updated.push(candidate);
    }
  }

  for (const name of [...previousBuiltinNames]
    .filter((n) => !currentBuiltinNames.has(n))
    .sort()) {
    const currentRaw = poolSkills[name];
    const current: JsonRecord = isRecord(currentRaw) ? currentRaw : {};
    if (Object.keys(current).length === 0) continue;
    removed.push({
      name,
      description: String(current["description"] ?? ""),
      current_version_text: String(current["version_text"] ?? ""),
      current_source: String(current["source"] ?? ""),
    });
  }

  const actionable = new Set<string>();
  for (const item of [...added, ...missing, ...updated]) {
    if (String(item.status ?? "") !== "current") actionable.add(item.name);
  }
  const actionableSkillNames = [...actionable].sort();
  const totalChanges =
    added.length + missing.length + updated.length + removed.length;
  let fingerprint = "";
  if (totalChanges > 0) {
    fingerprint = builtinNoticeFingerprint({
      added: added.map((item) => ({
        name: item.name,
        version_text: item.version_text,
        current_language: item.current_language,
        status: item.status,
      })),
      missing: missing.map((item) => ({
        name: item.name,
        status: item.status,
        version_text: item.version_text,
        current_language: item.current_language,
        current_version_text: item.current_version_text,
      })),
      updated: updated.map((item) => ({
        name: item.name,
        status: item.status,
        version_text: item.version_text,
        current_language: item.current_language,
        current_version_text: item.current_version_text,
      })),
      removed: removed.map((item) => ({
        name: item["name"],
        current_version_text: item["current_version_text"],
        current_source: item["current_source"],
      })),
    });
  }

  return {
    fingerprint,
    has_updates: totalChanges > 0,
    total_changes: totalChanges,
    actionable_skill_names: actionableSkillNames,
    added,
    missing,
    updated,
    removed,
  };
}

function resolveBuiltinUpdateVariant(
  skillName: string,
  language: string | null,
  registry: Map<string, Map<string, BuiltinSkillVariant>>,
  workingDir: string,
): [string, string, BuiltinSkillVariant] {
  const canonicalName = canonicalBuiltinSkillName(skillName, registry);
  if (!registry.has(canonicalName)) {
    throw new SkillsError(`'${skillName}' is not a builtin skill`);
  }
  const manifest = readSkillPoolManifest(workingDir);
  const skillsRaw = manifest["skills"];
  const skills: JsonRecord = isRecord(skillsRaw) ? skillsRaw : {};
  const existingRaw = skills[canonicalName];
  if (
    existingRaw === undefined ||
    existingRaw === null ||
    !isPoolBuiltinEntry(existingRaw as JsonRecord)
  ) {
    throw new SkillsError(`'${canonicalName}' is not a builtin pool skill`);
  }
  const existing = existingRaw as JsonRecord;
  const pref = getBuiltinSkillLanguagePreference(workingDir);
  const selectedLanguage = normalizeBuiltinSkillLanguage(
    language ||
      resolvePoolBuiltinLanguage(canonicalName, existing, registry, {
        preferredLanguage: pref,
        workingDir,
      }) ||
      (typeof existing["builtin_language"] === "string"
        ? (existing["builtin_language"] as string)
        : null),
    pref,
  );
  const variant = registry.get(canonicalName)?.get(selectedLanguage);
  if (!variant) {
    throw new SkillsError(
      `Packaged builtin '${canonicalName}' does not support language '${selectedLanguage}'`,
    );
  }
  return [canonicalName, selectedLanguage, variant];
}

export function updateSingleBuiltin(
  skillName: string,
  opts: {
    language?: string | null;
    onlyIfNewer?: boolean;
    workingDir?: string;
  } = {},
): JsonRecord {
  const workingDir = opts.workingDir ?? resolveWorkingDir();
  const registry = getPackagedBuiltinRegistry();
  const [canonicalName, selectedLanguage, variant] =
    resolveBuiltinUpdateVariant(
      skillName,
      opts.language ?? null,
      registry,
      workingDir,
    );
  const poolDir = getSkillPoolDir(workingDir);
  mkdirSync(poolDir, { recursive: true });
  const target = join(poolDir, canonicalName);
  const transactionRoot = mkdtempSync(
    join(poolDir, `.builtin_update_${canonicalName}_`),
  );
  const stagedTarget = join(transactionRoot, "staged");
  const backupTarget = join(transactionRoot, "backup");
  let targetReplaced = false;

  const rollbackTarget = (): void => {
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    if (existsSync(backupTarget)) renameSync(backupTarget, target);
    targetReplaced = false;
  };

  try {
    copySkillDir(variant.skillDir, stagedTarget);
    try {
      const result = mutatePoolManifest((payload) => {
        if (!isRecord(payload["skills"])) payload["skills"] = {};
        const skills = payload["skills"] as JsonRecord;
        const currentRaw = skills[canonicalName];
        const current: JsonRecord = isRecord(currentRaw) ? currentRaw : {};
        if (!isPoolBuiltinEntry(current)) {
          throw new SkillsError(
            `'${canonicalName}' is not a builtin pool skill`,
          );
        }
        if (
          opts.onlyIfNewer &&
          (resolvePoolBuiltinLanguage(canonicalName, current, registry, {
            workingDir,
          }) !== selectedLanguage ||
            getBuiltinVersionStatus(
              String(current["version_text"] ?? ""),
              variant.versionText,
            ) !== "outdated")
        ) {
          return false;
        }
        if (existsSync(target)) renameSync(target, backupTarget);
        try {
          renameSync(stagedTarget, target);
          targetReplaced = true;
        } catch (exc) {
          rollbackTarget();
          throw exc;
        }
        const entry = buildSkillMetadata(canonicalName, target, {
          source: "builtin",
          protected: false,
        });
        entry["builtin_language"] = selectedLanguage;
        entry["builtin_source_name"] = variant.sourceName;
        if ("config" in current) entry["config"] = current["config"];
        if ("tags" in current) entry["tags"] = current["tags"];
        copyPoolSkillAutomation(current, entry);
        skills[canonicalName] = entry;
        return entry;
      }, workingDir);
      return (result as JsonRecord) || {};
    } catch (exc) {
      if (targetReplaced || existsSync(backupTarget)) rollbackTarget();
      throw exc;
    }
  } finally {
    rmSync(transactionRoot, { recursive: true, force: true });
  }
}

export function autoUpdateBuiltinSkills(
  skillName: string | null = null,
  workingDir: string = resolveWorkingDir(),
): JsonRecord {
  const updated: JsonRecord[] = [];
  const failed: JsonRecord[] = [];
  let checked = 0;

  const registry = getPackagedBuiltinRegistry();
  const manifest = readSkillPoolManifest(workingDir);
  const entriesRaw = manifest["skills"];
  const entries: JsonRecord = isRecord(entriesRaw) ? entriesRaw : {};

  for (const name of Object.keys(entries).sort()) {
    const entry = normalizeSkillManifestEntry(entries[name]);
    if (!readPoolSkillAutomation(entry).autoUpdate) continue;
    if (skillName !== null && name !== skillName) continue;
    if (!isPoolBuiltinEntry(entry)) continue;
    const variants = registry.get(name);
    if (!variants || variants.size === 0) continue;
    checked += 1;

    const configuredLanguage = String(entry["builtin_language"] ?? "")
      .trim()
      .toLowerCase();
    const currentVersionText = String(entry["version_text"] ?? "");
    if (configuredLanguage && !variants.has(configuredLanguage)) {
      failed.push({
        skill: name,
        language: configuredLanguage,
        from_version: currentVersionText,
        to_version: "",
        reason: "language_unavailable",
      });
      continue;
    }
    const language =
      configuredLanguage ||
      resolvePoolBuiltinLanguage(name, entry, registry, {
        preferredLanguage: getBuiltinSkillLanguagePreference(workingDir),
        workingDir,
      });
    const variant = variants.get(language);
    const targetVersionText = variant ? String(variant.versionText ?? "") : "";
    if (!variant) {
      failed.push({
        skill: name,
        language,
        from_version: currentVersionText,
        to_version: targetVersionText,
        reason: "language_unavailable",
      });
      continue;
    }
    const status = getBuiltinVersionStatus(
      currentVersionText,
      targetVersionText,
    );
    if (status !== "outdated") continue;

    let resultEntry: JsonRecord;
    try {
      resultEntry = updateSingleBuiltin(name, {
        language,
        onlyIfNewer: true,
        workingDir,
      });
    } catch (exc) {
      console.warn(`builtin auto-update failed for '${name}'`, exc);
      failed.push({
        skill: name,
        language,
        from_version: currentVersionText,
        to_version: targetVersionText,
        reason: "update_failed",
        detail: String(exc),
      });
      continue;
    }
    if (Object.keys(resultEntry).length === 0) continue;
    updated.push({
      skill: name,
      language,
      from_version: currentVersionText,
      to_version: targetVersionText,
    });
  }

  return { updated, failed, checked };
}
