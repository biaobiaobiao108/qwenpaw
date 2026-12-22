import { describe, expect, it } from "vitest";
import {
  keepConsoleEnabled,
  normalizeChannelSubmitValues,
} from "./channelConfig";

describe("keepConsoleEnabled", () => {
  it("forces the console channel to stay enabled", () => {
    expect(keepConsoleEnabled("console", { enabled: false })).toEqual({
      enabled: true,
    });
  });

  it("leaves other channel configs unchanged", () => {
    const config = { enabled: false };

    expect(keepConsoleEnabled("discord", config)).toBe(config);
  });
});

describe("normalizeChannelSubmitValues", () => {
  const livekitValues = {
    sip_mode: "livekit",
    sip_transport: "UDP",
    livekit_url: "wss://draft.example.test",
    livekit_api_key: "draft-key",
    livekit_api_secret: "draft-secret",
    livekit_sip_trunk_id: "draft-trunk",
    livekit_room_name: "draft-room",
    livekit_output_sample_rate: 16000,
  };

  it("keeps LiveKit values in livekit mode", () => {
    expect(normalizeChannelSubmitValues("sip", { ...livekitValues })).toEqual(
      livekitValues,
    );
  });

  it("removes hidden LiveKit values when a dev SIP form submits", () => {
    const normalized = normalizeChannelSubmitValues("sip", {
      ...livekitValues,
      sip_mode: "dev",
    });

    expect(normalized).toMatchObject({
      sip_mode: "dev",
      sip_transport: "UDP",
    });
    expect(
      Object.keys(normalized).filter((key) => key.startsWith("livekit_")),
    ).toEqual([]);
  });

  it("leaves other channels unchanged", () => {
    const values = { sip_mode: "dev", livekit_url: "wss://x" };
    expect(normalizeChannelSubmitValues("telegram", values)).toBe(values);
  });
});
