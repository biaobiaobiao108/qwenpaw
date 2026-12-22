import { describe, expect, test } from "bun:test";
import { loadConfig } from "./config.ts";
import { ConfigError } from "./errors.ts";
import { classifySmtpError, imapDate } from "./mail-client.ts";
import {
  buildMessage,
  decodeMimeHeader,
  parseAddress,
  parseMessage,
} from "./mime.ts";
import {
  ENTERPRISE_PROVIDERS,
  providerForEmail,
  providerForImapHost,
} from "./providers.ts";
import {
  buildRegistrationGuide,
  generateAlternatives,
  generateRandomUsername,
  validateUsername,
} from "./registration.ts";
import { coerceInt, coerceStrList } from "./server.ts";
import { decodeImapUtf7, encodeImapUtf7 } from "./utf7.ts";

describe("providers", () => {
  test("domain routing", () => {
    expect(providerForEmail("a@163.com")?.imapHost).toBe("imap.163.com");
    expect(providerForEmail("a@QQ.COM")?.smtpPort).toBe(465);
    expect(providerForEmail("a@example.org")).toBeNull();
    expect(providerForEmail("a@qiye.163.com")?.smtpPort).toBe(994);
    expect(providerForImapHost("imap.exmail.qq.com")?.providerType).toBe(
      "tencent_exmail",
    );
    expect(ENTERPRISE_PROVIDERS.aliyun_qiye?.imapHost).toBe(
      "imap.qiye.aliyun.com",
    );
    expect(providerForEmail("a@163.com")?.capabilities.move).toBe(false);
    expect(providerForEmail("a@qq.com")?.capabilities.move).toBe(true);
    expect(providerForEmail("a@aliyun.com")?.capabilities.searchText).toBe(
      false,
    );
  });
});

describe("config", () => {
  test("routes by domain and honors overrides", () => {
    const cfg = loadConfig({
      QWENPAWMAIL_EMAIL: "me@163.com",
      QWENPAWMAIL_AUTH_CODE: "code",
    });
    expect(cfg.imapHost).toBe("imap.163.com");
    expect(cfg.requiresIdCommand).toBe(true);
    const custom = loadConfig({
      QWENPAWMAIL_EMAIL: "me@corp.example",
      QWENPAWMAIL_AUTH_CODE: "code",
      QWENPAWMAIL_IMAP_HOST: "imap.exmail.qq.com",
      QWENPAWMAIL_SMTP_HOST: "smtp.exmail.qq.com",
      QWENPAWMAIL_IMAP_PORT: "1993",
    });
    expect(custom.imapPort).toBe(1993);
    expect(custom.capabilities.move).toBe(true);
  });

  test("errors", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() =>
      loadConfig({ QWENPAWMAIL_EMAIL: "noat", QWENPAWMAIL_AUTH_CODE: "x" }),
    ).toThrow("not a valid email address");
    expect(() =>
      loadConfig({
        QWENPAWMAIL_EMAIL: "a@unknown.example",
        QWENPAWMAIL_AUTH_CODE: "x",
      }),
    ).toThrow("Unknown email domain");
  });
});

describe("registration", () => {
  test("username validation rules per provider", () => {
    expect(validateUsername("abc123", "163.com").valid).toBe(true);
    expect(validateUsername("ab1", "163.com").valid).toBe(false);
    expect(validateUsername("1abcde", "163.com").valid).toBe(false);
    expect(validateUsername("ab-cde", "163.com").valid).toBe(false);
    expect(validateUsername("ab-cde", "qq.com").valid).toBe(true);
    expect(validateUsername("ab_cde", "qq.com").valid).toBe(false);
    expect(validateUsername("abcde", "example.com").valid).toBe(false);
  });

  test("random username and alternatives", () => {
    const name = generateRandomUsername("163.com");
    expect(validateUsername(name, "163.com").valid).toBe(true);
    const alts = generateAlternatives("username", 3, "163.com");
    expect(alts).toEqual(["username01", "username88", "username2024"]);
    expect(generateAlternatives("a".repeat(17), 1, "163.com")).toEqual([
      `${"a".repeat(16)}01`,
    ]);
  });

  test("guide shape", () => {
    const provider = providerForEmail("a@163.com") as NonNullable<
      ReturnType<typeof providerForEmail>
    >;
    const guide = buildRegistrationGuide("abc123", "163.com", provider);
    expect(guide.provider_type).toBe("netease");
    expect(guide.steps.length).toBeGreaterThan(5);
    expect(guide.steps[7]).toContain("QWENPAWMAIL_EMAIL=abc123@163.com");
  });
});

describe("imap utf7", () => {
  test("roundtrip ascii, chinese, ampersand", () => {
    for (const name of ["INBOX", "已删除", "Sent & Drafts", "收件箱&已发送"]) {
      expect(decodeImapUtf7(encodeImapUtf7(name))).toBe(name);
    }
    expect(encodeImapUtf7("INBOX")).toBe("INBOX");
    expect(decodeImapUtf7("INBOX")).toBe("INBOX");
    expect(decodeImapUtf7("&-")).toBe("&");
  });
});

describe("mime", () => {
  test("RFC2047 decode", () => {
    expect(decodeMimeHeader("=?UTF-8?B?5L2g5aW9?= hello")).toBe("你好 hello");
    expect(decodeMimeHeader("plain")).toBe("plain");
    expect(decodeMimeHeader(null)).toBe("");
  });

  test("parse multipart with attachment", () => {
    const raw = Buffer.from(
      [
        "From: Alice <alice@example.com>",
        "To: bob@example.com",
        "Subject: =?UTF-8?B?5L2g5aW9?=",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="B"',
        "",
        "--B",
        'Content-Type: text/plain; charset="utf-8"',
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from("你好，世界").toString("base64"),
        "--B",
        'Content-Type: text/plain; name="note.txt"',
        'Content-Disposition: attachment; filename="note.txt"',
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from("file-body").toString("base64"),
        "--B--",
        "",
      ].join("\r\n"),
      "utf8",
    );
    const parsed = parseMessage(raw);
    expect(parsed.text).toBe("你好，世界");
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe("note.txt");
    expect(parsed.attachments[0]?.payload.toString("utf8")).toBe("file-body");
    expect(decodeMimeHeader(parsed.headers.get("subject")?.[0] ?? "")).toBe(
      "你好",
    );
  });

  test("build then parse roundtrip", () => {
    const raw = buildMessage({
      from: "me@163.com",
      to: ["a@example.com"],
      subject: "你好主题",
      body: "正文 body",
    });
    expect(raw).toContain("Subject: =?utf-8?B?");
    const parsed = parseMessage(Buffer.from(raw, "utf8"));
    expect(parsed.text).toBe("正文 body");
    expect(decodeMimeHeader(parsed.headers.get("subject")?.[0] ?? "")).toBe(
      "你好主题",
    );
  });

  test("address parsing", () => {
    expect(parseAddress('"Alice A" <alice@example.com>')).toEqual({
      name: "Alice A",
      address: "alice@example.com",
    });
    expect(parseAddress("bob@example.com")).toEqual({
      name: "",
      address: "bob@example.com",
    });
  });
});

describe("smtp error classification", () => {
  test("provider-specific prefixes first", () => {
    expect(classifySmtpError(554, "MI:STC blocked").name).toBe(
      "RateLimitError",
    );
    expect(classifySmtpError(451, "MI:SFQ slow down").name).toBe(
      "RateLimitError",
    );
    expect(classifySmtpError(550, "DT:SPM spam").name).toBe(
      "PermanentSendError",
    );
    expect(classifySmtpError(535, "AUTH FAIL bad").name).toBe("AuthError");
    expect(classifySmtpError(421, "try later").name).toBe("RateLimitError");
    expect(classifySmtpError(550, "content rejected").name).toBe(
      "PermanentSendError",
    );
    expect(classifySmtpError(500, "weird").name).toBe("MailError");
  });

  test("imap date format", () => {
    expect(imapDate("2026-01-05")).toBe("05-Jan-2026");
  });
});

describe("coercion helpers", () => {
  test("coerceStrList", () => {
    expect(coerceStrList(null)).toEqual([]);
    expect(coerceStrList([" a ", "", "b"])).toEqual(["a", "b"]);
    expect(coerceStrList('["a", "b"]')).toEqual(["a", "b"]);
    expect(coerceStrList("a，b, c")).toEqual(["a", "b", "c"]);
    expect(coerceStrList("single")).toEqual(["single"]);
    expect(coerceStrList(42)).toEqual(["42"]);
  });

  test("coerceInt", () => {
    expect(coerceInt(null, 20)).toBe(20);
    expect(coerceInt("", 20)).toBe(20);
    expect(coerceInt("7", 20)).toBe(7);
    expect(coerceInt(500, 20)).toBe(100);
    expect(coerceInt(-3, 20, 0, 10000)).toBe(0);
    expect(() => coerceInt("abc", 20)).toThrow("Invalid integer value");
  });
});
