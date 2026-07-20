// Unit tests for agents/spawn-cwd.ts — resolveConfinedCwd.
//
// This is the security boundary for where a spawned agent runs. The tests use
// REAL temp dirs (no mocks) so realpath/symlink behaviour is exercised for
// real, and stub only the project registry (a ~/.zana/projects.json reader).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Stub the project registry — resolveConfinedCwd calls getById for projectId and importProject for auto-registration.
const { mockGetById, mockImportProject } = vi.hoisted(() => ({
  mockGetById: vi.fn(),
  mockImportProject: vi.fn(),
}));
vi.mock("@zana-ai/core/src/project/registry.ts", () => ({
  getById: mockGetById,
  importProject: mockImportProject,
}));

import { resolveConfinedCwd } from "@zana-ai/core/src/agents/spawn-cwd.ts";

let workspace: string;
let outside: string;

beforeEach(() => {
  vi.clearAllMocks();
  // Real dirs, realpath'd so comparisons match what the helper computes
  // (macOS /var → /private/var symlink would otherwise trip a naive test).
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scwd-ws-")));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scwd-out-")));
  fs.mkdirSync(path.join(workspace, "sub", "deep"), { recursive: true });
});

afterEach(() => {
  for (const d of [workspace, outside]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("resolveConfinedCwd — default (no cwd, no projectId)", () => {
  it("returns the workspace root unchanged", () => {
    const r = resolveConfinedCwd({ workspace });
    expect(r).toEqual({ cwd: workspace });
  });
});

describe("resolveConfinedCwd — explicit cwd inside the workspace", () => {
  it("accepts the workspace root itself", () => {
    expect(resolveConfinedCwd({ cwd: workspace, workspace })).toEqual({ cwd: workspace });
  });

  it("accepts a nested subdirectory", () => {
    const sub = path.join(workspace, "sub", "deep");
    expect(resolveConfinedCwd({ cwd: sub, workspace })).toEqual({ cwd: sub });
  });

  it("collapses a `..` that stays inside the workspace", () => {
    const viaDotDot = path.join(workspace, "sub", "..", "sub", "deep");
    expect(resolveConfinedCwd({ cwd: viaDotDot, workspace })).toEqual({
      cwd: path.join(workspace, "sub", "deep"),
    });
  });
});

describe("resolveConfinedCwd — escape attempts are refused", () => {
  it("refuses an absolute path outside the workspace", () => {
    const r = resolveConfinedCwd({ cwd: outside, workspace });
    expect("error" in r && r.error).toMatch(/must be within the workspace/);
  });

  it("refuses a `../` traversal that climbs out", () => {
    const escape = path.join(workspace, "..", "..");
    const r = resolveConfinedCwd({ cwd: escape, workspace });
    expect("error" in r).toBe(true);
  });

  it("refuses a sibling dir that shares the workspace name prefix", () => {
    // /tmp/scwd-ws-XXXX  vs  /tmp/scwd-ws-XXXX-evil — a naive startsWith would pass.
    const evil = workspace + "-evil";
    fs.mkdirSync(evil, { recursive: true });
    try {
      const r = resolveConfinedCwd({ cwd: evil, workspace });
      expect("error" in r).toBe(true);
    } finally {
      fs.rmSync(evil, { recursive: true, force: true });
    }
  });

  it("refuses a symlink that points OUTSIDE the workspace (realpath escape)", () => {
    const link = path.join(workspace, "escape-link");
    fs.symlinkSync(outside, link);
    const r = resolveConfinedCwd({ cwd: link, workspace });
    // realpath follows the link to `outside`, so it must be refused even though
    // the link path string is lexically inside the workspace.
    expect("error" in r).toBe(true);
  });
});

describe("resolveConfinedCwd — projectId", () => {
  it("refuses an unknown projectId", () => {
    mockGetById.mockReturnValue(null);
    const r = resolveConfinedCwd({ projectId: "proj_missing", workspace });
    expect("error" in r && r.error).toMatch(/unknown projectId/);
  });

  it("uses a registered project's root as the confinement root", () => {
    mockGetById.mockReturnValue({ id: "proj_x", path: outside });
    // No cwd → runs at the project root.
    expect(resolveConfinedCwd({ projectId: "proj_x", workspace })).toEqual({ cwd: outside });
  });

  it("confines an explicit cwd to the PROJECT root, not the workspace", () => {
    mockGetById.mockReturnValue({ id: "proj_x", path: outside });
    const sub = path.join(outside, "pkg");
    fs.mkdirSync(sub, { recursive: true });
    // A cwd inside the project is fine…
    expect(resolveConfinedCwd({ projectId: "proj_x", cwd: sub, workspace })).toEqual({ cwd: sub });
    // …but a cwd inside the *workspace* (not the project) is refused.
    const r = resolveConfinedCwd({ projectId: "proj_x", cwd: workspace, workspace });
    expect("error" in r && r.error).toMatch(/must be within project proj_x/);
  });

  it("refuses a registered project whose path no longer exists", () => {
    mockGetById.mockReturnValue({ id: "proj_gone", path: path.join(outside, "deleted") });
    const r = resolveConfinedCwd({ projectId: "proj_gone", workspace });
    expect("error" in r && r.error).toMatch(/no longer exists/);
  });
});

describe("resolveConfinedCwd — allowExternalCwd (auto-register external projects)", () => {
  it("refuses an external cwd when allowExternalCwd is false (default)", () => {
    const r = resolveConfinedCwd({ cwd: outside, workspace });
    expect("error" in r && r.error).toMatch(/must be within the workspace/);
  });

  it("auto-registers an external cwd when allowExternalCwd is true", () => {
    mockImportProject.mockReturnValue({ id: "proj_auto", path: outside });

    const r = resolveConfinedCwd({ cwd: outside, workspace, allowExternalCwd: true });

    // Debug: log the actual result if it's an error
    if ("error" in r) {
      console.log("Unexpected error:", r.error);
    }

    expect("cwd" in r).toBe(true);
    if ("cwd" in r) {
      expect(r.cwd).toBe(outside);
    }
    expect(mockImportProject).toHaveBeenCalledWith(outside);
  });

  it("refuses to auto-register a non-existent path", () => {
    const ghost = path.join(outside, "does-not-exist");
    const r = resolveConfinedCwd({ cwd: ghost, workspace, allowExternalCwd: true });
    expect("error" in r && r.error).toMatch(/non-existent external path/);
  });

  it("refuses to auto-register a file (not a directory)", () => {
    const file = path.join(outside, "file.txt");
    fs.writeFileSync(file, "test");
    const r = resolveConfinedCwd({ cwd: file, workspace, allowExternalCwd: true });
    expect("error" in r && r.error).toMatch(/not a directory/);
  });

  it("refuses to auto-register sensitive system directories", () => {
    // Test a few sensitive paths (assuming tests don't run as root with write access to /)
    const sensitive = ["/", "/etc", "/bin"];
    for (const dir of sensitive) {
      if (fs.existsSync(dir)) {
        const r = resolveConfinedCwd({ cwd: dir, workspace, allowExternalCwd: true });
        if ("cwd" in r) {
          console.log(`UNEXPECTED SUCCESS for ${dir}: got cwd=${r.cwd}`);
        }
        expect("error" in r).toBe(true);
        if ("error" in r) {
          expect(r.error).toMatch(/sensitive directory/);
        }
      }
    }
  });

  it("refuses a directory NESTED inside a sensitive system dir (not just an exact match)", () => {
    // The exact-match sensitive tests above only exercise `candidate === sensitive`.
    // A path *inside* a sensitive root (e.g. /etc/ssl under /etc) must also be refused —
    // that's the `candidate.startsWith(sensitive + sep)` branch of isSensitivePath.
    const candidates = ["/etc/ssl", "/etc/pam.d", "/usr/lib/dtrace", "/etc/cron.d"];
    let tested = 0;
    for (const dir of candidates) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      tested++;
      const r = resolveConfinedCwd({ cwd: dir, workspace, allowExternalCwd: true });
      expect("error" in r).toBe(true);
      if ("error" in r) expect(r.error).toMatch(/sensitive directory/);
    }
    // Guard against a vacuous pass: at least one nested sensitive dir must exist to test.
    expect(tested).toBeGreaterThan(0);
    // importProject must never be reached for a sensitive path.
    expect(mockImportProject).not.toHaveBeenCalled();
  });

  it("returns a failed-to-register error when importProject throws", () => {
    // The external cwd passes every safety check (exists, is a dir, not sensitive),
    // so auto-registration is attempted — but the registry write itself fails.
    // The catch branch must surface a confinement error, not throw.
    mockImportProject.mockImplementation(() => {
      throw new Error("disk full");
    });
    const r = resolveConfinedCwd({ cwd: outside, workspace, allowExternalCwd: true });
    expect("error" in r).toBe(true);
    if ("error" in r) {
      expect(r.error).toMatch(/failed to register external cwd/);
      expect(r.error).toMatch(/disk full/);
    }
    expect(mockImportProject).toHaveBeenCalledWith(outside);
  });

  it("does NOT auto-register when a projectId is explicitly provided (strict projectId mode)", () => {
    // When a projectId is given, the confinement root is that project's path.
    // An external cwd should still be rejected even with allowExternalCwd=true,
    // because the user explicitly scoped to a projectId.
    mockGetById.mockReturnValue({ id: "proj_x", path: workspace });
    const r = resolveConfinedCwd({ cwd: outside, projectId: "proj_x", workspace, allowExternalCwd: true });
    expect("error" in r && r.error).toMatch(/must be within project proj_x/);
  });
});
