// Port of wechat/utils.py: iLink headers and AES-128-ECB media crypto.
// Node crypto provides the ECB cipher; PKCS7 padding is manual.
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomInt,
} from "node:crypto";

export function makeHeaders(botToken = ""): Record<string, string> {
  const uinB64 = Buffer.from(String(randomInt(0xffffffff)), "utf8").toString(
    "base64",
  );
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": uinB64,
  };
  if (botToken) headers.Authorization = `Bearer ${botToken}`;
  return headers;
}

function parseAesKey(keyInput: string): Buffer {
  const raw = keyInput.trim();
  if (
    /^[0-9a-fA-F]{32}$/.test(raw) ||
    /^[0-9a-fA-F]{48}$/.test(raw) ||
    /^[0-9a-fA-F]{64}$/.test(raw)
  ) {
    return Buffer.from(raw, "hex");
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(raw + "==", "base64");
  } catch {
    decoded = Buffer.from(raw, "utf8");
  }
  if (decoded.length === 16) return decoded;
  if (
    decoded.length === 32 &&
    /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))
  ) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  return decoded;
}

function algorithmForKey(key: Buffer): string {
  if (key.length === 16) return "aes-128-ecb";
  if (key.length === 24) return "aes-192-ecb";
  if (key.length === 32) return "aes-256-ecb";
  throw new Error(
    `Invalid AES key length: ${key.length} (from key_b64=${keyInputPreview(key)})`,
  );
}

function keyInputPreview(key: Buffer): string {
  return key.toString("latin1").slice(0, 20);
}

function pkcs7Pad(data: Buffer, blockSize = 16): Buffer {
  const padLen = blockSize - (data.length % blockSize);
  return Buffer.concat([data, Buffer.alloc(padLen, padLen)]);
}

function pkcs7Unpad(data: Buffer): Buffer {
  if (data.length === 0) throw new Error("invalid padding");
  const padLen = data[data.length - 1] as number;
  if (padLen === 0 || padLen > 16 || padLen > data.length) {
    throw new Error("invalid padding");
  }
  return data.subarray(0, data.length - padLen);
}

export function aesEcbDecrypt(data: Buffer, keyB64: string): Buffer {
  const key = parseAesKey(keyB64);
  const decipher = createDecipheriv(algorithmForKey(key), key, null);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return Buffer.from(pkcs7Unpad(decrypted));
}

export function aesEcbEncrypt(data: Buffer, keyB64: string): Buffer {
  const key = Buffer.from(keyB64, "base64");
  const cipher = createCipheriv(algorithmForKey(key), key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(pkcs7Pad(data)), cipher.final()]);
}

export function generateAesKeyB64(): string {
  return randomBytes(16).toString("base64");
}
