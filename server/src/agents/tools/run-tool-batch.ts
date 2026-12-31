// The result state mirrors the batch ok flag; content is the
// JSON summary plus collected non-text blocks. The tool contract
// is a plain string (success) or thrown ToolResultError (error),
// so the JSON payload text is returned on success and thrown on
// failure. Non-text blocks from sub-tools are not representable
// (all tools return text). Sub-tools are invoked through
// ctx.toolkit; no agent-state check exists, and INTERRUPTED
// chunk states have no counterpart.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  ToolResultError,
  type Tool,
  type ToolContext,
} from "../../agentscope/toolkit.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { toolResultText } from "../../agentscope/message.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";

export const MAX_BATCH_STEPS = 50;
export const DEFAULT_MAX_EXECUTION_STEPS = 500;
export const MAX_PARALLEL_BATCH_STEPS = 4;

const STEP_REF_RE = /^\$\{steps\.(\d+)(?:\.([A-Za-z0-9_.-]+))?\}$/;
const STEP_REF_INLINE_RE = /\$\{steps\.(\d+)(?:\.([A-Za-z0-9_.-]+))?\}/g;
const VAR_REF_RE = /^\$\{vars\.([A-Za-z0-9_.-]+)\}$/;
const VAR_REF_INLINE_RE = /\$\{vars\.([A-Za-z0-9_.-]+)\}/g;
const ARG_REF_RE = /^\$\{args\.([A-Za-z0-9_.-]+)\}$/;
const ARG_REF_INLINE_RE = /\$\{args\.([A-Za-z0-9_.-]+)\}/g;
const SIMPLE_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/;
const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COMPARE_RE = /^(.*?)\s*(==|!=|<=|>=|<|>)\s*(.*?)$/;
const ARITHMETIC_TRIGGER_RE = /[+\-*/%()]/;
const ARITHMETIC_EXPR_CHARS_RE =
  /^[A-Za-z_][A-Za-z0-9_]*$|^[A-Za-z0-9_\s.+\-*/%()]+$/;

type JsonValue = unknown;
type StepResult = Record<string, unknown>;

function jsonStringify(value: unknown): string {
  const out = JSON.stringify(value);
  return out === undefined ? "null" : out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrorText(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.startsWith("error:") || lower.startsWith("command failed ");
}

interface TextBlockLike {
  type: "text";
  text: string;
}

// JSON.parse would round integers past 2^53 and long decimals through
// double; when a literal is too long to survive that round-trip, the
// parsed copy is not offered at all and the original text stands.
function hasUnsafeJsonNumber(text: string): boolean {
  for (const match of text.matchAll(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const digits = match[0].replace(/[-+.eE]/g, "").replace(/^0+/, "");
    if (digits.length > 15) return true;
  }
  return false;
}

function responsePayload(
  text: string,
  threw: boolean,
  parseJson = false,
): StepResult & { _raw_blocks: TextBlockLike[] } {
  const blocks: TextBlockLike[] = [{ type: "text", text }];
  // ok comes from execution, never from parsing the output: a
  // successful command printing {"ok":false} is still a success.
  if (!threw && !isErrorText(text)) {
    if (parseJson && !hasUnsafeJsonNumber(text)) {
      try {
        const value = JSON.parse(text) as unknown;
        return { ok: true, text, value, _raw_blocks: blocks };
      } catch {
        // Not JSON; the text above is the result.
      }
    }
    return { ok: true, text, _raw_blocks: blocks };
  }
  return { ok: false, error: text, _raw_blocks: blocks };
}

export function resolveStepRefs(
  value: JsonValue,
  results: StepResult[],
  variables: Record<string, unknown> = {},
  opts: { shellQuote?: boolean } = {},
): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => resolveStepRefs(item, results, variables, opts));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveStepRefs(v, results, variables, opts);
    }
    return out;
  }
  if (typeof value === "string") {
    return resolveRefString(value, results, variables, opts.shellQuote);
  }
  return value;
}

export function shellQuoteValue(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function resolveRefString(
  value: string,
  results: StepResult[],
  variables: Record<string, unknown>,
  shellQuote = false,
): JsonValue {
  // Values interpolated into a shell command are untrusted data:
  // wrap each substituted fragment in single quotes so separators,
  // expansions and globs in the value stay literal.
  const render = (resolved: JsonValue): string =>
    shellQuote
      ? shellQuoteValue(stringifyResolved(resolved))
      : stringifyResolved(resolved);
  const stepMatch = STEP_REF_RE.exec(value);
  if (stepMatch) {
    const resolved = lookupStepRef(
      stepMatch[1] as string,
      stepMatch[2],
      results,
      value,
    );
    return shellQuote ? render(resolved) : resolved;
  }
  const varMatch = VAR_REF_RE.exec(value);
  if (varMatch) {
    const resolved = lookupVar(varMatch[1] as string, variables, value);
    return shellQuote ? render(resolved) : resolved;
  }
  let out = value.replace(
    STEP_REF_INLINE_RE,
    (_m, idx: string, path?: string) =>
      render(lookupStepRef(idx, path, results, value)),
  );
  out = out.replace(VAR_REF_INLINE_RE, (_m, path: string) =>
    render(lookupVar(path, variables, value)),
  );
  return out;
}

function stringifyResolved(resolved: JsonValue): string {
  return typeof resolved === "string" ? resolved : jsonStringify(resolved);
}

function lookupStepRef(
  stepIndexText: string,
  path: string | undefined,
  results: StepResult[],
  original: string,
): JsonValue {
  const stepIndex = Number.parseInt(stepIndexText, 10);
  let current: JsonValue = undefined;
  let found = false;
  for (let i = results.length - 1; i >= 0; i--) {
    if ((results[i] as StepResult).step === stepIndex) {
      current = results[i] as StepResult;
      found = true;
      break;
    }
  }
  if (!found) {
    throw new Error(`Step reference has no result: ${original}`);
  }
  if (!path) return current;
  for (const part of path.split(".")) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(part)) {
        throw new Error(`Invalid list index in step reference: ${original}`);
      }
      const idx = Number.parseInt(part, 10);
      if (idx >= current.length) {
        throw new Error(
          `List index out of range in step reference: ${original}`,
        );
      }
      current = current[idx];
    } else if (isPlainRecord(current)) {
      if (!(part in current)) {
        throw new Error(`Missing key '${part}' in step reference: ${original}`);
      }
      current = current[part];
    } else {
      throw new Error(`Cannot resolve step reference: ${original}`);
    }
  }
  return current;
}

function lookupVar(
  path: string,
  variables: Record<string, unknown>,
  original: string,
): JsonValue {
  let current: JsonValue = variables;
  for (const part of path.split(".")) {
    if (!isPlainRecord(current) || !(part in current)) {
      throw new Error(`Missing var reference: ${original}`);
    }
    current = current[part];
  }
  return current;
}

function actionToolName(step: Record<string, unknown>): string {
  return String(step.tool_name || step.tool || "").trim();
}

function actionArguments(step: Record<string, unknown>): unknown {
  return step.arguments || step.args || {};
}

export function buildLabelMap(actions: unknown[]): Map<string, number> {
  const labels = new Map<string, number>();
  actions.forEach((step, index) => {
    if (!isPlainRecord(step)) return;
    if (actionToolName(step) !== "label") return;
    const args = actionArguments(step);
    if (!isPlainRecord(args)) throw new Error("arguments must be an object");
    const name = String(args.name ?? "").trim();
    if (!name) throw new Error("label step requires arguments.name");
    if (labels.has(name)) throw new Error(`Duplicate label: ${name}`);
    labels.set(name, index);
  });
  return labels;
}

export function parseScalar(value: JsonValue): JsonValue {
  if (typeof value !== "string") return value;
  const text = value.trim();
  const lower = text.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  if (/^-?\d+$/.test(text)) return Number.parseInt(text, 10);
  return text;
}

function resolveToken(
  token: string,
  results: StepResult[],
  variables: Record<string, unknown>,
): JsonValue {
  const stripped = token.trim();
  if (!stripped) throw new Error("expression is invalid");
  if (VAR_NAME_RE.test(stripped)) {
    if (stripped in variables) return variables[stripped];
    const parsed = parseScalar(stripped);
    if (parsed !== stripped) return parsed;
    throw new Error(`Undefined variable: ${stripped}`);
  }
  return parseScalar(resolveRefString(stripped, results, variables));
}

function coerceBool(value: JsonValue, original: string): boolean {
  const v = parseScalar(value);
  if (typeof v === "boolean") return v;
  if (typeof v === "number" && Number.isInteger(v)) return v !== 0;
  throw new Error(`Unsupported condition: ${original}`);
}

function compareValues(
  op: string,
  left: JsonValue,
  right: JsonValue,
  original: string,
): boolean {
  const typeGroup = (v: JsonValue): string =>
    typeof v === "number" || typeof v === "boolean"
      ? "number"
      : typeof v === "string"
        ? "string"
        : "other";
  if (typeGroup(left) !== typeGroup(right) || typeGroup(left) === "other") {
    throw new Error(`Unsupported condition: ${original}`);
  }
  const l = typeof left === "boolean" ? Number(left) : left;
  const r = typeof right === "boolean" ? Number(right) : right;
  switch (op) {
    case "==":
      return l === r;
    case "!=":
      return l !== r;
    case "<":
      return (l as number) < (r as number);
    case ">":
      return (l as number) > (r as number);
    case "<=":
      return (l as number) <= (r as number);
    case ">=":
      return (l as number) >= (r as number);
    default:
      throw new Error(`Unsupported condition: ${original}`);
  }
}

export function evaluateCondition(
  condition: string,
  results: StepResult[],
  variables: Record<string, unknown>,
): boolean {
  const text = condition.trim();
  const match = COMPARE_RE.exec(text);
  if (!match) {
    return coerceBool(resolveToken(text, results, variables), condition);
  }
  const left = resolveToken(match[1] as string, results, variables);
  const right = resolveToken(match[3] as string, results, variables);
  return compareValues(match[2] as string, left, right, condition);
}

// Restricted arithmetic: recursive descent over + - * / % parentheses
// and unary +/-, mirroring ast evaluation (true division,
// sign modulo). All failures collapse to the same messages.
class ArithParser {
  private pos = 0;
  private readonly src: string;
  private readonly variables: Record<string, unknown>;
  constructor(src: string, variables: Record<string, unknown>) {
    this.src = src;
    this.variables = variables;
  }

  parse(): number {
    const value = this.parseExpr();
    this.skipWs();
    if (this.pos < this.src.length) throw new Error("syntax");
    return value;
  }

  private skipWs(): void {
    while (
      this.pos < this.src.length &&
      /\s/.test(this.src[this.pos] as string)
    ) {
      this.pos++;
    }
  }

  private peek(): string {
    this.skipWs();
    return this.pos < this.src.length ? (this.src[this.pos] as string) : "";
  }

  private parseExpr(): number {
    let value = this.parseTerm();
    for (;;) {
      const ch = this.peek();
      if (ch === "+") {
        this.pos++;
        value += this.parseTerm();
      } else if (ch === "-") {
        this.pos++;
        value -= this.parseTerm();
      } else {
        return value;
      }
    }
  }

  private parseTerm(): number {
    let value = this.parseFactor();
    for (;;) {
      const ch = this.peek();
      if (ch === "*") {
        this.pos++;
        value *= this.parseFactor();
      } else if (ch === "/") {
        this.pos++;
        const right = this.parseFactor();
        if (right === 0) throw new Error("division by zero");
        value /= right;
      } else if (ch === "%") {
        this.pos++;
        const right = this.parseFactor();
        if (right === 0) throw new Error("division by zero");
        value = ((value % right) + right) % right;
      } else {
        return value;
      }
    }
  }

  private parseFactor(): number {
    const ch = this.peek();
    if (ch === "+") {
      this.pos++;
      return this.parseFactor();
    }
    if (ch === "-") {
      this.pos++;
      return -this.parseFactor();
    }
    if (ch === "(") {
      this.pos++;
      const value = this.parseExpr();
      if (this.peek() !== ")") throw new Error("syntax");
      this.pos++;
      return value;
    }
    return this.parseAtom();
  }

  private parseAtom(): number {
    this.skipWs();
    const rest = this.src.slice(this.pos);
    const num = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
    if (num) {
      this.pos += num[0].length;
      return Number(num[0]);
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (name) {
      this.pos += name[0].length;
      if (!(name[0] in this.variables)) {
        throw new Error("unknown variable in arithmetic");
      }
      const v = this.variables[name[0]];
      if (typeof v === "boolean" || typeof v !== "number") {
        throw new Error("arithmetic variables must be numeric");
      }
      return v;
    }
    throw new Error("syntax");
  }
}

export function evaluateArithmeticExpr(
  expr: string,
  variables: Record<string, unknown>,
): number {
  try {
    return new ArithParser(expr, variables).parse();
  } catch (err) {
    if (err instanceof Error && err.message === "division by zero") {
      throw new Error("division by zero in set_var expression", { cause: err });
    }
    throw new Error("set_var requires a valid numeric expression", {
      cause: err,
    });
  }
}

export function evaluateSetVarExpr(
  expr: string,
  results: StepResult[],
  variables: Record<string, unknown>,
): [string, JsonValue] {
  const match = SIMPLE_ASSIGN_RE.exec(expr || "");
  if (!match) {
    throw new Error(
      "set_var requires `arguments.expr` as a simple assignment (name=value)",
    );
  }
  const name = match[1] as string;
  const rhs = (match[2] as string).trim();
  const resolved = resolveRefString(rhs, results, variables);
  if (typeof resolved !== "string") return [name, resolved];
  const trimmed = resolved.trim();
  const parsed = parseScalar(trimmed);
  if (typeof parsed !== "string") return [name, parsed];
  if (STEP_REF_RE.test(rhs) || VAR_REF_RE.test(rhs)) {
    return [name, resolved];
  }
  if (!ARITHMETIC_TRIGGER_RE.test(trimmed)) {
    return [name, resolveToken(trimmed, results, variables)];
  }
  if (!ARITHMETIC_EXPR_CHARS_RE.test(trimmed)) {
    return [name, resolved];
  }
  return [name, evaluateArithmeticExpr(trimmed, variables)];
}

export function loadBatchFile(filePath: string): unknown[] {
  const pathText = (filePath || "").trim();
  if (!pathText) throw new Error("file_path is required");
  const expanded =
    pathText === "~" || pathText.startsWith("~/")
      ? join(homedir(), pathText.slice(1))
      : pathText;
  const path = resolve(expanded);
  let isFile: boolean;
  try {
    isFile = existsSync(path) && statSync(path).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw new Error(`Batch file not found: ${path}`);
  if (!path.toLowerCase().endsWith(".json")) {
    throw new Error("file_path must point to a .json file");
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    throw new Error(
      `Invalid JSON at ${path}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (Array.isArray(data)) return data;
  if (isPlainRecord(data) && Array.isArray(data.actions)) {
    return data.actions;
  }
  throw new Error(
    "Batch JSON must be an array of actions or an object with an 'actions' array",
  );
}

export function resolveArgs(
  value: JsonValue,
  args: Record<string, unknown>,
): JsonValue {
  if (Array.isArray(value)) return value.map((v) => resolveArgs(v, args));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveArgs(v, args);
    return out;
  }
  if (typeof value === "string") {
    const exact = ARG_REF_RE.exec(value);
    if (exact) return lookupArg(exact[1] as string, args);
    return value.replace(ARG_REF_INLINE_RE, (_m, path: string) =>
      stringifyResolved(lookupArg(path, args)),
    );
  }
  return value;
}

function lookupArg(path: string, args: Record<string, unknown>): JsonValue {
  let current: JsonValue = args;
  for (const part of path.split(".")) {
    if (!isPlainRecord(current) || !(part in current)) {
      throw new Error(`Missing arg: $args.${path}`);
    }
    current = current[part];
  }
  return current;
}

function resolveShellStringArgs(
  text: string,
  args: Record<string, unknown>,
): string {
  const exact = ARG_REF_RE.exec(text);
  if (exact)
    return shellQuoteValue(stringifyResolved(lookupArg(exact[1]!, args)));
  return text.replace(ARG_REF_INLINE_RE, (_m, path: string) =>
    shellQuoteValue(stringifyResolved(lookupArg(path, args))),
  );
}

// File-loaded batches expand ${args.*} at load time, before steps
// run; shell command fields get the same quoting as step refs.
function resolveLoadedBatchArgs(
  actions: unknown[],
  args: Record<string, unknown>,
): unknown[] {
  return actions.map((action) => {
    if (
      !isPlainRecord(action) ||
      actionToolName(action) !== "execute_shell_command"
    )
      return resolveArgs(action, args);
    const rawArgs = actionArguments(action);
    if (!isPlainRecord(rawArgs) || typeof rawArgs.command !== "string")
      return resolveArgs(action, args);
    const resolved = resolveArgs(action, args) as Record<string, unknown>;
    const key = "arguments" in action ? "arguments" : "args";
    const resolvedArgs = resolved[key] as Record<string, unknown>;
    return {
      ...resolved,
      [key]: {
        ...resolvedArgs,
        command: resolveShellStringArgs(rawArgs.command, args),
      },
    };
  });
}

function stepError(
  step: number | null,
  error: string,
  toolName?: string,
): StepResult {
  const result: StepResult = { ok: false, error };
  if (step !== null) result.step = step;
  if (toolName) result.tool_name = toolName;
  return result;
}

async function waitAfterStep(
  step: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const raw = step.wait;
  const wait = typeof raw === "number" ? raw : Number(raw ?? 0);
  if (Number.isFinite(wait) && wait > 0) {
    await sleep(wait * 1000, undefined, { signal });
  }
}

async function appendErrorAndShouldStop(
  results: StepResult[],
  error: StepResult,
  step: Record<string, unknown>,
  stop: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  results.push(error);
  if (stop) return true;
  await waitAfterStep(step, signal);
  return false;
}

interface CallOutcome {
  payload: StepResult & { _raw_blocks: TextBlockLike[] };
}

async function callTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  opts: { parseJson?: boolean } = {},
): Promise<CallOutcome> {
  const toolkit = ctx.toolkit;
  if (!toolkit) {
    return {
      payload: {
        ok: false,
        error: "No toolkit available in current context",
        _raw_blocks: [],
      },
    };
  }
  const tool = toolkit.get(toolName);
  if (!tool) {
    return {
      payload: {
        ok: false,
        error: `ValueError: unknown tool: ${toolName}`,
        _raw_blocks: [],
      },
    };
  }
  if (!toolkit.isVisible(toolName)) {
    return {
      payload: {
        ok: false,
        error:
          `tool not loaded: ${toolName}. This tool exists but its schema is not loaded in this session. ` +
          `Call tool_search with mode="exact" and query="${toolName}" first, then call ${toolName} again.`,
        _raw_blocks: [],
      },
    };
  }
  try {
    ctx.signal?.throwIfAborted();
    ctx.turn?.claimChild();
    const output = ctx.executeChild
      ? await ctx.executeChild(tool, args)
      : await tool.execute(args, { ...ctx, toolCallId: crypto.randomUUID() });
    ctx.signal?.throwIfAborted();
    if (Array.isArray(output)) {
      const payload = responsePayload(
        toolResultText(output),
        false,
        opts.parseJson,
      );
      const files: Array<{ url: string; name: string }> = [];
      for (const block of output) {
        if (
          (block.type === "image" ||
            block.type === "audio" ||
            block.type === "video" ||
            block.type === "file") &&
          block.source.type === "url" &&
          block.source.url
        ) {
          files.push({
            url: String(block.source.url),
            name: block.filename ?? "",
          });
        }
      }
      if (files.length > 0) (payload as StepResult).files = files;
      return { payload };
    }
    return { payload: responsePayload(String(output), false, opts.parseJson) };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw err;
    if (err instanceof ToolResultError) {
      return { payload: responsePayload(err.message, true) };
    }
    const name = err instanceof Error ? err.name : "Error";
    const message = err instanceof Error ? err.message : String(err);
    return {
      payload: {
        ok: false,
        error: `${name}: ${message}`,
        _raw_blocks: [],
      },
    };
  }
}

export interface RunStepsOutcome {
  results: StepResult[];
  lastTextBlock: TextBlockLike | null;
}

const PARALLEL_CONTROL_TOOLS = new Set([
  "label",
  "goto",
  "set_var",
  "run_tool_batch",
]);

function validateParallelActions(actions: unknown[]): string | null {
  for (let index = 0; index < actions.length; index += 1) {
    const step = actions[index];
    if (!isPlainRecord(step))
      return `parallel batch step ${index} must be an object`;
    const toolName = actionToolName(step);
    if (!toolName) return `parallel batch step ${index} must include tool_name`;
    if (PARALLEL_CONTROL_TOOLS.has(toolName))
      return `parallel batch does not support control-flow step "${toolName}" at step ${index}`;
    if ("wait" in step) return `parallel batch step ${index} must not use wait`;
    const args = actionArguments(step);
    if (!isPlainRecord(args))
      return `parallel batch step ${index} arguments must be an object`;
    const serialized = JSON.stringify(args);
    if (serialized.includes("${steps.") || serialized.includes("${vars."))
      return `parallel batch step ${index} must not reference steps or vars`;
  }
  return null;
}

async function runParallelSteps(
  actions: unknown[],
  ctx: ToolContext,
  batchParseJson = false,
): Promise<RunStepsOutcome> {
  const invalid = validateParallelActions(actions);
  if (invalid) {
    return { results: [{ ok: false, error: invalid }], lastTextBlock: null };
  }
  const results: StepResult[] = new Array(actions.length);
  const textBlocks: Array<TextBlockLike | null> = new Array(actions.length);
  let nextSlot = 0;
  const workers = Array.from(
    { length: Math.min(MAX_PARALLEL_BATCH_STEPS, actions.length) },
    async () => {
      while (nextSlot < actions.length) {
        const slot = nextSlot;
        nextSlot += 1;
        const step = actions[slot] as Record<string, unknown>;
        const toolName = actionToolName(step);
        const args = resolveStepRefs(actionArguments(step), [], {}) as Record<
          string,
          unknown
        >;
        const parseJson =
          "parse_json" in step ? Boolean(step.parse_json) : batchParseJson;
        const { payload: rawPayload } = await callTool(toolName, args, ctx, {
          parseJson,
        });
        const { _raw_blocks: rawBlocks, ...payload } = rawPayload;
        textBlocks[slot] = rawBlocks.find((b) => b.type === "text") ?? null;
        results[slot] = { ...payload, step: slot, tool_name: toolName };
      }
    },
  );
  await Promise.all(workers);
  return {
    results,
    lastTextBlock: textBlocks[textBlocks.length - 1] ?? null,
  };
}

export async function runSteps(
  actions: unknown[],
  ctx: ToolContext,
  opts: {
    stopOnError?: boolean;
    maxstep?: number;
    parallel?: boolean;
    parseJson?: boolean;
  } = {},
): Promise<RunStepsOutcome> {
  const stopOnError = opts.stopOnError ?? true;
  const maxstep = opts.maxstep ?? DEFAULT_MAX_EXECUTION_STEPS;
  const results: StepResult[] = [];
  const variables: Record<string, unknown> = {};
  let lastTextBlock: TextBlockLike | null = null;

  let labelMap: Map<string, number>;
  try {
    labelMap = buildLabelMap(actions);
  } catch (err) {
    return {
      results: [
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
      ],
      lastTextBlock: null,
    };
  }

  if (opts.parallel) return runParallelSteps(actions, ctx, opts.parseJson);

  let pc = 0;
  let executionCount = 0;
  while (pc < actions.length) {
    ctx.signal?.throwIfAborted();
    executionCount += 1;
    if (executionCount > maxstep) {
      results.push(
        stepError(pc, `Exceeded maximum execution steps (${maxstep})`),
      );
      break;
    }
    const index = pc;
    const step = actions[index];
    if (!isPlainRecord(step)) {
      if (
        await appendErrorAndShouldStop(
          results,
          stepError(index, "step must be an object"),
          {},
          stopOnError,
          ctx.signal,
        )
      )
        break;
      pc += 1;
      continue;
    }
    const stepStop =
      "stop_on_error" in step ? Boolean(step.stop_on_error) : stopOnError;
    lastTextBlock = null;
    const toolName = actionToolName(step);
    if (!toolName) {
      if (
        await appendErrorAndShouldStop(
          results,
          stepError(index, "step must include tool_name"),
          step,
          stepStop,
          ctx.signal,
        )
      )
        break;
      pc += 1;
      continue;
    }
    if (toolName === "run_tool_batch") {
      if (
        await appendErrorAndShouldStop(
          results,
          stepError(index, "Recursive run_tool_batch is not allowed", toolName),
          step,
          stepStop,
          ctx.signal,
        )
      )
        break;
      pc += 1;
      continue;
    }
    const argsRaw = actionArguments(step);
    if (!isPlainRecord(argsRaw)) {
      if (
        await appendErrorAndShouldStop(
          results,
          stepError(index, "arguments must be an object", toolName),
          step,
          stepStop,
          ctx.signal,
        )
      )
        break;
      pc += 1;
      continue;
    }

    let args: Record<string, unknown> = argsRaw;
    if (toolName !== "set_var") {
      try {
        if (
          toolName === "execute_shell_command" &&
          typeof argsRaw.command === "string"
        ) {
          const { command, ...restArgs } = argsRaw;
          const resolvedRest = resolveStepRefs(
            restArgs,
            results,
            variables,
          ) as Record<string, unknown>;
          const resolvedCommand = resolveStepRefs(command, results, variables, {
            shellQuote: true,
          });
          args = { ...resolvedRest, command: String(resolvedCommand) };
        } else {
          args = resolveStepRefs(argsRaw, results, variables) as Record<
            string,
            unknown
          >;
        }
      } catch (err) {
        if (
          await appendErrorAndShouldStop(
            results,
            stepError(
              index,
              err instanceof Error ? err.message : String(err),
              toolName,
            ),
            step,
            stepStop,
            ctx.signal,
          )
        ) {
          break;
        }
        pc += 1;
        continue;
      }
    }

    if (toolName === "label") {
      const name = String(args.name ?? "").trim();
      if (!name) {
        if (
          await appendErrorAndShouldStop(
            results,
            stepError(index, "label step requires arguments.name", toolName),
            step,
            stepStop,
            ctx.signal,
          )
        )
          break;
        pc += 1;
        continue;
      }
      results.push({ step: index, tool_name: toolName, ok: true, label: name });
      await waitAfterStep(step, ctx.signal);
      pc += 1;
      continue;
    }

    if (toolName === "goto") {
      const label = String(args.label ?? "").trim();
      if (!label) {
        if (
          await appendErrorAndShouldStop(
            results,
            stepError(index, "goto step requires arguments.label", toolName),
            step,
            stepStop,
            ctx.signal,
          )
        )
          break;
        pc += 1;
        continue;
      }
      const target = labelMap.get(label);
      if (target === undefined) {
        if (
          await appendErrorAndShouldStop(
            results,
            stepError(index, `Unknown label: ${label}`, toolName),
            step,
            stepStop,
            ctx.signal,
          )
        )
          break;
        pc += 1;
        continue;
      }
      const condition = args.condition;
      let shouldJump: boolean;
      try {
        shouldJump =
          condition === null || condition === undefined || condition === ""
            ? true
            : evaluateCondition(String(condition), results, variables);
      } catch (err) {
        if (
          await appendErrorAndShouldStop(
            results,
            stepError(
              index,
              err instanceof Error ? err.message : String(err),
              toolName,
            ),
            step,
            stepStop,
            ctx.signal,
          )
        ) {
          break;
        }
        pc += 1;
        continue;
      }
      results.push({
        step: index,
        tool_name: toolName,
        ok: true,
        label,
        jumped: shouldJump,
      });
      await waitAfterStep(step, ctx.signal);
      pc = shouldJump ? target : pc + 1;
      continue;
    }

    if (toolName === "set_var") {
      const expr = String(args.expr ?? "").trim();
      if (!expr) {
        if (
          await appendErrorAndShouldStop(
            results,
            stepError(
              index,
              "set_var requires `arguments.expr` as a simple assignment (name=value)",
              toolName,
            ),
            step,
            stepStop,
            ctx.signal,
          )
        )
          break;
        pc += 1;
        continue;
      }
      let varName: string;
      let varValue: JsonValue;
      try {
        [varName, varValue] = evaluateSetVarExpr(expr, results, variables);
      } catch (err) {
        if (
          await appendErrorAndShouldStop(
            results,
            stepError(
              index,
              err instanceof Error ? err.message : String(err),
              toolName,
            ),
            step,
            stepStop,
            ctx.signal,
          )
        ) {
          break;
        }
        pc += 1;
        continue;
      }
      variables[varName] = varValue;
      results.push({
        step: index,
        tool_name: toolName,
        ok: true,
        name: varName,
        value: varValue,
      });
      await waitAfterStep(step, ctx.signal);
      pc += 1;
      continue;
    }

    const stepParseJson =
      "parse_json" in step
        ? Boolean(step.parse_json)
        : (opts.parseJson ?? false);
    const { payload: rawPayload } = await callTool(toolName, args, ctx, {
      parseJson: stepParseJson,
    });
    const { _raw_blocks: rawBlocks, ...payload } = rawPayload;
    lastTextBlock = rawBlocks.find((b) => b.type === "text") ?? null;
    const result: StepResult = { ...payload, step: index, tool_name: toolName };
    results.push(result);
    if (result.ok !== true && stepStop) break;
    await waitAfterStep(step, ctx.signal);
    pc += 1;
  }

  return { results, lastTextBlock };
}

export function buildBatchResponsePayload(
  actionsLength: number,
  results: StepResult[],
  opts: { lastOnly?: boolean; resultMode?: "all" | "last" } = {},
): Record<string, unknown> {
  // succeeded counts distinct static steps that succeeded at least
  // once, so it shares total's unit and never exceeds it. executed
  // and failed count actual executions, which loops can push past
  // total; their sum with succeeded only matches in loop-free runs.
  const succeeded = new Set(
    results
      .filter((r) => r.ok === true)
      .map((r) => r.step)
      .filter((step): step is number => typeof step === "number"),
  ).size;
  const executed = results.length;
  const failedResult = results.find((r) => r.ok !== true);
  const allOk = failedResult === undefined && executed > 0;
  const mode = opts.resultMode ?? (opts.lastOnly ? "last" : "all");
  // "last" only applies to a fully successful batch; a failure always
  // returns every executed step so earlier successes are not lost.
  const lastOnly = mode === "last" && allOk;
  const counts = {
    ok: allOk,
    total: actionsLength,
    succeeded,
    executed,
    failed: results.filter((r) => r.ok !== true).length,
  };
  const payload: Record<string, unknown> = lastOnly
    ? { ...counts, last_step_result: results[results.length - 1] }
    : { ...counts, results };
  if (!lastOnly && mode === "last" && results.length > 0)
    payload.last_step_result = results[results.length - 1];
  if (failedResult && "error" in failedResult)
    payload.error = failedResult.error;
  return payload;
}

function coerceBatchArgs(input: unknown): Record<string, unknown> | null {
  let resolved: unknown = input;
  if (typeof input === "string") {
    try {
      resolved = JSON.parse(input) as unknown;
    } catch {
      throw new Error("args must be an object or JSON string");
    }
  }
  if (resolved !== null && resolved !== undefined && !isPlainRecord(resolved)) {
    throw new Error("args must be an object");
  }
  return (resolved as Record<string, unknown> | null) ?? null;
}

function coerceBatchActions(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input) as unknown;
  } catch {
    throw new Error("actions string is not valid JSON");
  }
}

function validateBatchActions(actions: unknown): unknown[] {
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new Error(
      "actions must be a non-empty list, or provide file_path to load from a JSON file",
    );
  }
  if (actions.length > MAX_BATCH_STEPS) {
    throw new Error(
      `Too many steps (${actions.length}). Maximum allowed is ${MAX_BATCH_STEPS}.`,
    );
  }
  return actions;
}

function validateMaxstep(input: unknown): number {
  let value: number;
  if (typeof input === "number") value = Math.trunc(input);
  else if (typeof input === "string" && /^[+-]?\d+$/.test(input.trim())) {
    value = Number.parseInt(input.trim(), 10);
  } else {
    throw new Error("maxstep must be a positive integer");
  }
  if (value <= 0) throw new Error("maxstep must be a positive integer");
  return value;
}

export async function runToolBatchTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const fail = (message: string): never => {
    throw new ToolResultError(jsonStringify({ ok: false, error: message }));
  };

  const actionsInput = input.actions;
  const filePath = typeof input.file_path === "string" ? input.file_path : "";
  const stopOnError = Boolean(input.stop_on_error ?? true);
  const parallel = Boolean(input.parallel ?? false);
  const parseJson = Boolean(input.parse_json ?? false);
  let resultMode: "all" | "last";
  if (input.result_mode === undefined) {
    resultMode = Boolean(input.last_only ?? false) ? "last" : "all";
  } else if (input.result_mode === "all" || input.result_mode === "last") {
    resultMode = input.result_mode;
  } else {
    return fail('result_mode must be "all" or "last"');
  }
  const maxstepInput = input.maxstep ?? DEFAULT_MAX_EXECUTION_STEPS;

  let actions: unknown[];
  let maxstep: number;
  try {
    if (filePath && actionsInput) {
      throw new Error("Provide either 'actions' or 'file_path', not both");
    }
    const resolvedArgs = coerceBatchArgs(input.args);
    let resolvedActions = coerceBatchActions(actionsInput);
    if (filePath) {
      const loaded = loadBatchFile(filePath);
      resolvedActions = resolveLoadedBatchArgs(loaded, resolvedArgs ?? {});
    }
    actions = validateBatchActions(resolvedActions);
    maxstep = validateMaxstep(maxstepInput);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  const { results, lastTextBlock } = await runSteps(actions, ctx, {
    stopOnError,
    maxstep,
    parallel,
    parseJson,
  });
  const payload = buildBatchResponsePayload(actions.length, results, {
    resultMode,
  });
  const text = jsonStringify(payload);
  if (payload.ok === true) return text;
  // The string contract carries only the JSON text, so nothing extra
  // is appended for the last text block.
  void lastTextBlock;
  throw new ToolResultError(text);
}

export const runToolBatchToolDef: Tool = {
  name: "run_tool_batch",
  description:
    "Execute a batch of tool calls from a JSON file or inline actions, sequentially by default. Supports control-flow tools label, goto and set_var, ${args.<name>}, ${steps.<index>.<path>} and ${vars.<name>} references. Set parallel=true to run independent tool calls concurrently (max 4 at a time): parallel batches cannot use label, goto, set_var, wait, or steps/vars references, and every step runs even if one fails. result_mode='last' returns only the last step result on full success; any failure returns all executed steps plus last_step_result. total is the static action count and succeeded counts distinct steps that succeeded at least once, so succeeded never exceeds total; executed and failed count actual executions and can exceed total when loops repeat steps. Step results carry the tool's raw output in text; set parse_json=true (per step or per batch) to also expose parsed JSON output as value for steps.<index>.value references. Values interpolated into an execute_shell_command command are shell-quoted and treated as data, never as command syntax.",
  parameters: {
    type: "object",
    properties: {
      actions: { type: ["array", "string", "null"] },
      file_path: { type: "string" },
      args: { type: ["object", "string", "null"] },
      stop_on_error: { type: "boolean" },
      parallel: { type: "boolean" },
      parse_json: { type: "boolean" },
      result_mode: { type: "string", enum: ["all", "last"] },
      last_only: { type: "boolean" },
      maxstep: { type: "integer" },
    },
  },
  execute: runToolBatchTool,
};

defineToolDescriptor(runToolBatchTool, {
  name: "run_tool_batch",
  module: "server/src/agents/tools/run-tool-batch.ts",
  tool_type: "internal",
  policy_name: "RunToolBatch",
  async_execution: true,
});
