// Port of qq/management.py: one-shot Portal binding operations
// (qrcode.fetch / qrcode.poll) with AES-GCM secret decryption.
import { createDecipheriv, randomBytes } from "node:crypto";

type JsonObj = Record<string, unknown>;

const IDENTITY_FIELDS = [
  "request_id",
  "plugin_id",
  "workspace_id",
  "channel_key",
  "instance_id",
  "generation",
  "source_revision",
  "operation",
] as const;

export interface QqManagementRequest {
  plugin_id?: string;
  channel_key?: string;
  operation?: string;
  parameters?: JsonObj;
  timeout_ms?: number;
  [key: string]: unknown;
}

export interface QqManagementResult {
  outcome: "ok" | "failed" | "unsupported";
  reason_code: string | null;
  result: unknown;
  [key: string]: unknown;
}

export class QqManagementError extends Error {
  readonly reasonCode = "PLATFORM_RESULT_UNKNOWN";
  constructor() {
    super("uncertain Portal operation");
    this.name = "QqManagementError";
  }
}

function result(
  request: QqManagementRequest,
  outcome: QqManagementResult["outcome"],
  reasonCode: string | null,
  value: unknown,
): QqManagementResult {
  const out: QqManagementResult = {
    outcome,
    reason_code: reasonCode,
    result: value,
  };
  for (const field of IDENTITY_FIELDS) {
    const v = request[field];
    if (v !== undefined) out[field] = v;
  }
  return out;
}

function decryptSecret(encryptedB64: string, keyB64: string): string {
  const key = Buffer.from(keyB64, "base64");
  const raw = Buffer.from(encryptedB64, "base64");
  if (key.length !== 32 || raw.length < 28) {
    throw new Error("Invalid encrypted secret");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const plain = Buffer.concat([
    decipher.update(raw.subarray(12, raw.length - 16)),
    decipher.final(),
  ]);
  return plain.toString("utf8");
}

function encodePollToken(taskId: string, aesKey: string): string {
  const value = JSON.stringify({ task_id: taskId, key: aesKey });
  return Buffer.from(value, "utf8").toString("base64url");
}

function decodePollToken(token: unknown): [string, string] {
  try {
    if (typeof token !== "string") throw new Error("bad token");
    const data = JSON.parse(
      Buffer.from(token, "base64url").toString("utf8"),
    ) as unknown;
    if (
      typeof data !== "object" ||
      data === null ||
      Array.isArray(data) ||
      Object.keys(data).sort().join(",") !== "key,task_id"
    ) {
      throw new Error("bad token");
    }
    const record = data as JsonObj;
    const taskId = record.task_id;
    const key = record.key;
    if (
      typeof taskId !== "string" ||
      !taskId ||
      typeof key !== "string" ||
      !key ||
      Buffer.byteLength(taskId, "utf8") > 8192 ||
      Buffer.from(key, "base64").length !== 32
    ) {
      throw new Error("bad token");
    }
    // Strict base64 validation for the key (Python validate=True).
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(key) || key.length % 4 !== 0) {
      throw new Error("bad token");
    }
    return [taskId, key];
  } catch {
    throw new Error("Invalid poll token");
  }
}

export async function manageQq(
  request: QqManagementRequest,
  deps: { fetchFn?: typeof fetch; host?: string } = {},
): Promise<QqManagementResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  if (request.channel_key !== "qq" || request.plugin_id !== "qq") {
    return result(request, "failed", "IDENTITY_MISMATCH", null);
  }
  if (
    request.operation !== "qrcode.fetch" &&
    request.operation !== "qrcode.poll"
  ) {
    return result(request, "unsupported", "VERIFICATION_UNSUPPORTED", null);
  }
  const host = deps.host ?? process.env.QQ_PORTAL_HOST ?? "q.qq.com";
  if (!host || /[/?#@\\]/.test(host)) {
    return result(request, "failed", "MANAGEMENT_INVALID_REQUEST", null);
  }
  const parameters: JsonObj =
    typeof request.parameters === "object" && request.parameters !== null
      ? request.parameters
      : {};
  let continuation: [string, string] | null = null;
  if (request.operation === "qrcode.poll") {
    try {
      continuation = decodePollToken(parameters.continuation);
    } catch {
      return result(request, "failed", "MANAGEMENT_INVALID_REQUEST", null);
    }
  }
  const timeoutMs =
    typeof request.timeout_ms === "number" ? request.timeout_ms : 10000;
  const signal = AbortSignal.timeout(Math.min(15000, timeoutMs));
  const post = async (path: string, body: JsonObj): Promise<Response> =>
    fetchFn(`https://${host}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

  try {
    if (request.operation === "qrcode.fetch") {
      const key = randomBytes(32).toString("base64");
      const res = await post("/lite/create_bind_task", { key });
      if (res.status >= 500) throw new QqManagementError();
      if (!res.ok) return result(request, "failed", "PLATFORM_REJECTED", null);
      const value = (await res.json().catch(() => null)) as JsonObj | null;
      if (value?.retcode !== 0) {
        return result(request, "failed", "PLATFORM_REJECTED", null);
      }
      const data =
        typeof value.data === "object" && value.data !== null
          ? (value.data as JsonObj)
          : {};
      const taskId = data.task_id;
      if (typeof taskId !== "string" || !taskId) {
        throw new QqManagementError();
      }
      const query = new URLSearchParams({
        task_id: taskId,
        _wv: "2",
        source: "QwenPaw",
      }).toString();
      return result(request, "ok", null, {
        scan_url: `https://${host}/qqbot/openclaw/connect.html?${query}`,
        continuation: encodePollToken(taskId, key),
      });
    }
    const [taskId, key] = continuation as [string, string];
    const res = await post("/lite/poll_bind_result", { task_id: taskId });
    if (res.status >= 500) throw new QqManagementError();
    if (!res.ok) return result(request, "failed", "PLATFORM_REJECTED", null);
    const value = (await res.json().catch(() => null)) as JsonObj | null;
    if (value?.retcode !== 0) {
      return result(request, "ok", null, {
        status: "fail",
        credentials: {
          fail_reason: String(value?.msg ?? "unknown"),
        },
      });
    }
    const data =
      typeof value.data === "object" && value.data !== null
        ? (value.data as JsonObj)
        : {};
    let status = "waiting";
    let credentials: JsonObj = {};
    const dataStatus = typeof data.status === "number" ? data.status : -1;
    if (dataStatus === 3) {
      status = "expired";
    } else if (dataStatus === 2) {
      status = "fail";
      if (!data.bot_appid || !data.bot_encrypt_secret) {
        credentials = { fail_reason: "Missing app_id or secret" };
      } else {
        try {
          const secret = decryptSecret(String(data.bot_encrypt_secret), key);
          status = "success";
          credentials = {
            app_id: String(data.bot_appid),
            client_secret: secret,
          };
        } catch {
          credentials = { fail_reason: "Secret decryption failed" };
        }
      }
    }
    const pollResult: JsonObj = { status, credentials };
    if (status === "success") {
      pollResult.metadata = {
        user_openid: String(data.user_openid ?? ""),
      };
    }
    return result(request, "ok", null, pollResult);
  } catch (exc) {
    if (exc instanceof QqManagementError) throw exc;
    const name = exc instanceof Error ? exc.name : "";
    if (name === "TimeoutError" || name === "AbortError") throw exc;
    throw new QqManagementError();
  }
}
