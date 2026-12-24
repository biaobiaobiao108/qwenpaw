import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resourceRoot } from "../config/resource-root.ts";
import {
  channelConfigDefaults,
  parseChannelDescriptor,
  type ChannelDescriptor,
} from "../channel-protocol/descriptor.ts";

export const BUILTIN_CHANNEL_KEYS = [
  "telegram",
  "discord",
  "feishu",
  "qq",
  "wechat",
] as const;
export type BuiltinChannelKey = (typeof BUILTIN_CHANNEL_KEYS)[number];

const descriptorCache = new Map<string, ChannelDescriptor>();

export function loadBuiltinDescriptor(key: string): ChannelDescriptor {
  const cached = descriptorCache.get(key);
  if (cached) return cached;
  const path = join(resourceRoot(), "channels", "builtin", key, "channel.json");
  const descriptor = parseChannelDescriptor(
    JSON.parse(readFileSync(path, "utf8")) as unknown,
  );
  descriptorCache.set(key, descriptor);
  return descriptor;
}

export interface CatalogConfigField {
  name: string;
  label: string;
  type: string;
  json_type?: string;
  options?: string[];
  help?: string;
  placeholder?: string;
  required?: boolean;
  default?: unknown;
}

export function configFields(
  schema: ChannelDescriptor["config_schema"],
  names?: string[],
): CatalogConfigField[] {
  const properties = schema.properties;
  const requested = (names ?? Object.keys(properties)).filter(
    (name) => typeof name === "string" && name in properties,
  );
  const presentation =
    typeof schema["x-ui"] === "object" && schema["x-ui"] !== null
      ? (schema["x-ui"] as Record<string, unknown>)
      : {};
  const layout = Array.isArray(presentation.config_fields)
    ? (presentation.config_fields as Record<string, unknown>[])
    : [];
  const declared = new Map<string, Record<string, unknown>>();
  for (const item of layout) {
    if (
      typeof item === "object" &&
      item !== null &&
      typeof item.name === "string" &&
      requested.includes(item.name) &&
      !declared.has(item.name)
    ) {
      declared.set(item.name, item);
    }
  }
  const ordered = [
    ...declared.keys(),
    ...requested.filter((name) => !declared.has(name)),
  ];
  const result: CatalogConfigField[] = [];
  for (const name of ordered) {
    const field = properties[name] as Record<string, unknown>;
    const alternatives = Array.isArray(field.anyOf)
      ? (field.anyOf as Record<string, unknown>[])
      : [];
    const value = alternatives.find((item) => item.type !== "null") ?? field;
    let kind: unknown = value.type;
    if (Array.isArray(kind)) {
      const choices = kind.filter((item) => item !== "null");
      kind = choices.length === 1 ? choices[0] : undefined;
    }
    if (
      typeof kind !== "string" ||
      !["boolean", "integer", "number", "string", "object", "array"].includes(
        kind,
      )
    ) {
      continue;
    }
    const widgetByKind: Record<string, string> = {
      boolean: "switch",
      integer: "number",
      number: "number",
      object: "json",
      array: "json",
    };
    const row: CatalogConfigField = {
      name,
      label: typeof field.title === "string" ? field.title : name,
      type: widgetByKind[kind] ?? "text",
    };
    if (kind === "object" || kind === "array") {
      row.type = "json";
      row.json_type = kind;
    }
    if (kind !== "object" && kind !== "array" && Array.isArray(value.enum)) {
      row.type = "select";
      row.options = value.enum as string[];
    } else if (
      kind === "string" &&
      ["secret", "token", "password"].some((part) => name.includes(part))
    ) {
      row.type = "password";
    }
    const local =
      typeof field["x-ui"] === "object" && field["x-ui"] !== null
        ? (field["x-ui"] as Record<string, unknown>)
        : {};
    const ui = { ...(declared.get(name) ?? {}), ...local };
    for (const key of ["label", "help", "placeholder"] as const) {
      if (key in ui) {
        (row as unknown as Record<string, unknown>)[key] = structuredClone(
          ui[key],
        );
      }
    }
    if (
      kind === "string" &&
      !("enum" in value) &&
      typeof ui.type === "string" &&
      (ui.type === "text" || ui.type === "password")
    ) {
      row.type = ui.type;
    }
    if (typeof ui.required === "boolean") row.required = ui.required;
    const requiredList = Array.isArray(schema.required) ? schema.required : [];
    if (requiredList.includes(name)) row.required = true;
    if ("default" in field) row.default = field.default;
    result.push(row);
  }
  return result;
}

export interface BuiltinCatalogRow {
  label: string;
  description: string;
  plugin_id: string;
  owner: string;
  form_kind: string;
  process_mode: string;
  config_schema: ChannelDescriptor["config_schema"];
  config_fields: CatalogConfigField[];
  defaults: Record<string, unknown>;
  availability: string;
  global_enabled: boolean;
  icon: string;
  doc_url: string;
}

export function builtinCatalogRow(key: BuiltinChannelKey): BuiltinCatalogRow {
  const descriptor = loadBuiltinDescriptor(key);
  return {
    label: descriptor.label.en || key,
    description: "",
    plugin_id: key,
    owner: "builtin",
    form_kind: "schema",
    process_mode: "in_process",
    config_schema: descriptor.config_schema,
    config_fields: configFields(
      descriptor.config_schema,
      descriptor.config_fields,
    ),
    defaults: channelConfigDefaults(descriptor.config_schema),
    availability: "",
    global_enabled: true,
    icon: "",
    doc_url: "https://qwenpaw.agentscope.io/docs/channels",
  };
}
