// Focused test for the _listSprints COMBINED filter path in db.ts.
//
// db-list-sprints-filters.test.ts pins each single filter branch (teamId,
// daemonId) in isolation, and db.test.ts covers `status` alone. But nothing
// exercises all three WHERE clauses ANDed together — the sprint analogue of
// db-list-combined-filters.test.ts for tickets. This pins that a sprint is
// returned only when it matches teamId AND daemonId AND status, so a future
// refactor cannot silently drop or OR-together one of the clauses.
//
// Real SQLite, temp workspace (same bootstrap as db-list-sprints-filters).
// Each test file runs in its own vitest fork, so the module-level `_db`
// singleton is fresh.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as db from "@zana-ai/work/src/tickets/db.ts";

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zana-db-sprint-combined-"));
  fs.mkdirSync(path.join(tmpRoot, ".zana"), { recursive: true });
  workspaceContext.init(tmpRoot);
  try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
});

afterAll(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

let seq = 0;
function makeSprint(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: `S-${Date.now()}-${++seq}`,
    name: "Sprint",
    status: "planning",
    ticketIds: [] as string[],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("db — listSprints combined teamId + daemonId + status filter", () => {
  it("ANDs all three predicates, excluding sprints that match only some", () => {
    const team = `team-${++seq}`;
    const daemon = `daemon-${++seq}`;

    // Matches every predicate — the only row that should come back.
    const match = makeSprint({ teamId: team, daemonId: daemon, status: "active" });
    // Each of these differs in exactly one predicate and must be excluded.
    const wrongTeam = makeSprint({ teamId: `other-${++seq}`, daemonId: daemon, status: "active" });
    const wrongDaemon = makeSprint({ teamId: team, daemonId: `other-${++seq}`, status: "active" });
    const wrongStatus = makeSprint({ teamId: team, daemonId: daemon, status: "planning" });

    db.saveSprint(match);
    db.saveSprint(wrongTeam);
    db.saveSprint(wrongDaemon);
    db.saveSprint(wrongStatus);

    const ids = db
      .listSprints({ teamId: team, daemonId: daemon, status: "active" })
      .map((s: any) => s.id);

    expect(ids).toContain(match.id);
    expect(ids).not.toContain(wrongTeam.id);
    expect(ids).not.toContain(wrongDaemon.id);
    expect(ids).not.toContain(wrongStatus.id);
  });
});
