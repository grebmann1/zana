// Covers the defensive `seen.has(cur)` break in wouldCreateParentCycle
// (service.ts ~L59): when the parent chain already contains a loop that does
// NOT involve the ticket being re-parented, the upward walk must terminate on
// its `seen` guard and report "no cycle" — rather than spinning forever on the
// corrupt data. The existing re-parent tests only exercise loops that include
// the ticket itself (the `cur === ticketId` → true path), never this branch.
//
// The corrupt loop is seeded directly into the fake db because the API guard
// (updateTicket) would refuse to create it in the first place.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { fakeDb } = vi.hoisted(() => {
  const tickets = new Map<string, any>();
  const fakeDb = {
    saveTicket: vi.fn((t: any) => { tickets.set(t.id, structuredClone(t)); }),
    getTicket: vi.fn((id: string) => tickets.has(id) ? structuredClone(tickets.get(id)) : null),
    listTickets: vi.fn(() => [...tickets.values()].map((t) => structuredClone(t))),
    deleteTicket: vi.fn((id: string) => { tickets.delete(id); }),
    saveSprint: vi.fn(),
    getSprint: vi.fn(() => null),
    listSprints: vi.fn(() => []),
    deleteSprint: vi.fn(),
    _tickets: tickets,
  };
  return { fakeDb };
});

vi.mock("@zana-ai/work/src/tickets/db.ts", () => fakeDb);

import * as svc from "@zana-ai/work/src/tickets/service.ts";

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb._tickets.clear();
});

describe("updateTicket — re-parent onto a pre-existing parent loop", () => {
  it("terminates and allows the move when the loop does not involve the ticket", () => {
    const a = svc.createTicket({ title: "a" }) as any;
    const b = svc.createTicket({ title: "b" }) as any;
    const c = svc.createTicket({ title: "c" }) as any;

    // Seed a corrupt loop b -> c -> b directly (the API would reject this).
    fakeDb._tickets.get(b.id).parentId = c.id;
    fakeDb._tickets.get(c.id).parentId = b.id;

    // Re-parenting a under b walks b -> c -> b; the `seen` guard breaks the
    // walk. `a` is never reached, so this is NOT a cycle for `a`.
    const res = svc.updateTicket(a.id, { parentId: b.id }, "tester") as any;

    expect(res.ok).toBe(true);
    expect(res.ticket.parentId).toBe(b.id);
  });
});
