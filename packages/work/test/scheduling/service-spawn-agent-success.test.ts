// Tests the SUCCESS path of the `spawn-agent` / `prompt` action in
// triggerSchedule. service-spawn-profile-missing.test.ts covers the
// profile-not-found guard and notes that the success path "assumes a real
// spawn"; service-termination-inlining.test.ts only *simulates* the resulting
// pending entry via _trackAgentForTest. Nothing drives the real production
// branch where executeAction resolves a profile, calls spawnHeadlessAgent, and
// triggerSchedule then records the run as `finalStatus: "pending"` and tracks
// the agentId in the inflight map (service.ts lines ~322-334 + ~506-513).
//
// Deterministic: core.agents.profileStore.getProfile and
// core.agents.manager.spawnHeadlessAgent are stubbed (no real Claude, no
// subprocess), then restored in afterEach. The schedule is created disabled so
// no real trigger timer starts; we fire it manually with triggerSchedule.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createRequire } from "node:module";
import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as schedulerService from "@zana-ai/work/src/scheduling/service.ts";

// service.ts reaches the agent manager + profile store via
// require("@zana-ai/core"). Under vitest that CommonJS instance is distinct
// from this file's ESM `import * as core`, so we must stub on the require
// instance the production code actually sees.
const coreReq: any = createRequire(import.meta.url)("@zana-ai/core");

describe("scheduler service — spawn-agent action success path", () => {
  let tmpRoot: string;
  let origGetProfile: any;
  let origSpawn: any;
  let spawnCalls: any[];

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-svc-spawn-ok-"));
    mkdirSync(join(tmpRoot, ".zana"), { recursive: true });
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    schedulerService.stopAll();

    // Drain any inflight entries leaked from prior tests in this module.
    for (const e of (schedulerService as any)._getInflightAgentsForTest()) {
      (schedulerService as any)._trackAgentForTest(e.agentId, e.scheduleId, 0);
    }
    schedulerService.sweepInflightAgents();

    // Stub the core seams executeAction reaches via require("@zana-ai/core").
    // `manager`/`profileStore` are writable on `agents`, but their methods are
    // getter-only — so swap the whole objects, then restore in afterEach.
    spawnCalls = [];
    origGetProfile = coreReq.agents.profileStore;
    origSpawn = coreReq.agents.manager;
    coreReq.agents.profileStore = {
      getProfile: (id: string) => ({ id, name: id, model: "stub" }),
    };
    coreReq.agents.manager = {
      spawnHeadlessAgent: (profile: any, opts: any) => {
        spawnCalls.push({ profile, opts });
        return { agentId: "agent-stub-1" };
      },
    };
  });

  afterEach(() => {
    coreReq.agents.profileStore = origGetProfile;
    coreReq.agents.manager = origSpawn;
    // Remove the inflight entry this test created so it can't leak.
    for (const e of (schedulerService as any)._getInflightAgentsForTest()) {
      (schedulerService as any)._trackAgentForTest(e.agentId, e.scheduleId, 0);
    }
    schedulerService.sweepInflightAgents();
    schedulerService.stopAll();
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  it("spawns the agent, records a pending run, and tracks it as inflight", async () => {
    const created = schedulerService.createSchedule({
      name: "spawn-ok",
      every: "5m",
      action: { type: "spawn-agent", profileId: "watcher", prompt: "go", cwd: tmpRoot } as any,
      enabled: false, // don't start a real timer
    });
    const id = (created as any).id as string;
    expect((created as any).error).toBeUndefined();

    const r: any = await schedulerService.triggerSchedule(id);

    // executeAction's spawn branch returned success with the spawned agentId.
    expect(r.ok).toBe(true);
    expect(r.result.status).toBe("success");
    expect(r.result.agentId).toBe("agent-stub-1");
    expect(r.result.actionType).toBe("spawn-agent");

    // The run-history stub is "pending" with an empty summary — the
    // termination listener fills these in once the agent exits.
    expect(r.result.finalStatus).toBe("pending");
    expect(r.result.summary).toBe("");

    // spawnHeadlessAgent received the action's prompt and cwd.
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].opts.prompt).toBe("go");
    expect(spawnCalls[0].opts.cwd).toBe(tmpRoot);

    // The agentId is tracked in the inflight map against this schedule, so the
    // AGENT_TERMINATED handler can later patch this history entry.
    const inflight = (schedulerService as any)._getInflightAgentsForTest();
    const entry = inflight.find((e: any) => e.agentId === "agent-stub-1");
    expect(entry).toBeDefined();
    expect(entry.scheduleId).toBe(id);

    // Persisted status reflects the successful fire.
    expect(r.schedule.status.lastRunResult).toBe("success");
    expect(r.schedule.status.consecutiveErrors).toBe(0);
  });
});
