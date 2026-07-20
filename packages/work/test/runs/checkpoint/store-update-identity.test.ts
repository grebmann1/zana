// Identity-integrity tests for update() in
// packages/work/src/runs/checkpoint/store.ts.
//
// update() builds the merged record as { ...existing, ...updates, id,
// updatedAt: Date.now() } — the explicit `id` AFTER the spread means an `id`
// field smuggled into the updates payload must be IGNORED, and the record's
// lineage (`createdAt`) must survive the read-modify-write. The existing
// store.test.ts pins the updatedAt bump but neither of these invariants; a
// regression that moved `id` before `...updates` would let a caller rewrite a
// checkpoint under a new id (orphaning the old file) without any test failing.
//
// Deterministic: all fs I/O lives in a tmp dir torn down in afterEach; no
// clock or network dependency.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";

describe("checkpoint store: update() identity integrity", () => {
  let tmpRoot: string;
  let store: any;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-ckpt-upd-id-"));
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    store = await import("@zana-ai/work/src/runs/checkpoint/store.ts");
    store.init(tmpRoot);
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("update() ignores an id override in the updates payload and keeps the original id", () => {
    store.save({ id: "real-id", teamId: "t", status: "running" });

    const updated = store.update("real-id", { id: "hijacked", status: "paused" });

    // The targeted record keeps its id and absorbs the other updates …
    expect(updated.id).toBe("real-id");
    expect(updated.status).toBe("paused");
    // … and no record was created under the smuggled id.
    expect(store.load("hijacked")).toBeNull();
    expect(store.load("real-id").status).toBe("paused");
  });

  it("update() preserves the original createdAt while bumping updatedAt", () => {
    const saved = store.save({ id: "lineage", teamId: "t", status: "running" });
    const originalCreatedAt = saved.createdAt;

    const updated = store.update("lineage", { status: "done" });

    expect(updated.createdAt).toBe(originalCreatedAt);
    expect(updated.updatedAt).toBeGreaterThanOrEqual(originalCreatedAt);
  });

  it("update() refuses to touch a deliberation checkpoint at all (ADR-0004 governance gate)", () => {
    // `kind: "deliberation"` makes save() refuse the shared ~/.zana fallback.
    // A caller must not be able to demote it to "run" via an update patch and
    // thereby bypass the isolation gate — and more broadly, deliberation audit
    // state may ONLY move through the deliberation API (run.ts persist()), so
    // update() rejects any patch to a deliberation record outright rather than
    // silently applying the non-`kind` fields. We assert the refusal AND that
    // the on-disk record is left completely unchanged.
    store.save({ id: "delib-1", kind: "deliberation", status: "open" });

    const result = store.update("delib-1", { kind: "run", status: "closed" });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/deliberation/i);
    // Nothing was written: kind stays pinned and the "closed" patch never landed.
    const onDisk = store.load("delib-1");
    expect(onDisk.kind).toBe("deliberation");
    expect(onDisk.status).toBe("open");
  });

  it("update() normalizes a legacy (kind-absent) record's kind to \"run\"", () => {
    // save() always stamps `kind` (undefined → "run"), so the only way a record
    // lands on disk WITHOUT a kind is a legacy file written before that
    // normalization existed. update() re-pins `kind: existing.kind` — which is
    // undefined for such a record — and relies on save() to normalize it back
    // to "run". This exercises that update()→save() interaction: a regression
    // that dropped save()'s normalization, or wrote the undefined kind through,
    // would leave the record with `kind: undefined` and slip past every other
    // test here. We write the raw legacy JSON directly since save() can't
    // produce a kind-absent record.
    const legacyPath = join(tmpRoot, "checkpoints", "legacy-nokind.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({ id: "legacy-nokind", teamId: "t", status: "running" }) + "\n",
    );
    // Precondition: the on-disk record genuinely has no kind.
    expect(store.load("legacy-nokind").kind).toBeUndefined();

    const updated = store.update("legacy-nokind", { status: "done" });

    expect(updated.kind).toBe("run");
    expect(updated.status).toBe("done");
    expect(store.load("legacy-nokind").kind).toBe("run");
  });
});
