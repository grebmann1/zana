// Tests the execFile FAILURE branch of executeAction's `command` action
// (service.ts: the `if (err) resolve({ status: "error", error, exitCode, ... })`
// path). Existing coverage only exercises the SUCCESS branch (every other
// command test runs `echo`) and the pre-execFile guard
// (service-command-empty-argv-rejection.test.ts, which explicitly notes it
// "never reached execFile"). A command that actually spawns and exits non-zero
// had no coverage.
//
// Deterministic: spawns the real `node` binary (guaranteed in this toolchain)
// with `-e "process.exit(3)"`. No shell (shell:false), no real Claude, no
// network. The child exits 3, so execFile yields an Error whose `.code` is the
// numeric exit code, which the branch surfaces as result.exitCode.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as schedulerService from "@zana-ai/work/src/scheduling/service.ts";

describe("scheduler service — command action that exits non-zero", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-svc-cmd-fail-"));
    mkdirSync(join(tmpRoot, ".zana"), { recursive: true });
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    schedulerService.stopAll();
  });

  afterEach(() => {
    schedulerService.stopAll();
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  it("records an error result with the child's exit code (execFile error branch)", async () => {
    const created = schedulerService.createSchedule({
      name: "cmd-nonzero",
      every: "5m",
      action: { type: "command", command: ["node", "-e", "process.exit(3)"] } as any,
      enabled: false, // don't start a real trigger
    });
    expect((created as any).error).toBeUndefined();

    const r = await schedulerService.triggerSchedule((created as any).id);
    expect((r as any).ok).toBe(true);

    const result = (r as any).result;
    // The command spawned and exited non-zero → error result (not a throw).
    expect(result.status).toBe("error");
    expect(result.actionType).toBe("command");
    // execFile surfaces the non-zero exit as Error.code === the exit status,
    // which the branch copies into result.exitCode. This distinguishes a real
    // execFile failure from the pre-spawn guard (which leaves exitCode undefined).
    expect(result.exitCode).toBe(3);
    expect(typeof result.error).toBe("string");
    expect(result.error.length).toBeGreaterThan(0);

    // The error streak / persisted status reflect the failed fire.
    expect((r as any).schedule.status.lastRunResult).toMatch(/^error:/);
    expect((r as any).schedule.status.consecutiveErrors).toBe(1);
    // A command fire spawns no tracked agent.
    expect(schedulerService._getInflightAgentsForTest()).toHaveLength(0);
  });
});
