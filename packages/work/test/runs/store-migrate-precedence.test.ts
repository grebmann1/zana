// migrateRun precedence: when a record already carries the MODERN field
// (daemonId / subDaemons) alongside a stale LEGACY field (hiveId / subHives),
// the migration must NOT clobber the modern value.
//
// store.test.ts covers the pure legacy→modern rename (only hiveId present); this
// file closes the untested conflict branch. migrateRun guards each rename on the
// modern field being absent:
//   if (run.hiveId !== undefined && run.daemonId === undefined) { ... }
//   if (Array.isArray(run.subHives) && !Array.isArray(run.subDaemons)) { ... }
// so a record with BOTH set must keep the modern value verbatim and leave the
// legacy key untouched (the rename branch is skipped entirely).
//
// Deterministic — real FS under a tmp workspace, no network, no real Claude.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import { getRun, saveRun } from "@zana-ai/work/src/runs/store.ts";

const TEST_WORKSPACE = path.join(
  os.tmpdir(),
  `zana-test-migrate-precedence-${Date.now()}-${process.pid}`,
);

function makeRun(overrides: Record<string, unknown> = {}) {
  return {
    id: `run-${Math.random().toString(36).slice(2)}`,
    status: "completed",
    startedAt: Date.now(),
    endedAt: Date.now() + 1_000,
    durationMs: 1_000,
    agents: [],
    tickets: { total: 0, completed: 0, ids: [] },
    filesProduced: [],
    subDaemons: [] as string[],
    stats: { totalAgents: 0, totalToolCalls: 0, toolBreakdown: {} },
    ...overrides,
  };
}

describe("runs/store — migrateRun precedence (modern field wins over legacy)", () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_WORKSPACE, { recursive: true });
    // Pre-create .zana/ so resolveProjectDir stops here and does NOT walk up
    // to a parent that may already have a .zana/ (e.g. /tmp/.zana/).
    fs.mkdirSync(path.join(TEST_WORKSPACE, ".zana"), { recursive: true });
    workspaceContext.init(TEST_WORKSPACE);
    try { (core as any).project.workspaceContext.init(TEST_WORKSPACE); } catch {}
  });

  afterEach(() => {
    try { fs.rmSync(TEST_WORKSPACE, { recursive: true, force: true }); } catch {}
  });

  it("keeps existing daemonId and does not let a stale hiveId overwrite it", () => {
    const run = makeRun({ daemonId: "modern-daemon" });
    // Legacy field lingers alongside the modern one — the migration must skip.
    const record: any = { ...run, hiveId: "stale-hive" };
    saveRun(record);

    const loaded: any = getRun(run.id);
    expect(loaded.daemonId).toBe("modern-daemon");
    // Rename branch was skipped, so the legacy key is left untouched (not deleted).
    expect(loaded.hiveId).toBe("stale-hive");
  });

  it("keeps existing subDaemons and does not let a stale subHives overwrite it", () => {
    const run = makeRun({ subDaemons: ["modern-a", "modern-b"] });
    const record: any = { ...run, subHives: ["stale-x", "stale-y"] };
    saveRun(record);

    const loaded: any = getRun(run.id);
    expect(loaded.subDaemons).toEqual(["modern-a", "modern-b"]);
    // subHives array present but subDaemons already an array → rename skipped.
    expect(loaded.subHives).toEqual(["stale-x", "stale-y"]);
  });
});
