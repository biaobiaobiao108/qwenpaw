// Port of SharedChannelDescriptor.from_mapping validation in
// channel_protocol/shared.py (closed field sets per schema_version,
// constant process/dependency modes, en+zh labels, config_fields must
// match schema properties exactly).
export class DescriptorValidationError extends Error {}

export interface ChannelDescriptor {
  schema_version: number;
  channel_key: string;
  label: { en: string; zh: string };
  process_mode: string;
  dependency_mode: string;
  entrypoint: { scope: string; module: string; qualname: string };
  config_schema: {
    type: string;
    properties: Record<string, Record<string, unknown>>;
    [key: string]: unknown;
  };
  config_fields: string[];
  capabilities: string[];
  requirements_file?: string;
  requires?: string[];
}

const BASE_FIELDS = new Set([
  "schema_version",
  "channel_key",
  "label",
  "process_mode",
  "dependency_mode",
  "entrypoint",
  "config_schema",
  "config_fields",
  "capabilities",
]);
const DEPENDENCY_FIELDS: Record<number, string> = {
  2: "requirements_file",
  3: "requires",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new DescriptorValidationError(message);
}

export function parseChannelDescriptor(value: unknown): ChannelDescriptor {
  if (!isRecord(value)) fail("descriptor must be an object");
  const version = value.schema_version;
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    !(version in DEPENDENCY_FIELDS)
  ) {
    fail("schema_version must be integer 2 or 3");
  }
  const allowed = new Set(BASE_FIELDS);
  allowed.add(DEPENDENCY_FIELDS[version] as string);
  if (version === 2) allowed.add("requirements_file");
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`unknown descriptor field: ${key}`);
  }
  for (const key of BASE_FIELDS) {
    if (!(key in value)) fail(`missing descriptor field: ${key}`);
  }
  if (value.process_mode !== "runner_process") {
    fail("process_mode must be runner_process");
  }
  if (value.dependency_mode !== "shared") {
    fail("dependency_mode must be shared");
  }
  if (
    "requirements_file" in value &&
    value.requirements_file !== "requirements.txt"
  ) {
    fail("requirements_file must be requirements.txt");
  }
  const requires = value.requires ?? [];
  if (
    !Array.isArray(requires) ||
    requires.some(
      (name) => typeof name !== "string" || !name || name !== name.trim(),
    )
  ) {
    fail("requires must name optional dependencies");
  }
  const label = value.label;
  if (
    !isRecord(label) ||
    typeof label.en !== "string" ||
    !label.en ||
    typeof label.zh !== "string" ||
    !label.zh
  ) {
    fail("label requires en and zh");
  }
  const schema = value.config_schema;
  if (!isRecord(schema) || schema.type !== "object") {
    fail("config_schema must describe an object");
  }
  const properties = schema.properties;
  if (
    !isRecord(properties) ||
    Object.values(properties).some((prop) => !isRecord(prop))
  ) {
    fail("config_schema properties are invalid");
  }
  const fields = value.config_fields;
  if (
    !Array.isArray(fields) ||
    fields.some((name) => typeof name !== "string") ||
    new Set(fields).size !== fields.length ||
    new Set(fields).size !== Object.keys(properties).length ||
    !(fields as string[]).every((name) => name in properties)
  ) {
    fail("config_fields must match schema properties exactly");
  }
  const capabilities = value.capabilities;
  if (
    !Array.isArray(capabilities) ||
    capabilities.some((name) => typeof name !== "string" || !name)
  ) {
    fail("capabilities must be non-empty strings");
  }
  const entrypoint = value.entrypoint;
  if (
    !isRecord(entrypoint) ||
    typeof entrypoint.module !== "string" ||
    !entrypoint.module ||
    typeof entrypoint.qualname !== "string" ||
    !entrypoint.qualname ||
    entrypoint.scope !== "runner"
  ) {
    fail("entrypoint must be a runner entrypoint with module and qualname");
  }
  if (typeof value.channel_key !== "string" || !value.channel_key) {
    fail("channel_key must be a non-empty string");
  }
  const descriptor: ChannelDescriptor = {
    schema_version: version,
    channel_key: value.channel_key,
    label: { en: label.en, zh: label.zh },
    process_mode: "runner_process",
    dependency_mode: "shared",
    entrypoint: {
      scope: "runner",
      module: entrypoint.module,
      qualname: entrypoint.qualname,
    },
    config_schema: schema as ChannelDescriptor["config_schema"],
    config_fields: [...(fields as string[])],
    capabilities: [...(capabilities as string[])],
  };
  if (version === 2) {
    descriptor.requirements_file =
      typeof value.requirements_file === "string"
        ? value.requirements_file
        : "requirements.txt";
  } else {
    descriptor.requires = [...(requires as string[])];
  }
  return descriptor;
}

/** Defaults from a JSON-schema-like config_schema (property defaults). */
export function channelConfigDefaults(
  schema: ChannelDescriptor["config_schema"],
): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    if ("default" in prop) defaults[name] = prop.default;
    else if (prop.type === "boolean") defaults[name] = false;
    else if (prop.type === "string") defaults[name] = "";
    else if (prop.type === "integer" || prop.type === "number")
      defaults[name] = 0;
    else if (prop.type === "array") defaults[name] = [];
    else defaults[name] = null;
  }
  return defaults;
}
