// Tests for the `spawn-agent` / `prompt` branch of executeAction when the
// referenced profile does not exist. No existing scheduling test exercises this
// guard: service.test.ts and the other service-*.test.ts files cover command /
// mcp_tool / workflow / unknown action types, and the spawn-agent termination
// path assumes a real spawn.
//
// executeAction looks the profile up via
// require("@zana-ai/core").agents.profileStore.getProfile(action.profileId),
// which returns null for an unknown id (profile-store.ts: `... || null`). The
// branch then returns `{ status: "error", error: "profile not found: <id>" }`
// BEFORE spawnHeadlessAgent is ever called. Fully deterministic: no real
// Claude, no spawned subprocess, no inflight tracking, no I/O beyond the temp
// workspace. Both the canonical type ("spawn-agent") and its alias ("prompt")
// must behave identically.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as schedulerService from "@zana-ai/work/src/scheduling/service.ts";

describe("scheduler service — spawn-agent action with a missing profile", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-svc-spawn-"));
    mkdirSync(join(tmpRoot, ".zana"), { recursive: true });
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    schedulerService.stopAll();
  });

  afterEach(() => {
    schedulerService.stopAll();
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  it("spawn-agent action with an unknown profileId records an error result (no agent spawned)", async () => {
    const created = schedulerService.createSchedule({
      name: "spawn-missing-profile",
      every: "5m",
      action: { type: "spawn-agent", profileId: "no-such-profile-xyz", prompt: "go" } as any,
      enabled: false,
    });
    expect((created as any).error).toBeUndefined();

    const r = await schedulerService.triggerSchedule((created as any).id);
    expect((r as any).ok).toBe(true);
    expect((r as any).result.status).toBe("error");
    // The guard names the offending profile id.
    expect((r as any).result.error).toMatch(/profile not found: no-such-profile-xyz/);
    expect((r as any).result.actionType).toBe("spawn-agent");
    // No spawn happened, so no agentId / inflight tracking entry was created.
    expect((r as any).result.agentId).toBeUndefined();
    expect(schedulerService._getInflightAgentsForTest()).toHaveLength(0);
    // The error is reflected in the persisted schedule status too.
    expect((r as any).schedule.status.lastRunResult).toMatch(/^error: profile not found/);
  });

  it("'prompt' alias behaves identically to 'spawn-agent' for a missing profile", async () => {
    const created = schedulerService.createSchedule({
      name: "prompt-missing-profile",
      every: "5m",
      action: { type: "prompt", profileId: "no-such-profile-xyz", prompt: "go" } as any,
      enabled: false,
    });
    const r = await schedulerService.triggerSchedule((created as any).id);
    expect((r as any).result.status).toBe("error");
    expect((r as any).result.error).toMatch(/profile not found: no-such-profile-xyz/);
    expect((r as any).result.actionType).toBe("prompt");
  });
});
