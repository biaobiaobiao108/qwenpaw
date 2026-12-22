// Ports of drivers/adapters/env_ref.py and mcp_binding.py.
import {
  maskSecretValue,
  restoreMaskedSecretValue,
} from "../security/secret-store.ts";
import type { CredentialRecord } from "./types.ts";
export { maskSecretValue, restoreMaskedSecretValue };
const ENV_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
export interface EnvTemplate {
  format: string;
  varNames: string[];
  isSingle: boolean;
}
export function parseEnvTemplate(value: string): EnvTemplate | null {
  if (!value.includes("$")) return null;
  const names = [...value.matchAll(ENV_REF_RE)].map((m) => m[1]!);
  if (names.length === 0) return null;
  return {
    format: value.replaceAll(ENV_REF_RE, "{value}"),
    varNames: names,
    isSingle: names.length === 1,
  };
}
export function envAlias(varName: string): string {
  return `env_${varName.trim().toLowerCase()}`;
}
export function envRef(varName: string): string {
  return `env:${varName.trim()}`;
}
const SAFE_KEY_PATTERN = /[^a-z0-9_]+/g;
const PUBLIC_HEADER_KEYS = new Set([
  "accept",
  "content-type",
  "user-agent",
  "x-client-name",
]);
const SECRET_HEADER_KEYS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
]);
const PUBLIC_ENV_KEYS = new Set(["NODE_ENV", "LOG_LEVEL", "DEBUG", "MCP_MODE"]);
const SECRET_ENV_KEY_PARTS = [
  "KEY",
  "TOKEN",
  "SECRET",
  "PASSWORD",
  "PASSWD",
  "CREDENTIAL",
  "AUTH",
];
export function normalizeSecretKey(
  name: string,
  existing?: Set<string> | null,
): string {
  let base = name
    .trim()
    .toLowerCase()
    .replace(SAFE_KEY_PATTERN, "_")
    .replace(/^_+|_+$/g, "");
  if (!base) base = "secret";
  if (!existing || !existing.has(base)) return base;
  let index = 2;
  while (existing.has(`${base}_${index}`)) index += 1;
  return `${base}_${index}`;
}
export function classifyMcpBinding(
  section: string,
  key: string,
): "public" | "secret" {
  if (section === "headers") {
    const lowered = key.trim().toLowerCase();
    if (SECRET_HEADER_KEYS.has(lowered)) return "secret";
    if (PUBLIC_HEADER_KEYS.has(lowered)) return "public";
    return "secret";
  }
  if (section === "env") {
    const stripped = key.trim();
    const upper = stripped.toUpperCase();
    if (SECRET_ENV_KEY_PARTS.some((part) => upper.includes(part)))
      return "secret";
    if (PUBLIC_ENV_KEYS.has(stripped) || PUBLIC_ENV_KEYS.has(upper))
      return "public";
    return "secret";
  }
  return "secret";
}
export function splitMcpBinding(
  section: string,
  values: Record<string, string>,
  opts: { forceSecret?: boolean } = {},
): { public: Record<string, string>; secrets: Record<string, string> } {
  const pub: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(values ?? {})) {
    const target = opts.forceSecret
      ? "secret"
      : classifyMcpBinding(section, String(key));
    if (target === "public") pub[String(key)] = String(value);
    else secrets[String(key)] = String(value);
  }
  return { public: pub, secrets };
}
export type BindingSpec =
  | { source: "literal"; value: string }
  | { source: "credential"; credential: string; field: string; format?: string }
  | Record<string, unknown>;
export function sourceBindingFromSplit(
  publicValues: Record<string, string>,
  secretRefs: Record<string, string>,
  credentialAlias: string,
): Record<string, BindingSpec> {
  const binding: Record<string, BindingSpec> = {};
  for (const [key, value] of Object.entries(publicValues)) {
    binding[key] = { source: "literal", value: String(value) };
  }
  for (const [key, secretKey] of Object.entries(secretRefs)) {
    binding[key] = {
      source: "credential",
      credential: credentialAlias,
      field: secretKey,
    };
  }
  return binding;
}
export interface EnvRefPlan {
  envBindings: Record<string, BindingSpec>;
  envAliases: Record<string, string>;
  plainSecrets: Record<string, string>;
  multiRefKeys: string[];
}
export function planEnvRefBindings(
  secrets: Record<string, string>,
): EnvRefPlan {
  const plan: EnvRefPlan = {
    envBindings: {},
    envAliases: {},
    plainSecrets: {},
    multiRefKeys: [],
  };
  const usedAliases = new Set<string>();
  for (const [rawKey, rawValue] of Object.entries(secrets ?? {})) {
    const key = String(rawKey);
    const value = String(rawValue);
    const template = parseEnvTemplate(value);
    if (template?.isSingle) {
      const varName = template.varNames[0]!;
      let alias = envAlias(varName);
      if (usedAliases.has(alias)) {
        let index = 2;
        while (usedAliases.has(`${alias}_${index}`)) index += 1;
        alias = `${alias}_${index}`;
      }
      usedAliases.add(alias);
      plan.envAliases[alias] = varName;
      const spec: BindingSpec = {
        source: "credential",
        credential: alias,
        field: "value",
      };
      if (template.format !== "{value}") {
        (spec as Record<string, unknown>).format = template.format;
      }
      plan.envBindings[key] = spec;
      continue;
    }
    plan.plainSecrets[key] = value;
    if (template) plan.multiRefKeys.push(key);
  }
  return plan;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function envRefTemplate(
  spec: Record<string, unknown>,
  envAliases?: Record<string, string> | null,
): string | null {
  const credential = String(spec.credential ?? "");
  if (!credential.startsWith("env_")) return null;
  let varName = envAliases?.[credential] ?? "";
  if (!varName) varName = credential.slice(4).toUpperCase();
  const fmt = String(spec.format ?? "{value}");
  return fmt.replaceAll("{value}", "${" + varName + "}");
}
function isEnvRefSpec(
  spec: unknown,
  envAliases?: Record<string, string> | null,
): spec is Record<string, unknown> {
  if (!isRecord(spec) || spec.source !== "credential") return false;
  if (!envAliases) return false;
  return String(spec.credential ?? "") in envAliases;
}
export function bindingToResponse(
  binding: unknown,
  credential: CredentialRecord | null,
  opts: { credentialAlias: string; envAliases?: Record<string, string> | null },
): Record<string, string> {
  if (!isRecord(binding)) return {};
  if (!("public" in binding) && !("secret_refs" in binding)) {
    const result: Record<string, string> = {};
    const secrets = credential?.secrets ?? {};
    for (const [key, spec] of Object.entries(binding)) {
      if (isRecord(spec) && spec.source === "literal") {
        result[key] = String(spec.value ?? "");
      } else if (isEnvRefSpec(spec, opts.envAliases)) {
        const template = envRefTemplate(spec, opts.envAliases);
        if (template) result[key] = template;
      } else if (
        isRecord(spec) &&
        spec.source === "credential" &&
        spec.credential === opts.credentialAlias
      ) {
        result[key] = maskSecretValue(
          String(secrets[String(spec.field ?? "")] ?? ""),
        );
      } else if (!isRecord(spec)) {
        result[key] = String(spec);
      }
    }
    return result;
  }
  const result: Record<string, string> = {};
  const publicRaw = isRecord(binding.public) ? binding.public : {};
  for (const [key, value] of Object.entries(publicRaw))
    result[key] = String(value);
  const secrets = credential?.secrets ?? {};
  const secretRefs = isRecord(binding.secret_refs) ? binding.secret_refs : {};
  for (const [outputName, secretKey] of Object.entries(secretRefs)) {
    result[outputName] = maskSecretValue(
      String(secrets[String(secretKey)] ?? ""),
    );
  }
  return result;
}
export function bindingPlainKeys(
  binding: unknown,
  opts: { credentialAlias: string; envAliases?: Record<string, string> | null },
): Record<string, string> {
  if (!isRecord(binding)) return {};
  if (!("public" in binding) && !("secret_refs" in binding)) {
    const result: Record<string, string> = {};
    for (const [key, spec] of Object.entries(binding)) {
      if (isRecord(spec) && spec.source === "literal") {
        result[key] = String(spec.value ?? "");
      } else if (isEnvRefSpec(spec, opts.envAliases)) {
        const template = envRefTemplate(spec, opts.envAliases);
        if (template) result[key] = template;
      } else if (
        isRecord(spec) &&
        spec.source === "credential" &&
        spec.credential === opts.credentialAlias
      ) {
        result[key] = "";
      } else if (!isRecord(spec)) {
        result[key] = String(spec);
      }
    }
    return result;
  }
  const result: Record<string, string> = {};
  const publicRaw = isRecord(binding.public) ? binding.public : {};
  for (const [key, value] of Object.entries(publicRaw))
    result[key] = String(value);
  const secretRefs = isRecord(binding.secret_refs) ? binding.secret_refs : {};
  for (const key of Object.keys(secretRefs)) result[key] = "";
  return result;
}
