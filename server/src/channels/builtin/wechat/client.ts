// ILink Bot HTTP client over fetch. sendmessage retries connection failures
// (3 attempts, 0.2s/0.5s backoff); the outbound-deadline budget
// checks are dropped because the TS driver has no inherited send deadline.
import { createHash, randomBytes } from "node:crypto";
import { ChannelError } from "../../protocol.ts";
import { withProxyFetch } from "../../proxy.ts";
import { aesEcbDecrypt, aesEcbEncrypt, makeHeaders } from "./utils.ts";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const CHANNEL_VERSION = "2.0.1";
const GETUPDATES_TIMEOUT_MS = 45_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const QRCODE_STATUS_TIMEOUT_MS = 60_000;
const CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";

export function responseCodes(response: unknown): {
  ret: number | null;
  errcode: number | null;
} {
  if (typeof response !== "object" || response === null) {
    return { ret: null, errcode: null };
  }
  const record = response as Record<string, unknown>;
  return {
    ret: typeof record.ret === "number" ? record.ret : null,
    errcode: typeof record.errcode === "number" ? record.errcode : null,
  };
}

export interface ILinkClientOpts {
  fetchFn?: typeof fetch;
  proxyUrl?: string;
  sleep?: (ms: number) => Promise<void>;
}

type JsonObj = Record<string, unknown>;

export class ILinkClient {
  botToken: string;
  baseUrl: string;
  private started = false;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    botToken = "",
    baseUrl = DEFAULT_BASE_URL,
    opts: ILinkClientOpts = {},
  ) {
    this.botToken = botToken;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchFn = withProxyFetch(opts.fetchFn ?? fetch, opts.proxyUrl);
    this.sleep = opts.sleep ?? ((ms) => Bun.sleep(ms));
  }

  start(): void {
    this.started = true;
  }

  stop(): void {
    this.started = false;
  }

  private url(path: string): string {
    return `${this.baseUrl}/${path.replace(/^\/+/, "")}`;
  }

  private requireStarted(): void {
    if (!this.started) {
      throw new ChannelError("wechat", "ILinkClient not started");
    }
  }

  private async get(
    path: string,
    params: Record<string, string> = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<JsonObj> {
    this.requireStarted();
    const query = new URLSearchParams(params).toString();
    const response = await this.fetchFn(
      `${this.url(path)}${query ? `?${query}` : ""}`,
      {
        headers: makeHeaders(this.botToken),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!response.ok) {
      throw new Error(`WeChat ${path} failed: HTTP ${response.status}`);
    }
    return (await response.json()) as JsonObj;
  }

  private async post(
    path: string,
    body: JsonObj,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    opts: { retryConnections?: boolean; signal?: AbortSignal } = {},
  ): Promise<JsonObj> {
    this.requireStarted();
    const headers = makeHeaders(this.botToken);
    const attempts = opts.retryConnections ? 3 : 1;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const signal = opts.signal
          ? AbortSignal.any([AbortSignal.timeout(timeoutMs), opts.signal])
          : AbortSignal.timeout(timeoutMs);
        const response = await this.fetchFn(this.url(path), {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
        });
        if (!response.ok) {
          console.warn(`WeChat ${path} failed: HTTP ${response.status}`);
          throw new Error(`WeChat ${path} failed: HTTP ${response.status}`);
        }
        return (await response.json()) as JsonObj;
      } catch (exc) {
        lastError = exc;
        const isConnectError =
          exc instanceof TypeError ||
          (exc instanceof Error && /fetch failed|connect/i.test(exc.message));
        if (!isConnectError || attempt === attempts - 1) throw exc;
        console.warn(
          `iLink connection failed: attempt=${attempt + 1} error_type=${exc instanceof Error ? exc.name : typeof exc}`,
        );
        await this.sleep(attempt === 0 ? 200 : 500);
      }
    }
    throw lastError;
  }

  async getBotQrcode(): Promise<JsonObj> {
    return this.get("ilink/bot/get_bot_qrcode", { bot_type: "3" });
  }

  async getQrcodeStatus(qrcode: string): Promise<JsonObj> {
    return this.get(
      "ilink/bot/get_qrcode_status",
      { qrcode },
      QRCODE_STATUS_TIMEOUT_MS,
    );
  }

  async waitForLogin(
    qrcode: string,
    pollIntervalMs = 1500,
    maxWaitMs = 300_000,
  ): Promise<{ token: string; baseUrl: string }> {
    let elapsed = 0;
    while (elapsed < maxWaitMs) {
      let data: JsonObj;
      try {
        data = await this.getQrcodeStatus(qrcode);
      } catch (exc) {
        if (exc instanceof Error && /timed out|abort/i.test(exc.message)) {
          elapsed += pollIntervalMs;
          continue;
        }
        throw exc;
      }
      const status = String(data.status ?? "");
      if (status === "confirmed") {
        return {
          token: String(data.bot_token ?? ""),
          baseUrl: String(data.baseurl ?? this.baseUrl),
        };
      }
      if (status === "expired") {
        throw new ChannelError(
          "wechat",
          "WeChat QR code expired, please retry login",
        );
      }
      await this.sleep(pollIntervalMs);
      elapsed += pollIntervalMs;
    }
    throw new Error(`WeChat QR code not scanned within ${maxWaitMs / 1000}s`);
  }

  async getUpdates(cursor = ""): Promise<JsonObj> {
    return this.post(
      "ilink/bot/getupdates",
      {
        get_updates_buf: cursor,
        base_info: { channel_version: CHANNEL_VERSION },
      },
      GETUPDATES_TIMEOUT_MS,
    );
  }

  async sendMessage(msg: JsonObj): Promise<JsonObj> {
    return this.post(
      "ilink/bot/sendmessage",
      { msg, base_info: { channel_version: CHANNEL_VERSION } },
      DEFAULT_TIMEOUT_MS,
      { retryConnections: true },
    );
  }

  async sendText(
    toUserId: string,
    text: string,
    contextToken: string,
  ): Promise<JsonObj> {
    return this.sendMessage({
      from_user_id: "",
      to_user_id: toUserId,
      client_id: crypto.randomUUID(),
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [{ type: 1, text_item: { text } }],
    });
  }

  async getConfig(
    ilinkUserId = "",
    contextToken = "",
    signal?: AbortSignal,
  ): Promise<JsonObj> {
    const body: JsonObj = {};
    if (ilinkUserId) body.ilink_user_id = ilinkUserId;
    if (contextToken) body.context_token = contextToken;
    body.base_info = { channel_version: CHANNEL_VERSION };
    return this.post("ilink/bot/getconfig", body, DEFAULT_TIMEOUT_MS, {
      ...(signal ? { signal } : {}),
    });
  }

  async sendTyping(
    toUserId: string,
    typingTicket: string,
    status = 1,
    signal?: AbortSignal,
  ): Promise<JsonObj> {
    const resp = await this.post(
      "ilink/bot/sendtyping",
      {
        ilink_user_id: toUserId,
        typing_ticket: typingTicket,
        status,
        base_info: { channel_version: CHANNEL_VERSION },
      },
      DEFAULT_TIMEOUT_MS,
      { ...(signal ? { signal } : {}) },
    );
    const { ret, errcode } = responseCodes(resp);
    if ((ret !== null && ret !== 0) || (errcode !== null && errcode !== 0)) {
      console.warn(
        `WeChat sendtyping failed: status=${status} ret=${ret} errcode=${errcode}`,
      );
    }
    return resp;
  }

  async downloadMedia(
    url: string,
    aesKeyB64 = "",
    encryptQueryParam = "",
  ): Promise<Buffer> {
    this.requireStarted();
    let downloadUrl: string;
    if (encryptQueryParam) {
      downloadUrl = `${CDN_BASE}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`;
    } else if (url.startsWith("http")) {
      downloadUrl = url;
    } else {
      throw new Error(
        `Cannot download media: no valid HTTP URL. url='${url.slice(0, 40)}', encrypt_query_param empty.`,
      );
    }
    const response = await this.fetchFn(downloadUrl, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`WeChat media download failed: HTTP ${response.status}`);
    }
    let data = Buffer.from(await response.arrayBuffer()) as Buffer;
    if (aesKeyB64) data = aesEcbDecrypt(data, aesKeyB64);
    return data;
  }

  async getUploadUrl(args: {
    filekey: string;
    mediaType: number;
    toUserId: string;
    rawsize: number;
    rawfilemd5: string;
    filesize: number;
    aeskey: string;
    noNeedThumb?: boolean;
  }): Promise<JsonObj> {
    return this.post("ilink/bot/getuploadurl", {
      filekey: args.filekey,
      media_type: args.mediaType,
      to_user_id: args.toUserId,
      rawsize: args.rawsize,
      rawfilemd5: args.rawfilemd5,
      filesize: args.filesize,
      aeskey: args.aeskey,
      no_need_thumb: args.noNeedThumb ?? true,
      base_info: { channel_version: CHANNEL_VERSION },
    });
  }

  async uploadMediaBytes(
    data: Buffer,
    mediaType: number,
    toUserId: string,
  ): Promise<{
    encryptQueryParam: string;
    aesKeyB64: string;
    filesize: number;
  }> {
    this.requireStarted();
    const rawsize = data.length;
    const rawfilemd5 = createHash("md5").update(data).digest("hex");
    const aesKeyRaw = randomBytes(16);
    const aesKeyHex = aesKeyRaw.toString("hex");
    const aesKeyForMsg = Buffer.from(aesKeyHex, "utf8").toString("base64");
    const aesKeyB64ForEncrypt = aesKeyRaw.toString("base64");
    const filekey = randomBytes(16).toString("hex");
    const encryptedData = aesEcbEncrypt(data, aesKeyB64ForEncrypt);
    const filesize = encryptedData.length;

    const uploadResp = await this.getUploadUrl({
      filekey,
      mediaType,
      toUserId,
      rawsize,
      rawfilemd5,
      filesize,
      aeskey: aesKeyHex,
    });
    const { ret, errcode } = responseCodes(uploadResp);
    void ret;
    void errcode;
    let uploadUrl = String(uploadResp.upload_full_url ?? "");
    if (!uploadUrl) {
      const uploadParam = String(uploadResp.upload_param ?? "");
      if (uploadParam) {
        uploadUrl = `${CDN_BASE}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${filekey}`;
      } else {
        throw new Error(
          "No upload_full_url or upload_param in getuploadurl response missing upload location",
        );
      }
    }
    const response = await this.fetchFn(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(encryptedData),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      console.warn(`WeChat CDN upload failed: HTTP ${response.status}`);
      throw new Error(`WeChat CDN upload failed: HTTP ${response.status}`);
    }
    const encryptQueryParam = response.headers.get("x-encrypted-param") ?? "";
    if (!encryptQueryParam) {
      throw new Error(
        "upload_media failed: CDN did not return encrypt_query_param in response headers. Files cannot be sent without this parameter.",
      );
    }
    return {
      encryptQueryParam,
      aesKeyB64: aesKeyForMsg,
      filesize,
    };
  }

  private mediaItem(upload: {
    encryptQueryParam: string;
    aesKeyB64: string;
  }): Record<string, unknown> {
    return {
      media: {
        encrypt_query_param: upload.encryptQueryParam,
        aes_key: upload.aesKeyB64,
        encrypt_type: 1,
      },
    };
  }

  async sendFile(
    toUserId: string,
    data: Buffer,
    filename: string,
    contextToken: string,
  ): Promise<JsonObj> {
    const upload = await this.uploadMediaBytes(data, 3, toUserId);
    return this.sendMessage({
      to_user_id: toUserId,
      client_id: crypto.randomUUID(),
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [
        {
          type: 4,
          file_item: {
            ...this.mediaItem(upload),
            file_name: filename,
            len: String(upload.filesize),
          },
        },
      ],
    });
  }

  async sendImage(
    toUserId: string,
    data: Buffer,
    contextToken: string,
  ): Promise<JsonObj> {
    const upload = await this.uploadMediaBytes(data, 1, toUserId);
    return this.sendMessage({
      to_user_id: toUserId,
      client_id: crypto.randomUUID(),
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [
        {
          type: 2,
          image_item: {
            ...this.mediaItem(upload),
            mid_size: upload.filesize,
          },
        },
      ],
    });
  }

  async sendVideo(
    toUserId: string,
    data: Buffer,
    contextToken: string,
  ): Promise<JsonObj> {
    const upload = await this.uploadMediaBytes(data, 2, toUserId);
    return this.sendMessage({
      to_user_id: toUserId,
      client_id: crypto.randomUUID(),
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [
        {
          type: 5,
          video_item: { ...this.mediaItem(upload) },
        },
      ],
    });
  }
}
