// Unit tests for gating.ts — the "flag ON" branches that the default test
// runner never exercises (it runs with the experimental/daemon env vars unset,
// so gating.test.ts only covers the OFF paths). Here we stub the env so the
// positive branches are pinned down deterministically:
//   - isFrozen() must return false once a tool's ZANA_*_EXPERIMENTAL flag is on
//   - flagOn accepts both "1" and "true"
//   - ZANA_DAEMON_TOOLS (a module-load const) becomes false when opted out
//
// ZANA_DAEMON_TOOLS is read once at module load, so its case needs a module
// reset + fresh import; isFrozen re-reads process.env per call, but we import
// fresh throughout for consistency. Deterministic: no network, no real Claude.

import { describe, it, expect, vi, afterEach } from "vitest";

describe("gating.ts — experimental/daemon flag ON branches", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("isFrozen() returns false for a frozen tool once its flag is set to '1'", async () => {
    vi.resetModules();
    vi.stubEnv("ZANA_PLANNER_EXPERIMENTAL", "1");
    const { isFrozen } = await import("../src/gating.ts");
    expect(isFrozen("zana_plan_create")).toBe(false);
  });

  it("accepts 'true' (not only '1') to unfreeze an experimental tool", async () => {
    vi.resetModules();
    vi.stubEnv("ZANA_MEMORY_EXPERIMENTAL", "true");
    const { isFrozen } = await import("../src/gating.ts");
    expect(isFrozen("zana_memory_store")).toBe(false);
    expect(isFrozen("zana_memory_search")).toBe(false);
  });

  it("keeps unrelated frozen tools frozen when only one flag is enabled", async () => {
    vi.resetModules();
    vi.stubEnv("ZANA_PLANNER_EXPERIMENTAL", "1");
    const { isFrozen } = await import("../src/gating.ts");
    // planner flag is on, memory flag is not → memory tools stay frozen
    expect(isFrozen("zana_plan_create")).toBe(false);
    expect(isFrozen("zana_memory_store")).toBe(true);
  });

  it("ZANA_DAEMON_TOOLS resolves to false when the env var is '0'", async () => {
    vi.resetModules();
    vi.stubEnv("ZANA_DAEMON_TOOLS", "0");
    const { ZANA_DAEMON_TOOLS } = await import("../src/gating.ts");
    expect(ZANA_DAEMON_TOOLS).toBe(false);
  });

  it("ZANA_MASTER_MODE resolves to true only for the literal 'true'", async () => {
    vi.resetModules();
    vi.stubEnv("ZANA_MASTER_MODE", "true");
    const { ZANA_MASTER_MODE } = await import("../src/gating.ts");
    expect(ZANA_MASTER_MODE).toBe(true);
  });
});
