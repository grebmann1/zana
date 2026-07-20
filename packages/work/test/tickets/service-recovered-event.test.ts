// Tests for the bus emission of recoverStuckTicket() in service.ts.
//
// recoverStuckTicket is the PROMPT-path crash recovery (ADR 0011): when the
// watcher sees `agent:terminated reason=errored` for a spawn it owns it forces
// the stranded ticket to `blocked` and raises a human checkpoint. Its status /
// audit side-effects are pinned in service-timeline-checkpoint-recovery.test.ts,
// but nothing asserts that it EMITS `ticket:recovered` with the
// { ticketId, from, reason, recoveredBy } payload — the signal any downstream
// listener keys off — nor that the no-op / not-found guard paths stay silent.
// This file closes that producer-side observability gap.
//
// Determinism note: the service resolves its bus lazily via
// `require("@zana-ai/core").events.bus`, which a vi.mock("@zana-ai/core")
// factory does NOT intercept. Following service-status-changed-event.test.ts we
// subscribe to the REAL core bus singleton — the exact object `_bus()`
// resolves — and capture emits synchronously. Only the db layer is faked, so
// there is no real FS, network, or clock.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as core from "@zana-ai/core";

const { fakeDb } = vi.hoisted(() => {
  const tickets = new Map<string, any>();
  const fakeDb = {
    saveTicket: vi.fn((t: any) => { tickets.set(t.id, structuredClone(t)); }),
    getTicket: vi.fn((id: string) => tickets.has(id) ? structuredClone(tickets.get(id)) : null),
    listTickets: vi.fn(() => [...tickets.values()]),
    deleteTicket: vi.fn(),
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

const bus: any = (core as any).events.bus;

let captured: any[];
let handler: (p: any) => void;

function seed(overrides: Record<string, any> = {}) {
  const id = `T-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  fakeDb._tickets.set(id, {
    id, title: "Seed", description: "", status: "in-progress",
    priority: "medium", assigneeId: null, assigneeName: null,
    assigneeProfileId: null, reviewPhase: null, reworkCount: 0,
    sprintId: null, labels: [], blockedBy: [], comments: [], audit: [],
    createdBy: "test", createdAt: now, updatedAt: now,
    closedAt: null, resultSummary: null, ...overrides,
  });
  return id;
}

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb._tickets.clear();
  captured = [];
  handler = (p: any) => captured.push(p);
  bus.on("ticket:recovered", handler);
});

afterEach(() => {
  bus.off("ticket:recovered", handler);
});

describe("recoverStuckTicket — ticket:recovered emission", () => {
  it("emits exactly one event carrying from, reason and recoveredBy on an in-flight recovery", () => {
    const id = seed({ status: "in-progress" });
    const res = svc.recoverStuckTicket(id, "OOM killed the worker", "ticket-watcher") as any;

    expect(res.recovered).toBe(true);
    expect(captured).toEqual([
      { ticketId: id, from: "in-progress", reason: "OOM killed the worker", recoveredBy: "ticket-watcher" },
    ]);
  });

  it("defaults reason to null and recoveredBy to 'ticket-watcher' when omitted", () => {
    const id = seed({ status: "rework" });
    svc.recoverStuckTicket(id);

    expect(captured).toEqual([
      { ticketId: id, from: "rework", reason: null, recoveredBy: "ticket-watcher" },
    ]);
  });

  it("does not emit when the ticket is not in flight or does not exist", () => {
    svc.recoverStuckTicket("ghost", "x", "w");                 // ticket not found
    svc.recoverStuckTicket(seed({ status: "review" }), "x", "w"); // already moved on

    expect(captured).toHaveLength(0);
  });
});
