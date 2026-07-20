// Behavior tests for addCompletedAgent() in
// packages/work/src/runs/checkpoint/store.ts.
//
// addCompletedAgent() is the promotion primitive: it appends the finished agent
// to `completedAgents` AND removes any matching entry (by agentId) from
// `pendingAgents`, so an agent is never counted as both in-flight and done. No
// other test in the suite exercises this function; a regression that dropped
// the pendingAgents filter would silently leave resumed agents stuck pending.
//
// Deterministic: all fs I/O lives in a tmp dir torn down in afterEach; no clock
// or network dependency.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";

describe("checkpoint store: addCompletedAgent()", () => {
  let tmpRoot: string;
  let store: any;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-ckpt-add-done-"));
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    store = await import("@zana-ai/work/src/runs/checkpoint/store.ts");
    store.init(tmpRoot);
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("promotes a pending agent to completedAgents and removes it from pendingAgents", () => {
    store.save({
      id: "cp-1",
      teamId: "t",
      status: "running",
      pendingAgents: [
        { agentId: "a-1", profileId: "coder", prompt: "do work", dependencies: [] },
        { agentId: "a-2", profileId: "tester", prompt: "test it", dependencies: [] },
      ],
    });

    const updated = store.addCompletedAgent("cp-1", {
      agentId: "a-1",
      profileId: "coder",
      profileName: "Coder",
      prompt: "do work",
      result: "done",
      exitCode: 0,
    });

    // The finished agent is recorded exactly once as completed …
    expect(updated.completedAgents).toHaveLength(1);
    expect(updated.completedAgents[0]).toMatchObject({ agentId: "a-1", result: "done", exitCode: 0 });
    expect(updated.completedAgents[0].completedAt).toBeTypeOf("number");

    // … and it is no longer pending, while the untouched agent stays pending.
    expect(updated.pendingAgents.map((p: any) => p.agentId)).toEqual(["a-2"]);

    // The mutation is persisted, not just returned in memory.
    const reloaded = store.load("cp-1");
    expect(reloaded.completedAgents.map((a: any) => a.agentId)).toEqual(["a-1"]);
    expect(reloaded.pendingAgents.map((p: any) => p.agentId)).toEqual(["a-2"]);
  });

  it("returns null for an unknown checkpoint id", () => {
    expect(store.addCompletedAgent("does-not-exist", { agentId: "a-9", profileId: "x" })).toBeNull();
  });
});
