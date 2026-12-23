import { describe, expect, test } from "bun:test";
import {
  lightContextConfigForUi,
  resolveContextConfig,
  resolveLightContextConfig,
} from "./light-context-config.ts";

describe("resolveLightContextConfig", () => {
  test("defaults match config.py LightContextConfig", () => {
    const settings = resolveLightContextConfig({});
    expect(settings.strategy).toBe("scroll");
    expect(settings.tokenCountEstimateDivisor).toBe(4);
    expect(settings.compact).toEqual({
      enabled: true,
      triggerRatio: 0.8,
      reserveRatio: 0.1,
    });
    expect(settings.pruning.enabled).toBe(true);
    expect(settings.pruning.recentN).toBe(2);
    expect(settings.pruning.oldMaxBytes).toBe(3000);
    expect(settings.pruning.recentMaxBytes).toBe(50000);
    expect(settings.pruning.exemptFileExtensions).toEqual([".md"]);
    expect(settings.pruning.exemptToolNames).toEqual(["chat_with_agent"]);
    expect(settings.pruning.toolResultsCache).toBe("tool_results");
    expect(settings.decisionCompactEnabled).toBe(false);
    expect(settings.visualCompactEnabled).toBe(false);
  });

  test("explicit values and invalid fallbacks", () => {
    const settings = resolveLightContextConfig({
      running: {
        light_context_config: {
          strategy: "native",
          token_count_estimate_divisor: 99,
          context_compact_config: {
            enabled: false,
            compact_threshold_ratio: 0.5,
            reserve_threshold_ratio: 0.9,
          },
          tool_result_pruning_config: {
            enabled: false,
            pruning_recent_n: 3,
            exempt_file_extensions: [".MD", ".txt"],
            exempt_tool_names: ["Read_File"],
          },
        },
      },
    });
    expect(settings.strategy).toBe("native");
    expect(settings.tokenCountEstimateDivisor).toBe(4);
    expect(settings.compact.enabled).toBe(false);
    expect(settings.compact.triggerRatio).toBe(0.5);
    // reserve 0.9 exceeds le=0.3 constraint -> default 0.1
    expect(settings.compact.reserveRatio).toBe(0.1);
    expect(settings.pruning.enabled).toBe(false);
    expect(settings.pruning.recentN).toBe(3);
    expect(settings.pruning.exemptFileExtensions).toEqual([".md", ".txt"]);
    expect(settings.pruning.exemptToolNames).toEqual(["read_file"]);
  });

  test("context config mapping: non-binding tool limit when pruning on, reserve clamp", () => {
    const on = resolveContextConfig(resolveLightContextConfig({}));
    expect(on.toolResultLimit).toBe(2 ** 63 - 1);
    expect(on.maxImageNum).toBe(2 ** 63 - 1);
    expect(on.triggerRatio).toBe(0.8);
    expect(on.reserveRatio).toBe(0.1);

    const off = resolveContextConfig(
      resolveLightContextConfig({
        running: {
          light_context_config: {
            tool_result_pruning_config: { enabled: false },
            context_compact_config: {
              compact_threshold_ratio: 0.2,
              reserve_threshold_ratio: 0.2,
            },
          },
        },
      }),
    );
    expect(off.toolResultLimit).toBe(50000);
    expect(off.reserveRatio).toBeCloseTo(0.2 - 0.000001, 10);
  });

  test("fills effective defaults for the settings form", () => {
    const config = lightContextConfigForUi({
      light_context_config: {
        context_compact_config: {
          compact_threshold_ratio: 0.79,
          reserve_threshold_ratio: 0.02,
        },
        tool_result_pruning_config: { enabled: false },
        custom_field: "keep",
      },
    });
    expect(config.strategy).toBe("scroll");
    expect(config.token_count_estimate_divisor).toBe(4);
    expect(config.custom_field).toBe("keep");
    expect(config.context_compact_config).toMatchObject({
      enabled: true,
      compact_threshold_ratio: 0.79,
      reserve_threshold_ratio: 0.02,
    });
    expect(config.tool_result_pruning_config).toMatchObject({
      enabled: false,
      pruning_recent_n: 2,
      pruning_old_msg_max_bytes: 3000,
      pruning_recent_msg_max_bytes: 50000,
      offload_retention_days: 30,
    });
    expect(config.decision_compact_config).toMatchObject({
      enabled: false,
      max_state_tokens: 25000,
      max_concurrency: 4,
    });
    expect(config.visual_compact_config).toMatchObject({
      enabled: false,
      effort: "low",
    });
  });
});
