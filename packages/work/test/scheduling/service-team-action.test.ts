// Tests for the `team` branch of executeAction, which no existing scheduling
// test exercises (the other service-*.test.ts files cover command / mcp_tool /
// workflow / spawn-agent / unknown action types, but never `team`).
//
// validateSchedule only checks that action.type is one of the allowed strings
// (and "team" is allowed) — it does NOT inspect teamId. So a team action whose
// teamId names a non-existent team passes createSchedule() and reaches the
// `team` branch of executeAction at trigger time, where it can only resolve to
// an error: either teamManager.startTeam()'s first guard (teamStore.getTeam ===
// null) returns { ok: false, error: "team not found" }, or — under vitest's
// module loader, where the relative require("../teams/manager") from src does
// not resolve — the require throws and triggerSchedule's try/catch records it.
// Either way the invariant under test is environment-independent and fully
// deterministic (no real Claude, no subprocess, no spawn): the fire is recorded
// as an error result, triggerSchedule never throws, and no orchestrator agent
// is left tracked as inflight.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as schedulerService from "@zana-ai/work/src/scheduling/service.ts";

describe("scheduler service — team action in triggerSchedule", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-svc-team-"));
    mkdirSync(join(tmpRoot, ".zana"), { recursive: true });
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    schedulerService.stopAll();
  });

  afterEach(() => {
    schedulerService.stopAll();
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  it("team action for an unknown teamId records an error result (not a throw, no spawn)", async () => {
    // "team" passes schema validation; the unknown teamId can only surface as
    // an error inside executeAction's team branch (startTeam guard or, under the
    // test loader, an unresolved relative require) — never a successful spawn.
    const created = schedulerService.createSchedule({
      name: "team-missing",
      every: "5m",
      action: { type: "team", teamId: "does-not-exist", prompt: "go" } as any,
      enabled: false,
    });
    expect((created as any).error).toBeUndefined(); // schema accepts the team action

    const r = await schedulerService.triggerSchedule((created as any).id);
    expect((r as any).ok).toBe(true); // triggerSchedule resolves; it never throws
    expect((r as any).result.status).toBe("error");
    expect((r as any).result.error).toBeTruthy();
    expect((r as any).result.actionType).toBe("team");
    // The error is reflected in the persisted schedule status / run count.
    expect((r as any).schedule.status.lastRunResult).toMatch(/^error:/);
    expect((r as any).schedule.status.runCount).toBe(1);
    // A failing/non-spawning fire leaves no orchestrator agent tracked inflight,
    // and never returns a success orchestratorAgentId.
    expect((r as any).result.orchestratorAgentId).toBeUndefined();
    expect(schedulerService._getInflightAgentsForTest()).toHaveLength(0);
  });
});
