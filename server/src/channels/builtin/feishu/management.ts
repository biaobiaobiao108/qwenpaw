// Port of feishu/management.py: Lark Device Flow QR onboarding
// (qrcode.fetch / qrcode.poll). The ManagementRequest envelope is
// the channel-protocol management packet; identity fields echo back
// like management_result does.
type JsonObj = Record<string, unknown>;

const ORIGINS: Record<string, string> = {
  feishu: "https://accounts.feishu.cn",
  lark: "https://accounts.larksuite.com",
};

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

export interface FeishuManagementRequest {
  plugin_id?: string;
  channel_key?: string;
  operation?: string;
  parameters?: JsonObj;
  timeout_ms?: number;
  [key: string]: unknown;
}

export interface FeishuManagementResult {
  outcome: "ok" | "failed" | "unsupported";
  reason_code: string | null;
  result: unknown;
  [key: string]: unknown;
}

export class FeishuManagementError extends Error {
  readonly reasonCode = "PLATFORM_RESULT_UNKNOWN";
  constructor() {
    super("uncertain authorization operation");
    this.name = "FeishuManagementError";
  }
}

function result(
  request: FeishuManagementRequest,
  outcome: FeishuManagementResult["outcome"],
  reasonCode: string | null,
  value: unknown,
): FeishuManagementResult {
  const out: FeishuManagementResult = {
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

function continuationToken(deviceCode: unknown, domain: string): string {
  if (typeof deviceCode !== "string" || !deviceCode) {
    throw new Error("device code missing");
  }
  const payload = JSON.stringify({ device_code: deviceCode, domain });
  return Buffer.from(payload, "utf8").toString("base64url");
}

function decodeContinuation(value: unknown): [string, string] {
  if (typeof value !== "string") throw new Error("invalid continuation");
  const data = JSON.parse(
    Buffer.from(value, "base64url").toString("utf8"),
  ) as unknown;
  if (
    typeof data !== "object" ||
    data === null ||
    Array.isArray(data) ||
    Object.keys(data).sort().join(",") !== "device_code,domain"
  ) {
    throw new Error("invalid continuation");
  }
  const record = data as JsonObj;
  const domain = record.domain;
  const deviceCode = record.device_code;
  if (
    typeof domain !== "string" ||
    !(domain in ORIGINS) ||
    typeof deviceCode !== "string" ||
    !deviceCode
  ) {
    throw new Error("invalid continuation");
  }
  return [deviceCode, domain];
}

export async function manageFeishu(
  request: FeishuManagementRequest,
  deps: { fetchFn?: typeof fetch } = {},
): Promise<FeishuManagementResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  if (request.plugin_id !== "feishu" || request.channel_key !== "feishu") {
    return result(request, "failed", "IDENTITY_MISMATCH", null);
  }
  if (
    request.operation !== "qrcode.fetch" &&
    request.operation !== "qrcode.poll"
  ) {
    return result(request, "unsupported", "MANAGEMENT_UNSUPPORTED", null);
  }
  const fetchOp = request.operation === "qrcode.fetch";
  const parameters: JsonObj =
    typeof request.parameters === "object" && request.parameters !== null
      ? request.parameters
      : {};
  const options: JsonObj =
    typeof parameters.options === "object" && parameters.options !== null
      ? (parameters.options as JsonObj)
      : {};
  const config: JsonObj =
    typeof parameters.config === "object" && parameters.config !== null
      ? (parameters.config as JsonObj)
      : {};
  let domain = typeof options.domain === "string" ? options.domain : "";
  if (!(domain in ORIGINS)) {
    domain = typeof config.domain === "string" ? config.domain : "feishu";
  }
  domain = domain in ORIGINS ? domain : "feishu";
  let deviceCode: string | null = null;
  if (!fetchOp) {
    try {
      [deviceCode, domain] = decodeContinuation(parameters.continuation);
    } catch {
      return result(request, "failed", "MANAGEMENT_INVALID_REQUEST", null);
    }
  }
  const timeoutMs =
    typeof request.timeout_ms === "number" ? request.timeout_ms : 10000;
  const endpoint = `${ORIGINS[domain]}/oauth/v1/app/registration`;
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  const signal = AbortSignal.timeout(
    Math.min(fetchOp ? 15000 : 10000, timeoutMs),
  );
  const post = async (fields: Record<string, string>): Promise<Response> =>
    fetchFn(endpoint, {
      method: "POST",
      headers,
      body: new URLSearchParams(fields).toString(),
      signal,
    });

  try {
    if (fetchOp) {
      let res = await post({ action: "init" });
      if (res.status >= 500) throw new FeishuManagementError();
      if (!res.ok) return result(request, "failed", "PLATFORM_REJECTED", null);
      const initBody = (await res.json().catch(() => null)) as JsonObj | null;
      const methods = Array.isArray(initBody?.supported_auth_methods)
        ? (initBody.supported_auth_methods as unknown[])
        : [];
      if (!methods.includes("client_secret")) {
        return result(request, "failed", "PLATFORM_REJECTED", null);
      }
      res = await post({
        action: "begin",
        archetype: "PersonalAgent",
        auth_method: "client_secret",
        request_user_info: "open_id",
      });
      if (res.status >= 500) throw new FeishuManagementError();
      if (!res.ok) return result(request, "failed", "PLATFORM_REJECTED", null);
      const value = (await res.json().catch(() => null)) as JsonObj | null;
      const uri = value?.verification_uri_complete;
      if (typeof uri !== "string" || !uri) {
        throw new FeishuManagementError();
      }
      const beginResult: JsonObj = {
        scan_url: uri + (uri.includes("?") ? "&" : "?") + "source=QwenPaw",
        continuation: continuationToken(value?.device_code, domain),
      };
      if (value?.expires_in !== undefined) {
        beginResult.expires_in_seconds = value.expires_in;
      }
      return result(request, "ok", null, beginResult);
    }
    const res = await post({
      action: "poll",
      device_code: deviceCode as string,
    });
    if (res.status >= 500) throw new FeishuManagementError();
    const value = (await res.json().catch(() => null)) as JsonObj | null;
    if (value?.client_id && value?.client_secret) {
      const info =
        typeof value.user_info === "object" && value.user_info !== null
          ? (value.user_info as JsonObj)
          : {};
      return result(request, "ok", null, {
        status: "success",
        credentials: {
          app_id: value.client_id,
          app_secret: value.client_secret,
        },
        metadata: {
          open_id: typeof info.open_id === "string" ? info.open_id : "",
          tenant_brand:
            typeof info.tenant_brand === "string"
              ? info.tenant_brand
              : "feishu",
        },
      });
    }
    const error = typeof value?.error === "string" ? value.error : "";
    let status = "waiting";
    let reason: string | null = null;
    if (error === "expired_token" || error === "invalid_grant") {
      status = "expired";
      reason = "QR code expired";
    } else if (error === "access_denied") {
      status = "fail";
      reason = "User denied authorization";
    } else if (
      error &&
      error !== "authorization_pending" &&
      error !== "slow_down"
    ) {
      status = "fail";
      reason = error;
    }
    return result(request, "ok", null, {
      status,
      credentials: reason !== null ? { fail_reason: reason } : {},
    });
  } catch (exc) {
    if (exc instanceof FeishuManagementError) throw exc;
    const name = exc instanceof Error ? exc.name : "";
    if (name === "TimeoutError" || name === "AbortError") throw exc;
    throw new FeishuManagementError();
  }
}
