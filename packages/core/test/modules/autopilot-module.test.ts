// Tests for packages/core/modules/autopilot/index.js
//
// Covers:
//   - init() returns the 4-method API and logs "autopilot module ready"
//   - setGoal() stores a goal and emits autopilot:goal_started
//   - getGoal() returns a goal by id; null for unknown ids
//   - getGoal() returns a snapshot (mutations don't affect stored state)
//   - listGoals() returns all goals; filters by status
//   - cancelGoal() transitions a running goal to cancelled, emits autopilot:goal_failed
//   - cancelGoal() errors for unknown id or an already-finished goal
//
// No real agents are spawned.  @zana-ai/core is mocked so runGoal's background
// loop pauses on its first waitForAgent() call (never terminates), leaving the
// synchronous state under our control throughout each test.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as path from "node:path";

const MODULE_PATH = path.resolve(__dirname, "../../modules/autopilot/index.js");

// ── Stub @zana-ai/core via require.cache (NOT vi.mock) ──────────────────────────
// autopilot/index.js is a hand-written CJS module plugin loaded below through a
// raw require(MODULE_PATH); inside runGoal it does
// require("@zana-ai/core").agents.{manager,profileStore}. That is Node's own
// require, which vi.mock (a vitest ESM-transform hook) does NOT intercept — a
// vi.mock("@zana-ai/core") here is dead code, and the REAL agent manager runs and
// spawns real `claude` processes (observed: ~19 spawned in a single run). Locally
// `claude` is on PATH so the spawn silently succeeds and the tests pass; on a
// runner without `claude` the spawn emits `spawn claude ENOENT`, that rejection
// escapes the parked runGoal loop unhandled, and the whole suite fails even though
// every assertion passed.
//
// The reliable interception point is Node's module cache: overwrite the resolved
// @zana-ai/core cache entry with our stub before the module requires it, and
// restore the original afterward. The stub supplies a profile so getProfile()
// succeeds (avoiding the synchronous "evaluator profile not found" short-circuit
// that would flip goal.status to "failed" before setGoal() returns) and a manager
// whose getAgent() always returns null, so waitForAgent parks on its setTimeout
// and never advances during the test — and never spawns anything real.
const CORE_ID = require.resolve("@zana-ai/core");

function installCoreStub() {
  const prev = require.cache[CORE_ID];
  const stubExports = {
    agents: {
      manager: {
        spawnHeadlessAgent: vi.fn().mockReturnValue({ agentId: "mock-agent-001" }),
        getAgent: vi.fn().mockReturnValue(null),
        killAgent: vi.fn(),
      },
      profileStore: {
        getProfile: vi.fn().mockReturnValue({ id: "code-reviewer", name: "Code Reviewer" }),
      },
    },
  };
  require.cache[CORE_ID] = {
    id: CORE_ID,
    filename: CORE_ID,
    loaded: true,
    exports: stubExports,
  } as any;
  // Restorer: put the real module back (or drop the entry if it wasn't loaded yet),
  // so we never leave a stubbed core behind for other test files in this worker.
  return () => {
    if (prev) require.cache[CORE_ID] = prev;
    else delete require.cache[CORE_ID];
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Restorer for the active core stub, set by freshModule() and invoked in
// afterEach so the real @zana-ai/core is put back for subsequent test files.
let restoreCoreStub: (() => void) | null = null;

function freshModule() {
  // Stub core in the module cache BEFORE (re)loading the plugin, so its internal
  // require("@zana-ai/core") resolves to the stub rather than the real manager.
  restoreCoreStub?.();
  restoreCoreStub = installCoreStub();
  delete require.cache[require.resolve(MODULE_PATH)];
  return require(MODULE_PATH);
}

function teardownModule() {
  delete require.cache[require.resolve(MODULE_PATH)];
  restoreCoreStub?.();
  restoreCoreStub = null;
}

function makeCtx(cfg: Record<string, unknown> = {}) {
  const busEmits: { event: string; payload: unknown }[] = [];
  const logLines: string[] = [];
  const killAgentSpy = vi.fn();
  const ctx = {
    moduleId: "autopilot",
    bus: {
      emit: (event: string, payload: unknown) => busEmits.push({ event, payload }),
      on: () => () => {},
      query: () => [],
    },
    config: { maxIterations: 2, evaluatorProfile: "code-reviewer", ...cfg },
    logger: {
      info: (msg: string) => logLines.push(msg),
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    // Mirrors the loader-injected ctx.swarm.agents.kill seam from
    // packages/core/src/modules/loader.ts:180. cancelGoal calls this on the
    // in-flight agent.
    swarm: { agents: { kill: killAgentSpy } },
  };
  return { ctx, busEmits, logLines, killAgentSpy };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("autopilot module — init()", () => {
  afterEach(() => {
    teardownModule();
  });

  it("returns the 4-method API", async () => {
    const mod = freshModule();
    const { ctx } = makeCtx();
    const api = await mod.init(ctx);
    expect(typeof api.setGoal).toBe("function");
    expect(typeof api.getGoal).toBe("function");
    expect(typeof api.listGoals).toBe("function");
    expect(typeof api.cancelGoal).toBe("function");
  });

  it('logs "autopilot module ready"', async () => {
    const mod = freshModule();
    const { ctx, logLines } = makeCtx();
    await mod.init(ctx);
    expect(logLines.some((m) => m.includes("autopilot module ready"))).toBe(true);
  });
});

describe("autopilot module — goal lifecycle", () => {
  let api: any;
  let busEmits: { event: string; payload: any }[];
  let killAgentSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    // Fake timers make runGoal's background loop park deterministically on its
    // first `await new Promise(r => setTimeout(r, 2000))` inside waitForAgent —
    // exactly the "never advances during the test" behavior this file's header
    // describes. With REAL timers that loop actually fires every 2s (getAgent()
    // returns null → waitForAgent returns after each tick → the loop advances),
    // leaking real background timers that saturate the event loop under full-
    // suite parallel load and flakily time out these otherwise-instant tests.
    vi.useFakeTimers();
    const mod = freshModule();
    const built = makeCtx();
    busEmits = built.busEmits;
    killAgentSpy = built.killAgentSpy;
    api = await mod.init(built.ctx);
  });

  afterEach(() => {
    vi.useRealTimers();
    teardownModule();
  });

  // ── setGoal ──────────────────────────────────────────────────────────────

  it("setGoal() returns {goalId, status:'running'}", async () => {
    const result = await api.setGoal({ title: "Ship it", criteria: "Tests pass", steps: [] });
    expect(result.status).toBe("running");
    expect(typeof result.goalId).toBe("string");
    expect(result.goalId.length).toBeGreaterThan(0);
  });

  it("setGoal() emits autopilot:goal_started with goalId and title", async () => {
    const { goalId } = await api.setGoal({ title: "My Goal", criteria: "Done", steps: [] });
    const evt = busEmits.find((e) => e.event === "autopilot:goal_started");
    expect(evt).toBeDefined();
    expect(evt?.payload.goalId).toBe(goalId);
    expect(evt?.payload.title).toBe("My Goal");
  });

  it("each setGoal() call produces a unique goalId", async () => {
    const a = await api.setGoal({ title: "A", criteria: "a", steps: [] });
    const b = await api.setGoal({ title: "B", criteria: "b", steps: [] });
    expect(a.goalId).not.toBe(b.goalId);
  });

  // ── getGoal ──────────────────────────────────────────────────────────────

  it("getGoal() returns null for an unknown id", () => {
    expect(api.getGoal("does-not-exist")).toBeNull();
  });

  it("getGoal() returns goal data after setGoal", async () => {
    const { goalId } = await api.setGoal({ title: "Find bugs", criteria: "Zero errors", steps: [] });
    const goal = api.getGoal(goalId);
    expect(goal).not.toBeNull();
    expect(goal.id).toBe(goalId);
    expect(goal.title).toBe("Find bugs");
    expect(goal.status).toBe("running");
    // runGoal increments iteration synchronously before its first await,
    // so the counter is already ≥ 1 by the time setGoal() returns.
    expect(typeof goal.iteration).toBe("number");
  });

  it("getGoal() returns a snapshot — mutations do not affect stored state", async () => {
    const { goalId } = await api.setGoal({ title: "Snapshot test", criteria: "X", steps: [] });
    const snapshot = api.getGoal(goalId);
    snapshot.title = "MUTATED";
    expect(api.getGoal(goalId)?.title).toBe("Snapshot test");
  });

  // ── listGoals ────────────────────────────────────────────────────────────

  it("listGoals() returns an array (empty before any goals)", () => {
    expect(api.listGoals()).toEqual([]);
  });

  it("listGoals() returns all goals when no filter", async () => {
    await api.setGoal({ title: "G1", criteria: "C1", steps: [] });
    await api.setGoal({ title: "G2", criteria: "C2", steps: [] });
    expect(api.listGoals().length).toBe(2);
  });

  it("listGoals({status:'running'}) excludes cancelled goals", async () => {
    const { goalId } = await api.setGoal({ title: "G1", criteria: "C1", steps: [] });
    await api.setGoal({ title: "G2", criteria: "C2", steps: [] });
    api.cancelGoal(goalId);
    const running = api.listGoals({ status: "running" });
    expect(running.length).toBe(1);
    expect(running[0].title).toBe("G2");
  });

  it("listGoals({status:'cancelled'}) returns only cancelled goals", async () => {
    const { goalId } = await api.setGoal({ title: "Gone", criteria: "C", steps: [] });
    await api.setGoal({ title: "Still running", criteria: "C", steps: [] });
    api.cancelGoal(goalId);
    const cancelled = api.listGoals({ status: "cancelled" });
    expect(cancelled.length).toBe(1);
    expect(cancelled[0].id).toBe(goalId);
  });

  it("listGoals() entries include id, title, status, iteration, createdAt", async () => {
    await api.setGoal({ title: "Metadata check", criteria: "Y", steps: [] });
    const [entry] = api.listGoals();
    expect(typeof entry.id).toBe("string");
    expect(entry.title).toBe("Metadata check");
    expect(entry.status).toBe("running");
    expect(typeof entry.iteration).toBe("number");
    expect(typeof entry.createdAt).toBe("number");
  });

  // ── cancelGoal ───────────────────────────────────────────────────────────

  it("cancelGoal() returns {ok:true} for a running goal", async () => {
    const { goalId } = await api.setGoal({ title: "Cancel me", criteria: "C", steps: [] });
    expect(api.cancelGoal(goalId)).toEqual({ ok: true });
  });

  it("cancelGoal() sets goal status to 'cancelled'", async () => {
    const { goalId } = await api.setGoal({ title: "Will cancel", criteria: "C", steps: [] });
    api.cancelGoal(goalId);
    expect(api.getGoal(goalId)?.status).toBe("cancelled");
  });

  it("cancelGoal() emits autopilot:goal_failed with reason='cancelled'", async () => {
    const { goalId } = await api.setGoal({ title: "Fire", criteria: "C", steps: [] });
    api.cancelGoal(goalId);
    const evt = busEmits.find(
      (e) => e.event === "autopilot:goal_failed" && e.payload.goalId === goalId,
    );
    expect(evt).toBeDefined();
    expect(evt?.payload.reason).toBe("cancelled");
  });

  it("cancelGoal() returns {ok:false} for an unknown goalId", () => {
    const result = api.cancelGoal("phantom-id");
    expect(result.ok).toBe(false);
    expect(typeof result.error).toBe("string");
  });

  it("cancelGoal() returns {ok:false} when goal is already cancelled", async () => {
    const { goalId } = await api.setGoal({ title: "G", criteria: "C", steps: [] });
    api.cancelGoal(goalId);
    const second = api.cancelGoal(goalId);
    expect(second.ok).toBe(false);
    expect(second.error).toMatch(/cancelled/i);
  });

  it("cancelGoal() with an in-flight agent calls killAgent on goal.currentAgentId", async () => {
    // Plant a currentAgentId via the test seam (avoids fighting runGoal's
    // async timing) and verify cancelGoal actually invokes the
    // ctx-injected killAgent. The module captures ctx.swarm.agents.kill at
    // init() so the spy below is the real call target.
    killAgentSpy.mockClear();
    const { goalId } = await api.setGoal({ title: "With pretend in-flight", criteria: "C", steps: [] });
    expect(api._setGoalCurrentAgentForTest(goalId, "planted-agent-007")).toBe(true);

    api.cancelGoal(goalId);

    expect(killAgentSpy).toHaveBeenCalledWith("planted-agent-007");
    expect(killAgentSpy).toHaveBeenCalledTimes(1);
    expect(api.getGoal(goalId)?.status).toBe("cancelled");
    expect(api.getGoal(goalId)?.failureReason).toBe("cancelled by user");
  });

  it("cancelGoal() with no in-flight agent skips killAgent (guard works)", async () => {
    killAgentSpy.mockClear();
    const { goalId } = await api.setGoal({ title: "No in-flight", criteria: "C", steps: [] });
    // With steps:[], runGoal runs synchronously up to the evaluator spawn (its
    // first await is inside waitForAgent), so goal.currentAgentId IS set by the
    // time setGoal resolves. To exercise the guard's false branch deterministically,
    // clear it via the test seam rather than relying on runGoal not having spawned.
    expect(api._setGoalCurrentAgentForTest(goalId, null)).toBe(true);
    api.cancelGoal(goalId);

    expect(killAgentSpy).not.toHaveBeenCalled();
    expect(api.getGoal(goalId)?.status).toBe("cancelled");
  });
});
