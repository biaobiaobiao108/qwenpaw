// Port of wechat/management.py: one bounded explicit management
// operation (qrcode.fetch / qrcode.poll / connection.verify);
// never reads or writes runtime authentication files.
import {
  DEFAULT_BASE_URL,
  ILinkClient,
  type ILinkClientOpts,
} from "./client.ts";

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

export interface WechatManagementRequest {
  plugin_id?: string;
  channel_key?: string;
  operation?: string;
  parameters?: JsonObj;
  timeout_ms?: number;
  [key: string]: unknown;
}

export interface WechatManagementResult {
  outcome: "ok" | "failed" | "unsupported";
  reason_code: string | null;
  result: unknown;
  [key: string]: unknown;
}

function result(
  request: WechatManagementRequest,
  value: unknown,
  reason: string | null,
): WechatManagementResult {
  const out: WechatManagementResult = {
    outcome: reason ? "failed" : "ok",
    reason_code: reason,
    result: value,
  };
  for (const field of IDENTITY_FIELDS) {
    const v = request[field];
    if (v !== undefined) out[field] = v;
  }
  return out;
}

function isRecord(value: unknown): value is JsonObj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function manageWechat(
  request: WechatManagementRequest,
  deps: ILinkClientOpts = {},
): Promise<WechatManagementResult> {
  const parameters = isRecord(request.parameters) ? request.parameters : {};
  const config = isRecord(parameters["config"]) ? parameters["config"] : {};
  const options = isRecord(parameters["options"]) ? parameters["options"] : {};
  const baseUrl =
    (typeof options["base_url"] === "string" && options["base_url"]) ||
    (typeof config["base_url"] === "string" && config["base_url"]) ||
    DEFAULT_BASE_URL;
  const operation = String(request.operation ?? "");

  if (operation === "connection.verify") {
    const level = parameters["level"];
    if (level === "credentials") {
      return result(
        request,
        {
          level,
          verdict: "unsupported",
          reason_code: "VERIFICATION_UNSUPPORTED",
          notes: [],
        },
        null,
      );
    }
    const url = `${String(config["base_url"] ?? "https://api.weixin.qq.com").replace(/\/+$/, "")}/`;
    const timeoutMs =
      typeof request.timeout_ms === "number" ? request.timeout_ms : 10000;
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch {
      return result(
        request,
        {
          level,
          verdict: "failed",
          reason_code: "PLATFORM_REQUEST_FAILED",
          notes: [],
        },
        null,
      );
    }
    return result(
      request,
      {
        level,
        verdict: "passed",
        reason_code: null,
        notes: ["HTTP reachability only; credentials were not verified."],
      },
      null,
    );
  }

  const client = new ILinkClient("", baseUrl, deps);
  client.start();
  try {
    if (operation === "qrcode.fetch") {
      const data = await client.getBotQrcode();
      const continuation = data["qrcode"];
      const imageContent = data["qrcode_img_content"];
      if (
        typeof continuation !== "string" ||
        !continuation ||
        typeof imageContent !== "string"
      ) {
        return result(request, null, "MANAGEMENT_INVALID_RESULT");
      }
      const scanUrl = imageContent.startsWith("http")
        ? imageContent
        : `https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=${continuation}&bot_type=3`;
      return result(request, { scan_url: scanUrl, continuation }, null);
    }
    if (operation === "qrcode.poll") {
      const continuation = parameters["continuation"];
      if (typeof continuation !== "string" || !continuation) {
        return result(request, null, "MANAGEMENT_INVALID_REQUEST");
      }
      const data = await client.getQrcodeStatus(continuation);
      const credential = (value: unknown): string =>
        value === null || value === undefined ? "" : String(value);
      return result(
        request,
        {
          status:
            typeof data["status"] === "string" ? data["status"] : "waiting",
          credentials: {
            bot_token: credential(data["bot_token"]),
            base_url: credential(data["baseurl"]),
          },
        },
        null,
      );
    }
    return result(request, null, "MANAGEMENT_UNSUPPORTED");
  } finally {
    client.stop();
  }
}
