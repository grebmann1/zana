// Regression for the runCount invariant on the liveness-gated overlap skip.
//
// runCount counts genuine executions, not fire attempts. The skip branch in
// triggerSchedule advances nextRunAt and stamps lastRunResult="skipped" but
// must NOT bump runCount — otherwise a long-running agent that triggers many
// back-to-back skips would inflate the execution counter for work that never
// actually ran. A real fire, by contrast, does increment it.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as schedulerService from "@zana-ai/work/src/scheduling/service.ts";

describe("scheduler service — overlap skip leaves runCount untouched", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-svc-skip-runcount-"));
    mkdirSync(join(tmpRoot, ".zana"), { recursive: true });
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    schedulerService.stopAll();
  });

  afterEach(() => {
    schedulerService.stopAll();
    schedulerService._setAgentStateResolverForTest(null); // reset override
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  it("a real fire increments runCount but a subsequent skipped fire does not", async () => {
    const id = (schedulerService.createSchedule({
      name: "counts-only-real-runs",
      every: "5m",
      action: { type: "command", argv: ["echo", "ran"] } as any,
      enabled: true,
    }) as any).id as string;

    // First fire: nothing in flight → it actually runs and counts.
    const first: any = await schedulerService.triggerSchedule(id);
    expect(first.skipped).toBeUndefined();
    expect(first.result.status).toBe("success");
    expect(first.schedule.status.runCount).toBe(1);

    // Now a prior agent for THIS schedule is still live, so the next fire skips.
    schedulerService._trackAgentForTest("agent-live", id);
    schedulerService._setAgentStateResolverForTest((aid) =>
      aid === "agent-live" ? "active" : undefined,
    );

    const skipped: any = await schedulerService.triggerSchedule(id);
    expect(skipped.skipped).toBe(true);
    expect(skipped.result.status).toBe("skipped");
    // The invariant under test: a skip is not an execution.
    expect(skipped.schedule.status.runCount).toBe(1);

    // It still persists: re-reading the schedule shows the unchanged counter.
    const reloaded: any = schedulerService.getSchedule(id);
    expect(reloaded.status.runCount).toBe(1);
  });
});
