// Pins the PRODUCTION dir-resolution path of getDir() in
// packages/work/src/runs/checkpoint/store.ts.
//
// Every other checkpoint test pins the checkpoints dir explicitly via
// store.init(projectDir), which makes getDir() short-circuit on its first
// line (`if (checkpointsDir) return checkpointsDir`). Production code,
// however, deliberately leaves checkpointsDir null (see the file header
// comment) and resolves on demand through the workspace-context singleton:
// an INITIALIZED workspace yields `getProjectPaths().checkpointsDir`
// (project-local `.zana/checkpoints`). That branch is the one real gap left
// in this module — a regression there (e.g. resolving to the shared
// ~/.zana fallback while the workspace IS initialized, breaking tenant
// isolation) would slip past every init()-based test.
//
// Deterministic: the workspace root is a throwaway tmp dir outside the repo,
// so resolveProjectDir() lands on `<tmpRoot>/.zana`; no real clock, network,
// or shared state. store.init() is intentionally NEVER called so getDir()
// exercises the workspace-context branch.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";

describe("checkpoint store: getDir() resolves via workspace-context when init() was never called", () => {
  let tmpRoot: string;
  let store: any;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-ckpt-getdir-"));
    // Initialize the workspace-context singleton (both the contracts export
    // and the core re-export point at the same module instance). Crucially we
    // do NOT call store.init(): that is what forces getDir() down the
    // production workspace-context branch instead of the pinned-dir shortcut.
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    store = await import("@zana-ai/work/src/runs/checkpoint/store.ts");
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("writes the checkpoint under the workspace-context project-local checkpoints dir", () => {
    const resolvedCkptDir = (core as any).project.workspaceContext
      .getProjectPaths().checkpointsDir;

    const saved = store.save({ id: "gd-1", teamId: "t1", status: "running" });
    expect(saved.id).toBe("gd-1");

    // The file must land under the workspace-context checkpoints dir — proving
    // getDir() resolved via getProjectPaths(), not via a pinned init() dir or
    // the shared ~/.zana fallback.
    const expectedPath = join(resolvedCkptDir, "gd-1.json");
    expect(existsSync(expectedPath)).toBe(true);
    expect(JSON.parse(readFileSync(expectedPath, "utf8")).status).toBe("running");
  });

  it("round-trips save() → load() through the workspace-context-resolved dir", () => {
    store.save({ id: "gd-2", teamId: "t2", status: "paused" });
    const loaded = store.load("gd-2");
    expect(loaded).not.toBeNull();
    expect(loaded.id).toBe("gd-2");
    expect(loaded.status).toBe("paused");
    expect(loaded.kind).toBe("run"); // save() normalizes undefined kind → "run"
  });
});
