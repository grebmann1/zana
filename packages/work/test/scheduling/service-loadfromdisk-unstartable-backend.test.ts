// loadFromDisk behavior for an ENABLED schedule whose trigger backend cannot
// be resolved (no cron, no interval/every → pickBackend returns null).
//
// startTrigger logs a warning and returns WITHOUT registering an active
// trigger, but loadFromDisk still counts the schedule as `started` (it only
// short-circuits to `skipped` for missing/disabled entries, not for an
// unstartable backend). This pins that divergence: started=1 yet no active
// trigger, and the pass is non-fatal (other enabled schedules still start).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as schedulerService from "@zana-ai/work/src/scheduling/service.ts";
import * as schedulerStore from "@zana-ai/work/src/scheduling/store.ts";
import { serializeYaml } from "@zana-ai/work/src/scheduling/yaml-format.ts";

describe("scheduler service — loadFromDisk with an unstartable backend", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-sched-nobackend-"));
    mkdirSync(join(tmpRoot, ".zana"), { recursive: true });
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    schedulerService.stopAll();
  });

  afterEach(() => {
    schedulerService.stopAll();
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  function writeYaml(id: string, block: Record<string, unknown>) {
    schedulerStore.ensureDir();
    writeFileSync(
      join(tmpRoot, ".zana", "scheduler", `${id}.yml`),
      serializeYaml({
        id, name: id, enabled: true,
        schedule: block,
        action: { type: "command", command: ["echo", id] },
      }),
      "utf8",
    );
  }

  it("counts an enabled no-backend schedule as started but registers no trigger", () => {
    // No cron, no interval, no every → pickBackend() returns null.
    writeYaml("no-backend", {});
    // A well-formed neighbour must still start despite the bad sibling.
    writeYaml("good", { every: "1m" });

    const result = schedulerService.loadFromDisk();

    expect(result.total).toBe(2);
    expect(result.started).toBe(2); // both pass the enabled gate
    expect(result.skipped).toBe(0); // unstartable ≠ skipped

    // ...but only the resolvable backend produced a live trigger.
    const active = (schedulerService as any)
      ._getActiveTriggers()
      .map((t: any) => t.scheduleId);
    expect(active).toEqual(["good"]);
  });
});
