// Focused coverage for the zana_ticket_list summary mapping in
// registrations/tickets.ts.
//
// The handler slims each raw core ticket into a fixed public summary shape
// (tickets.ts lines 324-344). The sibling suite (tickets.test.ts) exercises the
// commentCount derivation and the private-field stripping, but it never pins
// three fields the summary is specifically responsible for surfacing:
// `assigneeProfileId`, `closedAt`, and `resultSummary`. The shared `rawTicket`
// helper there does not even set them, so a refactor that dropped any one from
// the mapping would still pass the entire existing suite while silently hiding
// board/routing- and audit-relevant data from every list caller.
//
// This test pins those three fields flow through unchanged. It injects a fake
// callCore — no daemon, no network, no file I/O.

import { describe, it, expect } from "vitest";
import { tickets } from "../../src/registrations/tickets.ts";

type Handler = (args: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

const listHandler = (tickets.handlers as Record<string, Handler>).zana_ticket_list;

/** callCore stub that returns `value` regardless of the op requested. */
function fakeCallCore(value: unknown) {
  return () => Promise.resolve(value);
}

describe("zana_ticket_list — summary carries assigneeProfileId/closedAt/resultSummary", () => {
  it("maps assigneeProfileId, closedAt and resultSummary through unchanged", async () => {
    const raw = {
      id: "t-77",
      title: "Ship it",
      description: "the details",
      status: "done",
      priority: "high",
      assigneeId: "term-3",
      assigneeName: "worker-4",
      assigneeProfileId: "architect",
      sprintId: "s-1",
      labels: ["bug"],
      type: "bug",
      reviewPhase: "architecture",
      reworkCount: 2,
      blockedBy: [],
      comments: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      closedAt: "2026-01-03T00:00:00Z",
      resultSummary: "merged to main",
    };

    const [mapped] = (await listHandler({}, { callCore: fakeCallCore([raw]) })) as any[];

    // The three fields the existing suite never asserts survive the mapping.
    expect(mapped.assigneeProfileId).toBe("architect");
    expect(mapped.closedAt).toBe("2026-01-03T00:00:00Z");
    expect(mapped.resultSummary).toBe("merged to main");
  });

  it("preserves an undefined closedAt/resultSummary/assigneeProfileId for an open ticket (present as keys, not dropped)", async () => {
    // An open backlog ticket has no closedAt/resultSummary/assigneeProfileId.
    // The mapping reads them off the raw object, so they must surface as
    // `undefined` keys — pinning that the fields are always mapped, never
    // conditionally omitted (which would make the summary shape unstable).
    const raw = {
      id: "t-1",
      title: "Open work",
      status: "backlog",
      priority: "medium",
      comments: [],
    };

    const [mapped] = (await listHandler({}, { callCore: fakeCallCore([raw]) })) as any[];

    expect(mapped).toHaveProperty("assigneeProfileId", undefined);
    expect(mapped).toHaveProperty("closedAt", undefined);
    expect(mapped).toHaveProperty("resultSummary", undefined);
  });
});
