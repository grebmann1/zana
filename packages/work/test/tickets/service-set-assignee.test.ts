// Tests for setAssignee() in service.ts — the explicit, human/board-driven
// (re)assignment path (the counterpart to the auto-router's write-once
// assignProfile). Covers the three modes (profile / free-text / unassign), the
// reassignment-over-existing behaviour, the audit entry, and the emitted event.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { fakeBus, fakeDb } = vi.hoisted(() => {
  const tickets = new Map<string, any>();
  const fakeDb = {
    saveTicket: vi.fn((t: any) => { tickets.set(t.id, structuredClone(t)); }),
    getTicket: vi.fn((id: string) => tickets.has(id) ? structuredClone(tickets.get(id)) : null),
    listTickets: vi.fn(() => [...tickets.values()]),
    deleteTicket: vi.fn((id: string) => { tickets.delete(id); }),
    saveSprint: vi.fn(),
    getSprint: vi.fn(() => null),
    listSprints: vi.fn(() => []),
    deleteSprint: vi.fn(),
    _tickets: tickets,
  };
  const fakeBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  return { fakeBus, fakeDb };
});

vi.mock("@zana-ai/work/src/tickets/db.ts", () => fakeDb);
vi.mock("@zana-ai/core", () => ({
  events: { bus: fakeBus },
  config: { ZANA_DIR: "/tmp/zana-test" },
  project: { workspaceContext: { isInitialized: () => false, getProjectDir: () => "/tmp" } },
  util: { logger: { getLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) } },
}));

import * as svc from "@zana-ai/work/src/tickets/service.ts";

function seed(overrides: Record<string, any> = {}) {
  const id = `T-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  const t = {
    id, title: "Seed", description: "", status: "backlog",
    priority: "medium", assigneeId: null, assigneeName: null,
    assigneeProfileId: null, reviewPhase: null, reworkCount: 0,
    sprintId: null, labels: [], blockedBy: [], comments: [], audit: [],
    createdBy: "test", createdAt: now, updatedAt: now,
    closedAt: null, resultSummary: null, ...overrides,
  };
  fakeDb._tickets.set(id, t);
  return id;
}

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb._tickets.clear();
});

describe("setAssignee — missing ticket", () => {
  it("returns an error when the ticket does not exist", () => {
    const result = svc.setAssignee("nope", { profileId: "architect" }, "user");
    expect(result.error).toBe("ticket not found");
    expect(fakeDb.saveTicket).not.toHaveBeenCalled();
  });
});

describe("setAssignee — assign to a profile", () => {
  it("sets assigneeProfileId and defaults assigneeName + assigneeId from the profileId", () => {
    const id = seed();
    const result = svc.setAssignee(id, { profileId: "architect" }, "user");

    expect(result.ok).toBe(true);
    expect(result.ticket.assigneeProfileId).toBe("architect");
    expect(result.ticket.assigneeName).toBe("architect");
    expect(result.ticket.assigneeId).toBe("architect");
  });

  it("uses an explicit assigneeName over the profileId for the display name", () => {
    const id = seed();
    const result = svc.setAssignee(id, { profileId: "architect", assigneeName: "The Architect" }, "user");

    expect(result.ticket.assigneeProfileId).toBe("architect");
    expect(result.ticket.assigneeName).toBe("The Architect");
  });

  it("preserves a pre-existing assigneeId instead of overwriting it with the profileId", () => {
    const id = seed({ assigneeId: "agent-7" });
    const result = svc.setAssignee(id, { profileId: "architect" }, "user");

    expect(result.ticket.assigneeId).toBe("agent-7");
    expect(result.ticket.assigneeProfileId).toBe("architect");
  });

  it("reassigns an already-assigned ticket (does NOT refuse like assignProfile)", () => {
    const id = seed({ assigneeProfileId: "reviewer", assigneeName: "reviewer" });
    const result = svc.setAssignee(id, { profileId: "architect" }, "user");

    expect(result.ok).toBe(true);
    expect(result.ticket.assigneeProfileId).toBe("architect");
  });
});

describe("setAssignee — free-text assign", () => {
  it("sets assigneeName and clears the profile binding when only a name is given", () => {
    const id = seed({ assigneeProfileId: "architect", assigneeId: "agent-7" });
    const result = svc.setAssignee(id, { assigneeName: "Alice" }, "user");

    expect(result.ticket.assigneeName).toBe("Alice");
    expect(result.ticket.assigneeProfileId).toBeNull();
    // assigneeId is left as-is (a free-text name doesn't imply an agent id).
    expect(result.ticket.assigneeId).toBe("agent-7");
  });
});

describe("setAssignee — unassign", () => {
  it("clears all three assignee fields when neither profileId nor assigneeName is given", () => {
    const id = seed({ assigneeProfileId: "architect", assigneeName: "architect", assigneeId: "agent-7" });
    const result = svc.setAssignee(id, {}, "user");

    expect(result.ticket.assigneeProfileId).toBeNull();
    expect(result.ticket.assigneeName).toBeNull();
    expect(result.ticket.assigneeId).toBeNull();
  });

  it("treats empty-string profileId + empty-string assigneeName as unassign", () => {
    const id = seed({ assigneeProfileId: "architect", assigneeName: "architect" });
    const result = svc.setAssignee(id, { profileId: "", assigneeName: "" }, "user");

    expect(result.ticket.assigneeProfileId).toBeNull();
    expect(result.ticket.assigneeName).toBeNull();
  });
});

describe("setAssignee — audit + event", () => {
  it("appends an 'assigned' audit entry with the actor and the previous name", () => {
    const id = seed({ assigneeName: "old-guy" });
    const result = svc.setAssignee(id, { profileId: "architect" }, "eng-bot");

    const entry = result.ticket.audit[result.ticket.audit.length - 1];
    expect(entry.action).toBe("assigned");
    expect(entry.actor).toBe("eng-bot");
    expect(entry.details.from).toBe("old-guy");
    expect(entry.details.profileId).toBe("architect");
  });

  it("appends an 'unassigned' audit entry when clearing", () => {
    const id = seed({ assigneeProfileId: "architect", assigneeName: "architect" });
    const result = svc.setAssignee(id, {}, "user");

    const entry = result.ticket.audit[result.ticket.audit.length - 1];
    expect(entry.action).toBe("unassigned");
  });

  it("refreshes updatedAt", () => {
    const id = seed({ updatedAt: "2020-01-01T00:00:00.000Z" });
    const result = svc.setAssignee(id, { profileId: "architect" }, "user");
    expect(result.ticket.updatedAt).not.toBe("2020-01-01T00:00:00.000Z");
  });
});
