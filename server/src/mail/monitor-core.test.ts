import { describe, expect, test } from "bun:test";
import {
  authenticatedSenderFromHeaders,
  buildWakePrompt,
  buildWakeTrace,
  extractBodyPreview,
  finalTextFromDelta,
  headersFromRaw,
  matchRules,
  resolveAclSender,
  resolveIdleTimeout,
  resolveImapHost,
  ruleMatches,
  shouldWakeAgent,
  type PushRule,
} from "./monitor-core.ts";

function rule(partial: Partial<PushRule>): PushRule {
  return {
    field: "from",
    contains: "",
    action: "notify",
    param: "",
    ...partial,
  };
}

describe("push rules", () => {
  test("from field is case-insensitive substring", () => {
    expect(
      ruleMatches(rule({ contains: "ALICE" }), "alice@example.com", "x"),
    ).toBe(true);
    expect(
      ruleMatches(rule({ contains: "bob" }), "alice@example.com", "x"),
    ).toBe(false);
  });
  test("subject alias matches subject and body", () => {
    const r = rule({ field: "subject", contains: "invoice" });
    expect(ruleMatches(r, "a@b.c", "Your Invoice", "")).toBe(true);
    expect(ruleMatches(r, "a@b.c", "hello", "the invoice is due")).toBe(true);
    expect(ruleMatches(r, "a@b.c", "hello", "")).toBe(false);
  });
  test("content hits body", () => {
    const r = rule({ field: "content", contains: "héllo" });
    expect(ruleMatches(r, "a@b.c", "x", "say HÉLLO there")).toBe(true);
  });
  test("keyword matches all fields", () => {
    const r = rule({ field: "keyword", contains: "urgent" });
    expect(ruleMatches(r, "urgent@b.c", "x", "")).toBe(true);
    expect(ruleMatches(r, "a@b.c", "URGENT: read", "")).toBe(true);
    expect(ruleMatches(r, "a@b.c", "x", "urgent body")).toBe(true);
  });
  test("empty contains never matches", () => {
    expect(
      ruleMatches(rule({ contains: "  " }), "a@b.c", "urgent", "urgent"),
    ).toBe(false);
  });
  test("match_rules preserves order", () => {
    const rules = [
      rule({ contains: "a", action: "notify" }),
      rule({ contains: "b", action: "mark_read" }),
      rule({ contains: "c", action: "move" }),
    ];
    expect(matchRules(rules, "abc@x.y", "", "").map((r) => r.action)).toEqual([
      "notify",
      "mark_read",
      "move",
    ]);
  });
});

describe("shouldWakeAgent", () => {
  test("modes", () => {
    const wake = rule({ action: "wake_agent" });
    const mark = rule({ action: "mark_read" });
    expect(shouldWakeAgent("rules_only", [])).toBe(false);
    expect(shouldWakeAgent("rules_only", [wake])).toBe(false);
    expect(shouldWakeAgent("agent_all", [])).toBe(true);
    expect(shouldWakeAgent("agent_all", [mark])).toBe(true);
    expect(shouldWakeAgent("rules_then_agent", [])).toBe(true);
    expect(shouldWakeAgent("rules_then_agent", [wake])).toBe(true);
    expect(shouldWakeAgent("rules_then_agent", [mark])).toBe(false);
    expect(shouldWakeAgent("off", [])).toBe(false);
  });
});

describe("host and idle timeout", () => {
  test("resolveImapHost table and provider precedence", () => {
    expect(resolveImapHost("163.com")).toBe("imap.163.com");
    expect(resolveImapHost("qq.com")).toBe("imap.qq.com");
    expect(resolveImapHost("unknown.example")).toBeNull();
    expect(resolveImapHost("custom.example", "tencent_exmail")).toBe(
      "imap.exmail.qq.com",
    );
    expect(resolveImapHost("custom.example", "bogus")).toBeNull();
  });
  test("idle timeout by domain and provider", () => {
    expect(resolveIdleTimeout("qq.com")).toBe(120);
    expect(resolveIdleTimeout("foxmail.com")).toBe(120);
    expect(resolveIdleTimeout("exmail.qq.com")).toBe(120);
    expect(resolveIdleTimeout("163.com")).toBe(1500);
    expect(resolveIdleTimeout("custom.example", "tencent_exmail")).toBe(120);
    expect(resolveIdleTimeout("163.com", "tencent_exmail")).toBe(120);
  });
});

function authSender(
  raw: string,
  imapHost: string,
  domain: string,
  provider = "",
): string {
  const headers = headersFromRaw(Buffer.from(raw, "utf8"));
  return authenticatedSenderFromHeaders({
    headers,
    sender: headers.get("From"),
    imapHost,
    domain,
    provider,
  });
}

describe("authenticated sender resolution", () => {
  test("QQ internal delivery without standard auth headers", () => {
    const raw =
      "From: trusted@qq.com\r\nMessage-ID: <internal-message@qq.com>\r\nX-QQ-mid: xmapza28-1t1787022240t2uu07pjf\r\nSubject: internal\r\n\r\n";
    expect(authSender(raw, "imap.qq.com", "qq.com")).toBe("trusted@qq.com");
  });
  test("QQ internal fallback rejects explicit auth failure", () => {
    const raw =
      "From: trusted@qq.com\r\nMessage-ID: <forged@qq.com>\r\nX-QQ-mid: xmsmtpt1786700897t2w5aav70\r\nAuthentication-Results: mx.qq.com; spf=fail smtp.mailfrom=attacker@evil.example\r\nSubject: forged\r\n\r\n";
    expect(authSender(raw, "imap.qq.com", "qq.com")).toBe("");
  });
  test("untrusted authserv is ignored", () => {
    const raw =
      "From: alice@example.com\r\nReceived: from mail.evil.example by mx.sina.com with id abc123\r\nAuthentication-Results: evil.example; dmarc=pass header.from=example.com\r\nSubject: x\r\n\r\n";
    expect(authSender(raw, "imap.sina.com", "sina.com")).toBe("");
  });
  test("trusted dmarc pass with aligned claimed sender", () => {
    const raw =
      "From: Alice <alice@sina.com>\r\nReceived: from sender.example by sina.com with SMTP id abc123;\r\nAuthentication-Results: sina.com; dmarc=pass header.from=sina.com\r\nSubject: x\r\n\r\n";
    expect(authSender(raw, "imap.sina.com", "sina.com")).toBe("alice@sina.com");
  });
  test("netease forged auth without transaction proof is rejected", () => {
    const raw =
      "Received: from attacker.example by gzmx2 (Coremail) with SMTP id real-transaction; Tue, 18 Aug 2026 11:31:10 +0800\r\nFrom: alice@163.com\r\nAuthentication-Results: gzmx1; spf=pass smtp.mail=alice@163.com\r\nX-CM-TRANSID: real-transaction\r\nSubject: x\r\n\r\n";
    expect(authSender(raw, "imap.163.com", "163.com")).toBe("");
  });
  test("netease auth with matching transaction id is accepted", () => {
    const raw =
      "Received: from xmbgsz.mail.qq.com (unknown [192.0.2.1]) by gzga-mx-mtada-g0-8 (Coremail) with SMTP id coremail-transaction.123S4; Tue, 18 Aug 2026 11:31:10 +0800\r\nAuthentication-Results: gzga-mx-mtada-g0-8; spf=pass smtp.mail=attacker@evil.example\r\nFrom: Alice <alice-test@foxmail.com>\r\nAuthentication-Results: gzga-mx-mtada-g0-8; spf=pass smtp.mail=alice-\r\n\ttest@foxmail.com; dkim=none\r\nX-CM-TRANSID: coremail-transaction.123S4\r\nSubject: authenticated by Coremail\r\n\r\n";
    expect(authSender(raw, "imap.163.com", "163.com")).toBe(
      "alice-test@foxmail.com",
    );
  });
  test("resolveAclSender prefers authenticated identity", () => {
    expect(resolveAclSender("Forged <a@evil.example>", "real@163.com")).toEqual(
      {
        senderEmail: "real@163.com",
        transportBacked: true,
      },
    );
    expect(resolveAclSender("a@evil.example", "")).toEqual({
      senderEmail: "a@evil.example",
      transportBacked: false,
    });
  });
});

describe("body preview and wake prompt/trace", () => {
  test("extractBodyPreview prefers text/plain and strips html", () => {
    const plain = Buffer.from(
      "From: a@b.c\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello body",
      "utf8",
    );
    expect(extractBodyPreview(plain)).toBe("hello body");
    const html = Buffer.from(
      "From: a@b.c\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>hi &amp; bye</p>",
      "utf8",
    );
    expect(extractBodyPreview(html)).toBe("hi & bye");
  });
  test("buildWakePrompt fills fields and appends param", () => {
    const prompt = buildWakePrompt({
      sender: "a@b.c",
      subject: "hi",
      date: "today",
      uid: 42,
      param: "careful",
    });
    expect(prompt).toContain(
      "(sender: a@b.c, subject: hi, date: today, uid: 42, folder: INBOX)",
    );
    expect(prompt.endsWith("\nAdditional rule instruction: careful.")).toBe(
      true,
    );
    const noParam = buildWakePrompt({
      sender: "",
      subject: "",
      date: "",
      uid: 1,
    });
    expect(noParam).toContain(
      "(sender: (unknown), subject: (no subject), date: (unknown), uid: 1, folder: INBOX)",
    );
  });
  test("trace merges results by id and skips user text", () => {
    const delta = [
      { role: "user", content: [{ type: "text", text: "wake prompt" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "read_file",
            input: { path: "x" },
          },
          { type: "text", text: "working" },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            id: "t1",
            output: [{ type: "text", text: "file content" }],
          },
        ],
      },
    ];
    const trace = buildWakeTrace(delta);
    expect(trace).toEqual([
      {
        type: "tool_call",
        name: "read_file",
        summary: '{"path":"x"} => file content',
      },
      { type: "text", summary: "working" },
    ]);
    expect(finalTextFromDelta(delta)).toBe("working");
  });
  test("final text falls back to last tool result", () => {
    const delta = [
      {
        role: "user",
        content: [{ type: "tool_result", id: "t1", output: "tool out" }],
      },
    ];
    expect(finalTextFromDelta(delta)).toBe("tool out");
    expect(finalTextFromDelta([])).toBeNull();
  });
});
