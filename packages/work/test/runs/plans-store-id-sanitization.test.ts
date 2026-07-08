import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import {
  createPlan,
  getPlan,
  deletePlan,
} from "@zana-ai/work/src/runs/plans-store.ts";

const TEST_WORKSPACE = path.join(
  os.tmpdir(),
  `zana-test-plans-id-${Date.now()}-${process.pid}`
);

// plans-store does NOT throw on hostile ids (unlike artifact-store); it silently
// sanitizes via id.replace(/[^a-zA-Z0-9\-]/g, ""), stripping dots and slashes.
// These tests lock in that the sanitizer neutralizes path-traversal sequences by
// collapsing them to a plain in-directory filename, so a lookup can never escape
// plansDir.
describe("plans-store id sanitization (path-traversal hardening)", () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_WORKSPACE, { recursive: true });
    // Pre-create .zana/ so resolveProjectDir stops here instead of walking up.
    fs.mkdirSync(path.join(TEST_WORKSPACE, ".zana"), { recursive: true });
    workspaceContext.init(TEST_WORKSPACE);
    try { (core as any).project.workspaceContext.init(TEST_WORKSPACE); } catch {}
  });

  afterEach(() => {
    try { fs.rmSync(TEST_WORKSPACE, { recursive: true, force: true }); } catch {}
  });

  function plansDir() {
    return workspaceContext.getProjectPaths().plansDir;
  }

  it("getPlan strips traversal chars so a '../' prefixed id resolves to the in-dir plan", () => {
    // A UUID survives sanitization unchanged (only hex + hyphens), so prefixing
    // traversal noise must collapse back to the exact same on-disk filename.
    const created = createPlan({ title: "Safe", content: "body", createdBy: "u", linkedTickets: [], tags: [] });
    const fetched = getPlan(`../../../${created.id}`);
    expect(fetched).not.toBeNull();
    expect(fetched!.id).toBe(created.id);
    expect(fetched!.title).toBe("Safe");
  });

  it("deletePlan with a traversal id never escapes plansDir", () => {
    // Sentinel sits where an UNsanitized path.join(plansDir, "../../sentinel.md")
    // would land — directly under the workspace root, outside plansDir.
    const sentinel = path.join(TEST_WORKSPACE, "sentinel.md");
    fs.writeFileSync(sentinel, "do not delete", "utf8");

    // Sanitization turns "../../sentinel" into "sentinel", so the unlink targets
    // <plansDir>/sentinel.md (which does not exist) — never the sentinel above.
    const result = deletePlan("../../sentinel");
    expect(result).toBe(false);
    expect(fs.existsSync(sentinel)).toBe(true);
    expect(fs.existsSync(path.join(plansDir(), "sentinel.md"))).toBe(false);
  });
});
