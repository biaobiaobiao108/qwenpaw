import { describe, expect, test } from "bun:test";

import { healthResponse, type HealthState } from "./health.ts";

function state(overrides: Partial<HealthState> = {}): HealthState {
  return {
    startupReady: false,
    startedAt: 1000,
    listLoadedAgents: () => [],
    ...overrides,
  };
}

describe("healthResponse", () => {
  test("returns 503 starting before startup completes", async () => {
    const res = healthResponse(state(), 1010);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; detail: string };
    expect(body.status).toBe("starting");
    expect(body.detail).toBe("Background startup in progress");
  });

  test("returns 200 ok with loaded agents and uptime when ready", async () => {
    const res = healthResponse(
      state({
        startupReady: true,
        listLoadedAgents: () => ["default", "qa"],
      }),
      1010.25,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      agents_loaded: string[];
      uptime_seconds: number;
    };
    expect(body.status).toBe("ok");
    expect(body.agents_loaded).toEqual(["default", "qa"]);
    expect(body.uptime_seconds).toBe(10.25);
  });

  test("returns an empty agent list when no manager is loaded", async () => {
    const res = healthResponse(state({ startupReady: true }), 1000);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { agents_loaded: string[] };
    expect(body.agents_loaded).toEqual([]);
  });
});
