import { describe, expect, test } from "bun:test";
import {
  egressFirewallActive,
  hasChildCapabilities,
  parseCapEff,
  resolveChildIdentity,
} from "./child-identity.ts";

describe("child identity capabilities", () => {
  test("parses CapEff and requires kill+setgid+setuid bits", () => {
    const all = (1n << 5n) | (1n << 6n) | (1n << 7n);
    expect(parseCapEff("Name:\tbun\nCapEff:\t00000000a80425fb\n")).toBe(
      0xa80425fbn,
    );
    expect(hasChildCapabilities(all)).toBe(true);
    expect(hasChildCapabilities(all & ~(1n << 5n))).toBe(false);
    expect(hasChildCapabilities(all & ~(1n << 6n))).toBe(false);
    expect(hasChildCapabilities(all & ~(1n << 7n))).toBe(false);
    expect(hasChildCapabilities(0n)).toBe(false);
    expect(hasChildCapabilities(undefined)).toBe(false);
    expect(parseCapEff("CapEff:\tzz\n")).toBeUndefined();
    expect(parseCapEff("Name:\tbun\n")).toBeUndefined();
  });

  test("identity resolves null without capabilities", () => {
    // CI/dev runners hold no effective capabilities, so the
    // development path (same uid, no kernel separation) applies.
    expect(resolveChildIdentity("shell")).toBeNull();
    expect(resolveChildIdentity("fetch")).toBeNull();
  });

  test("egress firewall marker is explicit", () => {
    expect(egressFirewallActive({ QWENPAW_EGRESS_FIREWALL: "1" })).toBe(true);
    expect(egressFirewallActive({ QWENPAW_EGRESS_FIREWALL: "" })).toBe(false);
    expect(egressFirewallActive({})).toBe(false);
  });
});
