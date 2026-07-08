// Tests the ARRAY-result branch of the mcp_tool action in executeAction
// (service.ts ~line 430). Several orchestrator handlers (list_profiles,
// list_skills, list_agents, …) return a bare ARRAY rather than an object.
//
// The success path guards that case with `!Array.isArray(result)` before it
// probes `result.error`, so an array is never mistaken for an error envelope
// and is passed through verbatim under `data`. The sibling
// service-mcp-tool-action-routing suite only covers the OBJECT success/error
// shapes — the array branch was previously unexercised.
//
// Fully deterministic: handleOrchestratorCommand is stubbed, so no real agent,
// orchestrator, network, or Claude is touched.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as workspaceContext from "@zana-ai/contracts";
import * as core from "@zana-ai/core";
import * as schedulerService from "@zana-ai/work/src/scheduling/service.ts";

const agents: any = (core as any).agents;

describe("scheduler service — mcp_tool action array result", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-svc-mcptool-array-"));
    mkdirSync(join(tmpRoot, ".zana"), { recursive: true });
    workspaceContext.init(tmpRoot);
    try { (core as any).project.workspaceContext.init(tmpRoot); } catch {}
    schedulerService.stopAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    schedulerService.stopAll();
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  it("passes a bare array result through under `data` as success (no error mis-detection)", async () => {
    // A handler like list_profiles returns an array, not an object — and an
    // array has no `.error`, so it must NOT be lifted to status='error'.
    const profiles = [
      { id: "p1", role: "architect" },
      { id: "p2", role: "coder" },
    ];
    const spy = vi
      .spyOn(agents.manager, "handleOrchestratorCommand")
      .mockResolvedValue(profiles as any);

    const created = schedulerService.createSchedule({
      name: "mcp-array",
      every: "5m",
      action: { type: "mcp_tool", toolName: "zana_list_profiles", toolArgs: {} } as any,
      enabled: false,
    });
    expect((created as any).error).toBeUndefined();

    const r = await schedulerService.triggerSchedule((created as any).id);

    expect((r as any).ok).toBe(true);
    expect((r as any).result.status).toBe("success");
    // The raw array survives verbatim under `data` — not coerced or flagged.
    expect(Array.isArray((r as any).result.data)).toBe(true);
    expect((r as any).result.data).toEqual(profiles);
    expect((r as any).result.error).toBeUndefined();

    // Routing still happened under the reserved `_action` key.
    expect(spy).toHaveBeenCalledTimes(1);
    const [payload] = spy.mock.calls[0];
    expect(payload._action).toBe("list_profiles");
  });
});
