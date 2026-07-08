// Tests the SUCCESS path of the mcp_tool action in executeAction
// (service.ts ~line 405-435), which the existing service-mcp-tool-action suite
// does not cover — it only drives the two error returns (missing/invalid
// toolName).
//
// The behavior under test is the fix from commit 4628d5d: the orchestrator
// command is routed under the RESERVED `_action` key
//   handleOrchestratorCommand({ _action: <toolName w/o zana_ prefix>, ...toolArgs })
// precisely so a tool arg literally named `action` (e.g. a scheduled
// zana_schedule_create whose own payload carries an `action`) cannot clobber the
// routing command. Without `_action`, spreading toolArgs would overwrite the
// dispatch key and misroute the call.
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

describe("scheduler service — mcp_tool action success routing", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "zana-svc-mcptool-route-"));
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

  it("routes under reserved `_action` so a toolArg named `action` cannot clobber the command", async () => {
    const spy = vi
      .spyOn(agents.manager, "handleOrchestratorCommand")
      .mockResolvedValue({ ok: true, id: "sched-created" } as any);

    const created = schedulerService.createSchedule({
      name: "mcp-route",
      every: "5m",
      action: {
        type: "mcp_tool",
        toolName: "zana_schedule_create",
        // A tool arg literally named `action` — the exact clobber the `_action`
        // routing key defends against.
        toolArgs: { action: { type: "command", argv: ["echo", "hi"] }, name: "nested" },
      } as any,
      enabled: false,
    });
    expect((created as any).error).toBeUndefined();

    const r = await schedulerService.triggerSchedule((created as any).id);

    // Success path nests the raw orchestrator result under `data`.
    expect((r as any).ok).toBe(true);
    expect((r as any).result.status).toBe("success");
    expect((r as any).result.data).toEqual({ ok: true, id: "sched-created" });

    // The orchestrator received the stripped tool name under `_action`, and the
    // `action` toolArg passed through WITHOUT overwriting the routing key.
    expect(spy).toHaveBeenCalledTimes(1);
    const [payload] = spy.mock.calls[0];
    expect(payload._action).toBe("schedule_create");
    expect(payload.action).toEqual({ type: "command", argv: ["echo", "hi"] });
    expect(payload.name).toBe("nested");
  });

  it("lifts an orchestrator error result to status='error' while preserving raw under `data`", async () => {
    vi.spyOn(agents.manager, "handleOrchestratorCommand").mockResolvedValue({
      error: "no such schedule",
    } as any);

    const created = schedulerService.createSchedule({
      name: "mcp-route-err",
      every: "5m",
      action: { type: "mcp_tool", toolName: "zana_schedule_trigger", toolArgs: {} } as any,
      enabled: false,
    });

    const r = await schedulerService.triggerSchedule((created as any).id);
    expect((r as any).ok).toBe(true);
    expect((r as any).result.status).toBe("error");
    expect((r as any).result.error).toBe("no such schedule");
    expect((r as any).result.data).toEqual({ error: "no such schedule" });
  });
});
