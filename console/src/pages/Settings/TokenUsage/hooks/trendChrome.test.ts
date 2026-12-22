import { describe, it, expect } from "vitest";
import dayjs from "dayjs";
import { trendChrome } from "./trendChrome";

function chrome(overrides: Partial<Parameters<typeof trendChrome>[0]> = {}) {
  return trendChrome({
    startDate: dayjs("2026-10-01"),
    endDate: dayjs("2026-10-03"),
    seriesField: "model",
    ...overrides,
  });
}

describe("trendChrome", () => {
  it("passes seriesField through and defaults height to 300", () => {
    const config = chrome();
    expect(config.seriesField).toBe("model");
    expect(config.height).toBe(300);
    expect(chrome({ seriesField: "type" }).seriesField).toBe("type");
  });

  it("omits seriesColors when no palette is passed and copies it when passed", () => {
    expect("seriesColors" in chrome()).toBe(false);
    const palette = ["#111111", "#222222"];
    const config = chrome({ colors: palette });
    expect(config.seriesColors).toEqual(palette);
    expect(config.seriesColors).not.toBe(palette);
  });

  it("formats x labels as MM-DD within one year and YY/MM-DD across years", () => {
    expect(chrome().formatXLabel("2026-10-01")).toBe("10-01");
    const crossing = chrome({
      startDate: dayjs("2025-12-30"),
      endDate: dayjs("2026-01-02"),
    });
    expect(crossing.formatXLabel("2025-12-30")).toBe("25/12-30");
    expect(crossing.formatXLabel("2026-01-02")).toBe("26/01-02");
  });
});
