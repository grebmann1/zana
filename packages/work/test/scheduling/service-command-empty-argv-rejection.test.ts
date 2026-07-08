// Tests for the remaining branches of the command-action security guard in
// executeAction (service.ts):
//
//   if (!argv || argv.length === 0 || typeof argv[0] !== "string") { ...reject }
//
// The `!argv` branch (legacy shell-string form) is already covered by
// service.test.ts ("command action with shell-string form is rejected"). The
// other two branches — an EMPTY array and an array whose first element is not a
// string — are not exercised anywhere. Both must be rejected before any
// execFile call, so they are fully deterministic: no subprocess, no I/O, no
// real Claude. A bad binary name would instead surface an ENOENT *execution*
// error, so asserting the guard's specific "array of strings" message confirms
// we hit the validation gate, not the spawn path.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as schedulerService from "@zana-ai/work/src/scheduling/service.ts";

describe("scheduler service — command action empty/invalid argv rejection", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-svc-cmd-argv-"));
    mkdirSync(join(tmpRoot, ".zana"), { recursive: true });
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    schedulerService.stopAll();
  });

  afterEach(() => {
    schedulerService.stopAll();
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  it("command action with an empty argv array is rejected before spawn", async () => {
    const created = schedulerService.createSchedule({
      name: "empty-array",
      every: "5m",
      action: { type: "command", command: [] } as any,
      enabled: false,
    });
    expect((created as any).error).toBeUndefined();

    const r = await schedulerService.triggerSchedule((created as any).id);
    expect((r as any).ok).toBe(true);
    expect((r as any).result.status).toBe("error");
    // The guard's message, not a spawn ENOENT — confirms we never reached execFile.
    expect((r as any).result.error).toMatch(/array of strings|shell strings are rejected/i);
    // A rejected guard returns plainly; no exitCode/stdout from a real process.
    expect((r as any).result.exitCode).toBeUndefined();
  });

  it("command action whose first element is not a string is rejected", async () => {
    const created = schedulerService.createSchedule({
      name: "nonstring-bin",
      every: "5m",
      action: { type: "command", command: [123, "arg"] } as any,
      enabled: false,
    });
    const r = await schedulerService.triggerSchedule((created as any).id);
    expect((r as any).ok).toBe(true);
    expect((r as any).result.status).toBe("error");
    expect((r as any).result.error).toMatch(/array of strings|shell strings are rejected/i);
    expect((r as any).result.exitCode).toBeUndefined();
  });
});
