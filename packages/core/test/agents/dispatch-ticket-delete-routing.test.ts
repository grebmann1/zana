/**
 * Unit tests for agents/dispatch.ts — the `ticket_delete` routing branch.
 *
 * Unlike the other ticket actions this one is NOT a thin passthrough: dispatch
 * (dispatch.ts:307-330) owns real logic that the ticket service does not —
 *   1. a child-guard: refuse to delete a ticket that has children unless
 *      `cascade:true` is passed, returning { ok:false, error } and touching
 *      nothing;
 *   2. a depth-first cascade: descendants are deleted before their parents so
 *      no ticket is orphaned mid-cascade, accumulating the deleted ids.
 * None of this was covered. This pins both the guard and the deletion order.
 *
 * A controllable ticket service is injected via the lazyRequire("@zana-ai/work")
 * mock, exactly as the sibling ticket routing tests do; the other statically
 * imported/required deps are stubbed so no real lifecycle/swarm/work loads.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockGetChildren, mockDeleteTicket } = vi.hoisted(() => ({
  mockGetChildren: vi.fn(),
  mockDeleteTicket: vi.fn(),
}));

vi.mock("@zana-ai/contracts", () => ({
  lazyRequire: (arg: any) => {
    if (arg === "@zana-ai/work") {
      return {
        tickets: {
          service: {
            getChildren: mockGetChildren,
            deleteTicket: mockDeleteTicket,
          },
        },
      };
    }
    return new Proxy({}, { get: () => vi.fn(() => ({})) });
  },
}));

vi.mock("@zana-ai/core/src/agents/lifecycle.ts", () => ({
  listAgents: vi.fn(() => []),
  getAgent: vi.fn(),
  killAgent: vi.fn(),
  checkSystemResources: vi.fn(() => null),
  recordSpawnOverload: vi.fn(),
  clearSpawnOverloadStreak: vi.fn(),
  getSpawnThrottleStreakLimit: vi.fn(() => 5),
  getMaxConcurrentAgents: vi.fn(() => 10),
  spawnHeadlessAgent: vi.fn(),
}));

vi.mock("@zana-ai/core/src/agents/profile-store.ts", () => ({
  getProfile: vi.fn(),
  listProfiles: vi.fn(() => []),
  saveProfile: vi.fn(),
  deleteProfile: vi.fn(),
}));

vi.mock("@zana-ai/core/src/agents/team-runtime.ts", () => ({}));

vi.mock("@zana-ai/swarm", () => ({ router: {}, events: {}, spawner: {} }));

import { handleOrchestratorCommand } from "@zana-ai/core/src/agents/dispatch.ts";

function call(action: string, params: Record<string, any> = {}) {
  return handleOrchestratorCommand({ action, ...params }, null);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("handleOrchestratorCommand — ticket_delete", () => {
  it("deletes a childless ticket and returns { ok:true, deleted:[id] }", async () => {
    mockGetChildren.mockReturnValue([]);
    mockDeleteTicket.mockReturnValue(true);

    const result = await call("ticket_delete", { ticketId: "T-1" });

    expect(result).toEqual({ ok: true, deleted: ["T-1"] });
    expect(mockDeleteTicket).toHaveBeenCalledTimes(1);
    expect(mockDeleteTicket).toHaveBeenCalledWith("T-1");
  });

  it("refuses to delete a ticket with children when cascade is not set", async () => {
    mockGetChildren.mockReturnValue([{ id: "C-1" }, { id: "C-2" }]);
    mockDeleteTicket.mockReturnValue(true);

    const result = (await call("ticket_delete", { ticketId: "T-epic" })) as any;

    expect(result.ok).toBe(false);
    expect(result.error).toContain("2 child");
    // Nothing must be deleted when the guard trips.
    expect(mockDeleteTicket).not.toHaveBeenCalled();
  });

  it("cascade-deletes descendants depth-first, parents after their children", async () => {
    // Tree: T-root → [T-a → [T-a1], T-b]
    const children: Record<string, Array<{ id: string }>> = {
      "T-root": [{ id: "T-a" }, { id: "T-b" }],
      "T-a": [{ id: "T-a1" }],
      "T-a1": [],
      "T-b": [],
    };
    mockGetChildren.mockImplementation((id: string) => children[id] ?? []);
    mockDeleteTicket.mockReturnValue(true);

    const result = (await call("ticket_delete", { ticketId: "T-root", cascade: true })) as any;

    expect(result.ok).toBe(true);
    // Depth-first: a1 before a; both a-subtree and b before root.
    expect(result.deleted).toEqual(["T-a1", "T-a", "T-b", "T-root"]);
    expect(mockDeleteTicket.mock.calls.map((c) => c[0])).toEqual([
      "T-a1",
      "T-a",
      "T-b",
      "T-root",
    ]);
  });

  it("terminates on a corrupt parentId cycle instead of stack-overflowing", async () => {
    // Seed a corrupt loop the API would reject but that can exist on disk
    // (the DB has no FK on parentId — see the work package's
    // service-parent-cycle-preexisting-loop.test.ts). Without the `visited`
    // guard the post-order cascade recurses forever (A's child B, B's child A,
    // neither deleted yet) and blows the stack, taking down the daemon.
    const children: Record<string, Array<{ id: string }>> = {
      "T-a": [{ id: "T-b" }],
      "T-b": [{ id: "T-a" }],
    };
    mockGetChildren.mockImplementation((id: string) => children[id] ?? []);
    mockDeleteTicket.mockReturnValue(true);

    const result = (await call("ticket_delete", { ticketId: "T-a", cascade: true })) as any;

    // The key guarantee: it RETURNS (no RangeError / stack overflow) and the
    // traversal is bounded — every id in the loop is visited a bounded number
    // of times, so the call count can't blow up. Both nodes get deleted.
    expect(result.ok).toBe(true);
    const calls = mockDeleteTicket.mock.calls.map((c) => c[0]);
    expect(new Set(calls)).toEqual(new Set(["T-a", "T-b"]));
    // Bounded: the `visited` guard caps recursion, so far fewer calls than an
    // unguarded loop (which would be unbounded). A loose ceiling proves it.
    expect(calls.length).toBeLessThanOrEqual(3);
  });
});
