// Pins the "checkpoints dir does not exist" early-return contract in
// packages/work/src/runs/checkpoint/store.ts.
//
// list(), sweepExpired(), and sweepStale() each guard on fs.existsSync(dir)
// and must return an EMPTY result — never throw — when the checkpoints dir is
// absent. This happens on a pristine workspace (nothing saved yet) or when the
// dir is removed out from under a live store. The sibling suites always run
// against a dir created by init(), so this fall-through is otherwise unhit.
//
// Deterministic: all fs I/O lives in a tmp dir torn down in afterEach; the dir
// is removed explicitly to drive the guard, no clock or network involved.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";

describe("checkpoint store: missing checkpoints dir", () => {
  let tmpRoot: string;
  let store: any;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-ckpt-nodir-"));
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    store = await import("@zana-ai/work/src/runs/checkpoint/store.ts");
    store.init(tmpRoot);
    // Remove the dir init() just created so the read paths hit their
    // !existsSync(dir) guard.
    rmSync(join(tmpRoot, "checkpoints"), { recursive: true, force: true });
    expect(existsSync(join(tmpRoot, "checkpoints"))).toBe(false);
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("list() returns an empty array when the dir is absent", () => {
    expect(store.list()).toEqual([]);
  });

  it("sweepExpired() returns no removals when the dir is absent", () => {
    expect(store.sweepExpired()).toEqual({ removed: [] });
  });

  it("sweepStale() returns no removals when the dir is absent", () => {
    expect(store.sweepStale()).toEqual({ removedTmp: [], removedLocks: [] });
  });
});
