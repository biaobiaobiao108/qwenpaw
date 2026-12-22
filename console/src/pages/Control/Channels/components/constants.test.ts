import type { TFunction } from "i18next";
import { describe, it, expect, vi } from "vitest";
import { CHANNEL_LABELS, getChannelLabel, isLoopbackHost } from "./constants";

describe("CHANNEL_LABELS", () => {
  it("contains the builtin channels: discord, feishu, qq, telegram, wechat, console", () => {
    expect(CHANNEL_LABELS["discord"]).toBe("Discord");
    expect(CHANNEL_LABELS["feishu"]).toBe("Feishu");
    expect(CHANNEL_LABELS["qq"]).toBe("QQ");
    expect(CHANNEL_LABELS["telegram"]).toBe("Telegram");
    expect(CHANNEL_LABELS["wechat"]).toBe("WeChat");
    expect(CHANNEL_LABELS["console"]).toBe("Console");
    expect(CHANNEL_LABELS["dingtalk"]).toBeUndefined();
  });
});

describe("getChannelLabel", () => {
  it("returns the English label for a known channel without t", () => {
    expect(getChannelLabel("discord")).toBe("Discord");
  });

  it("formats snake_case custom channel key to Title Case", () => {
    expect(getChannelLabel("custom_channel")).toBe("Custom Channel");
  });

  it("formats kebab-case custom channel key to Title Case", () => {
    expect(getChannelLabel("my-bot")).toBe("My Bot");
  });

  it("calls t with the correct key and defaultValue when t is provided", () => {
    const t = vi.fn(
      (key: string, opts?: { defaultValue?: string }) =>
        opts?.defaultValue ?? key,
    );
    getChannelLabel("discord", t as unknown as TFunction);
    expect(t).toHaveBeenCalledWith("channels.channelNames.discord", {
      defaultValue: "Discord",
    });
  });
});

describe("isLoopbackHost", () => {
  it.each(["127.0.0.1", "::1", "[::1]", "localhost", "LocalHost"])(
    "treats %s as loopback",
    (host) => {
      expect(isLoopbackHost(host)).toBe(true);
    },
  );

  // Mirrors is_loopback_host in src/qwenpaw/utils/http.py: a blank host
  // binds every interface, so it is not loopback.
  it.each(["", "0.0.0.0", "::", "192.168.1.10"])(
    "treats %j as network-reachable",
    (host) => {
      expect(isLoopbackHost(host)).toBe(false);
    },
  );
});
