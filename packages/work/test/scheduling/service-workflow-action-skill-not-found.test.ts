// Tests the "workflow skill not found" branch of executeAction's workflow
// handler (service.ts: `if (!skill) return { status: "error", error:
// "workflow skill not found: ..." }`). This branch sits between the skillId
// validation gate (already covered by service-workflow-action.test.ts) and the
// workflow-engine invocation.
//
// It is fully deterministic: the workspace is a fresh tmp dir with an empty
// skill store, so skillStore.getSkill(<any id>) returns null and the handler
// returns BEFORE workflowEngine.executeWorkflow is ever called — no real
// Claude, no workflow run, no I/O beyond the empty store lookup.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as schedulerService from "@zana-ai/work/src/scheduling/service.ts";

describe("scheduler service — workflow action with an unknown skillId", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-svc-workflow-nf-"));
    mkdirSync(join(tmpRoot, ".zana"), { recursive: true });
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    schedulerService.stopAll();
  });

  afterEach(() => {
    schedulerService.stopAll();
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  it("returns an error result naming the missing skill (not a throw)", async () => {
    // A well-formed string skillId passes the skillId validation gate, so the
    // handler proceeds to the skill store — which is empty in this fresh
    // workspace, so getSkill returns null and the not-found branch fires.
    const created = schedulerService.createSchedule({
      name: "unknown-workflow-skill",
      every: "5m",
      action: { type: "workflow", skillId: "no-such-workflow-skill" } as any,
      enabled: false,
    });
    expect((created as any).error).toBeUndefined();

    const r = await schedulerService.triggerSchedule((created as any).id);
    expect((r as any).ok).toBe(true);
    expect((r as any).result.status).toBe("error");
    // Error must name the offending skillId and identify it as not-found,
    // distinguishing it from the skillId-validation error.
    expect((r as any).result.error).toMatch(/not found/i);
    expect((r as any).result.error).toContain("no-such-workflow-skill");
    expect((r as any).result.actionType).toBe("workflow");
    expect((r as any).schedule.status.lastRunResult).toMatch(/^error:/);
  });
});
