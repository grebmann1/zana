// Unit tests for the zana_ticket_list handler in registrations/tickets.ts.
//
// The handler is the only non-trivial logic in the file: it maps the raw
// ticket objects returned by callCore into a smaller public shape and derives
// `commentCount` from the `comments` array.  All other handlers are thin
// callCore passthroughs, so this is the highest-value target.
//
// Strategy: inject a fake callCore — no daemon, no network, no file I/O.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { tickets } from "../../src/registrations/tickets.ts";

// ─── helpers ────────────────────────────────────────────────────────────────

type Handler = (args: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

function getHandler(name: string): Handler {
  return (tickets.handlers as Record<string, Handler>)[name];
}

/** Build a fake callCore that returns `value` regardless of which op is called. */
function fakeCallCore(value: unknown) {
  return (_op: string, _args: unknown) => Promise.resolve(value);
}

/** Minimal raw ticket shape as returned by the core — includes extra fields. */
function rawTicket(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "t-1",
    title: "Fix the thing",
    status: "backlog",
    priority: "medium",
    assigneeId: null,
    assigneeName: null,
    sprintId: null,
    labels: [],
    type: "feature",
    reviewPhase: null,
    reworkCount: 0,
    blockedBy: [],
    comments: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    internalField: "should not appear",
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_create
//
// Not a pure passthrough: it forwards the caller's fields verbatim but also
// stamps `createdBy` from ZANA_TERMINAL_ID (default "agent"). The env stamp is
// the behavior worth pinning — a refactor must not drop it or change the
// default, since core attributes the ticket's origin to this value.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_create handler", () => {
  const handler = getHandler("zana_ticket_create");

  let savedTerminalId: string | undefined;
  beforeEach(() => {
    savedTerminalId = process.env.ZANA_TERMINAL_ID;
  });
  afterEach(() => {
    if (savedTerminalId === undefined) delete process.env.ZANA_TERMINAL_ID;
    else process.env.ZANA_TERMINAL_ID = savedTerminalId;
  });

  it("forwards all ticket fields and stamps createdBy from ZANA_TERMINAL_ID", async () => {
    process.env.ZANA_TERMINAL_ID = "term-99";
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true, ticket: { id: "t-new" } });
    };

    await handler(
      {
        title: "Add feature",
        description: "the details",
        priority: "high",
        labels: ["bug", "urgent"],
        blockedBy: ["t-1"],
        sprintId: "s-1",
        parentId: "epic-1",
      },
      { callCore },
    );

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_create");
    expect((captured[0] as any).args).toEqual({
      title: "Add feature",
      description: "the details",
      priority: "high",
      labels: ["bug", "urgent"],
      blockedBy: ["t-1"],
      sprintId: "s-1",
      parentId: "epic-1",
      createdBy: "term-99",
    });
  });

  it("defaults createdBy to 'agent' when ZANA_TERMINAL_ID is unset", async () => {
    delete process.env.ZANA_TERMINAL_ID;
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler({ title: "Minimal" }, { callCore });

    expect((captured[0] as any).args).toMatchObject({
      title: "Minimal",
      createdBy: "agent",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_list
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_list handler", () => {
  const handler = getHandler("zana_ticket_list");

  it("passes status/sprintId/assigneeId/label filters through to callCore", async () => {
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve([]);
    };

    await handler(
      { status: "in-progress", sprintId: "s1", assigneeId: "a1", label: "bug" },
      { callCore },
    );

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_list");
    expect((captured[0] as any).args).toMatchObject({
      status: "in-progress",
      sprintId: "s1",
      assigneeId: "a1",
      label: "bug",
    });
  });

  it("returns non-array callCore responses unchanged (e.g. error objects)", async () => {
    const errorResponse = { error: "not found" };
    const result = await handler({}, { callCore: fakeCallCore(errorResponse) });
    expect(result).toBe(errorResponse);
  });

  it("maps an array of tickets to the public summary shape", async () => {
    const raw = rawTicket({ id: "t-42", title: "My ticket", status: "review", reworkCount: 1 });
    const [mapped] = (await handler({}, { callCore: fakeCallCore([raw]) })) as any[];

    expect(mapped).toMatchObject({
      id: "t-42",
      title: "My ticket",
      status: "review",
      priority: "medium",
      reworkCount: 1,
    });
  });

  it("strips private fields not present in the public summary shape", async () => {
    const raw = rawTicket();
    const [mapped] = (await handler({}, { callCore: fakeCallCore([raw]) })) as any[];
    expect(mapped).not.toHaveProperty("internalField");
  });

  it("derives commentCount from comments.length when comments is an array", async () => {
    const raw = rawTicket({ comments: ["c1", "c2", "c3"] });
    const [mapped] = (await handler({}, { callCore: fakeCallCore([raw]) })) as any[];
    expect(mapped.commentCount).toBe(3);
  });

  it("sets commentCount to 0 when comments is absent", async () => {
    const { comments: _omit, ...rawNoComments } = rawTicket() as any;
    const [mapped] = (await handler({}, { callCore: fakeCallCore([rawNoComments]) })) as any[];
    expect(mapped.commentCount).toBe(0);
  });

  it("sets commentCount to 0 when comments is null (non-array)", async () => {
    const raw = rawTicket({ comments: null });
    const [mapped] = (await handler({}, { callCore: fakeCallCore([raw]) })) as any[];
    expect(mapped.commentCount).toBe(0);
  });

  it("handles empty ticket list returning an empty array", async () => {
    const result = await handler({}, { callCore: fakeCallCore([]) });
    expect(result).toEqual([]);
  });

  it("maps multiple tickets independently", async () => {
    const raws = [
      rawTicket({ id: "t-1", comments: ["x"] }),
      rawTicket({ id: "t-2", comments: [] }),
    ];
    const mapped = (await handler({}, { callCore: fakeCallCore(raws) })) as any[];
    expect(mapped).toHaveLength(2);
    expect(mapped[0].commentCount).toBe(1);
    expect(mapped[1].commentCount).toBe(0);
  });

  it("emits exactly the public summary key set (no field silently dropped or leaked)", async () => {
    // Pin the whole contract, not a subset: a regression that drops a surfaced
    // field (reviewPhase, type, assigneeProfileId, blockedBy, …) or that leaks a
    // new private field must fail here. toMatchObject cannot catch either.
    const raw = rawTicket({ assigneeProfileId: "architect", closedAt: null, resultSummary: null });
    const [mapped] = (await handler({}, { callCore: fakeCallCore([raw]) })) as any[];

    expect(Object.keys(mapped).sort()).toEqual(
      [
        "assigneeId",
        "assigneeName",
        "assigneeProfileId",
        "blockedBy",
        "closedAt",
        "commentCount",
        "createdAt",
        "description",
        "id",
        "labels",
        "priority",
        "resultSummary",
        "reviewPhase",
        "reworkCount",
        "sprintId",
        "status",
        "title",
        "type",
        "updatedAt",
      ].sort(),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_complete
//
// Not a thin passthrough: it slims the core's full result down to
// { ok, ticketId, status, closedAt } and applies fallbacks when the core omits
// fields. Those defaults are the behavior worth pinning.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_complete handler", () => {
  const handler = getHandler("zana_ticket_complete");

  it("forwards ticketId/resultSummary/evidence to the ticket_complete op", async () => {
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true, ticket: { id: "t-1" } });
    };
    const evidence = { branch: "main", testResult: "10 passed" };

    await handler({ ticketId: "t-1", resultSummary: "did it", evidence }, { callCore });

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_complete");
    expect((captured[0] as any).args).toMatchObject({
      ticketId: "t-1",
      resultSummary: "did it",
      evidence,
    });
  });

  it("slims the core result to ok/ticketId/status/closedAt only", async () => {
    const fullTicket = {
      id: "t-9",
      status: "done",
      closedAt: "2026-01-02T00:00:00Z",
      description: "huge",
      comments: ["a", "b"],
      audit: [{ x: 1 }],
    };
    const result = (await handler(
      { ticketId: "t-9", resultSummary: "done" },
      { callCore: fakeCallCore({ ok: true, ticket: fullTicket }) },
    )) as Record<string, unknown>;

    expect(result).toEqual({
      ok: true,
      ticketId: "t-9",
      status: "done",
      closedAt: "2026-01-02T00:00:00Z",
    });
  });

  it("defaults ok=true, status='done', closedAt=null and echoes args.ticketId when the core omits the ticket", async () => {
    const result = (await handler(
      { ticketId: "t-7", resultSummary: "done" },
      { callCore: fakeCallCore({}) },
    )) as Record<string, unknown>;

    expect(result).toEqual({
      ok: true,
      ticketId: "t-7",
      status: "done",
      closedAt: null,
    });
  });

  it("preserves an explicit ok:false from the core", async () => {
    const result = (await handler(
      { ticketId: "t-3", resultSummary: "nope" },
      { callCore: fakeCallCore({ ok: false }) },
    )) as Record<string, unknown>;

    expect(result.ok).toBe(false);
    expect(result.ticketId).toBe("t-3");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_children
//
// Not a thin passthrough: it slims each raw child ticket down to a fixed
// public shape ({id,title,status,priority,assigneeId,parentId}) and drops
// every other field, but only when the core returns an array. A non-array
// result (e.g. an error envelope) is passed through untouched. Both branches
// are the behavior worth pinning.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_children handler", () => {
  const handler = getHandler("zana_ticket_children");

  it("forwards ticketId to the ticket_children op", async () => {
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve([]);
    };

    await handler({ ticketId: "epic-1" }, { callCore });

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_children");
    expect((captured[0] as any).args).toEqual({ ticketId: "epic-1" });
  });

  it("slims each child to the public shape and drops extra fields", async () => {
    const children = [
      rawTicket({ id: "c-1", parentId: "epic-1", internalField: "secret" }),
      rawTicket({ id: "c-2", parentId: "epic-1", title: "Second", status: "done", priority: "high" }),
    ];
    const result = (await handler(
      { ticketId: "epic-1" },
      { callCore: fakeCallCore(children) },
    )) as Array<Record<string, unknown>>;

    expect(result).toEqual([
      { id: "c-1", title: "Fix the thing", status: "backlog", priority: "medium", assigneeId: null, parentId: "epic-1" },
      { id: "c-2", title: "Second", status: "done", priority: "high", assigneeId: null, parentId: "epic-1" },
    ]);
    // Extra raw fields must not leak through.
    expect(result[0]).not.toHaveProperty("internalField");
    expect(result[0]).not.toHaveProperty("comments");
  });

  it("passes a non-array core result through untouched", async () => {
    const errorEnvelope = { ok: false, error: "not an epic" };
    const result = await handler(
      { ticketId: "t-1" },
      { callCore: fakeCallCore(errorEnvelope) },
    );

    expect(result).toEqual(errorEnvelope);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_list_ready
//
// Not a thin passthrough: it forwards only sprintId to the ticket_list_ready op
// and slims each ready ticket down to the dispatch-summary shape
// ({id,title,status,priority,sprintId,blockedBy,createdAt}), dropping every
// other field — but only when the core returns an array. A non-array result is
// passed through untouched. Both branches are the behavior worth pinning.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_list_ready handler", () => {
  const handler = getHandler("zana_ticket_list_ready");

  it("forwards only sprintId to the ticket_list_ready op", async () => {
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve([]);
    };

    await handler({ sprintId: "s-9" }, { callCore });

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_list_ready");
    expect((captured[0] as any).args).toEqual({ sprintId: "s-9" });
  });

  it("slims each ready ticket to the dispatch-summary shape and drops extra fields", async () => {
    const ready = [
      rawTicket({ id: "r-1", sprintId: "s-1", blockedBy: ["b-1"], internalField: "secret" }),
      rawTicket({ id: "r-2", title: "Second", status: "rework", priority: "high", createdAt: "2026-02-02T00:00:00Z" }),
    ];
    const result = (await handler(
      { sprintId: "s-1" },
      { callCore: fakeCallCore(ready) },
    )) as Array<Record<string, unknown>>;

    expect(result).toEqual([
      { id: "r-1", title: "Fix the thing", status: "backlog", priority: "medium", sprintId: "s-1", blockedBy: ["b-1"], createdAt: "2026-01-01T00:00:00Z" },
      { id: "r-2", title: "Second", status: "rework", priority: "high", sprintId: null, blockedBy: [], createdAt: "2026-02-02T00:00:00Z" },
    ]);
    // Fields not in the summary shape must not leak through.
    expect(result[0]).not.toHaveProperty("internalField");
    expect(result[0]).not.toHaveProperty("comments");
    expect(result[0]).not.toHaveProperty("assigneeId");
  });

  it("passes a non-array core result through untouched", async () => {
    const errorEnvelope = { ok: false, error: "no sprint" };
    const result = await handler({}, { callCore: fakeCallCore(errorEnvelope) });
    expect(result).toEqual(errorEnvelope);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_comment
//
// Not a thin passthrough: it forwards ticketId/body verbatim but stamps the
// comment's authorship from TWO independent env vars — authorId from
// ZANA_TERMINAL_ID (default "agent") and authorName from ZANA_AGENT_NAME
// (default "Agent"). The comment audit trail attributes authorship to these,
// so a refactor must not drop either stamp, cross the two env keys, or change
// their defaults. Pin both the set and the unset (default) rungs.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_comment handler", () => {
  const handler = getHandler("zana_ticket_comment");

  const ENV_KEYS = ["ZANA_AGENT_NAME", "ZANA_TERMINAL_ID"] as const;
  let saved: Record<string, string | undefined>;

  const restore = () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };

  function setup(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]])) as Record<string, string | undefined>;
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, env);
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };
    return { captured, callCore };
  }

  it("forwards ticketId/body and stamps authorId/authorName from distinct env vars (with defaults when unset)", async () => {
    // Rung 1 — both env vars set: pins that the two stamps are not crossed
    // (authorId←ZANA_TERMINAL_ID, authorName←ZANA_AGENT_NAME), which is the
    // invariant a refactor is most likely to break.
    const set = setup({ ZANA_TERMINAL_ID: "term-7", ZANA_AGENT_NAME: "worker-4" });
    try {
      await handler({ ticketId: "t-1", body: "looks good" }, { callCore: set.callCore });
      expect(set.captured).toHaveLength(1);
      expect((set.captured[0] as any).op).toBe("ticket_comment");
      expect((set.captured[0] as any).args).toEqual({
        ticketId: "t-1",
        body: "looks good",
        authorId: "term-7",
        authorName: "worker-4",
      });
    } finally {
      restore();
    }

    // Rung 2 — env unset: both stamps fall back to their distinct literal
    // defaults ("agent" / "Agent"), never undefined.
    const unset = setup({});
    try {
      await handler({ ticketId: "t-2", body: "wip note" }, { callCore: unset.callCore });
      expect((unset.captured[0] as any).args).toEqual({
        ticketId: "t-2",
        body: "wip note",
        authorId: "agent",
        authorName: "Agent",
      });
    } finally {
      restore();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_assign — thin passthrough to the ticket_assign core op
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_assign handler", () => {
  const handler = getHandler("zana_ticket_assign");

  it("forwards ticketId/profileId/assigneeName to the ticket_assign op and stamps assignedBy", async () => {
    const prev = process.env.ZANA_TERMINAL_ID;
    process.env.ZANA_TERMINAL_ID = "term-42";
    try {
      const captured: unknown[] = [];
      const callCore = (op: string, args: unknown) => {
        captured.push({ op, args });
        return Promise.resolve({ ok: true });
      };

      await handler(
        { ticketId: "t-1", profileId: "architect", assigneeName: "The Architect" },
        { callCore },
      );

      expect(captured).toHaveLength(1);
      expect((captured[0] as any).op).toBe("ticket_assign");
      expect((captured[0] as any).args).toEqual({
        ticketId: "t-1",
        profileId: "architect",
        assigneeName: "The Architect",
        assignedBy: "term-42",
      });
    } finally {
      if (prev === undefined) delete process.env.ZANA_TERMINAL_ID;
      else process.env.ZANA_TERMINAL_ID = prev;
    }
  });

  it("passes an unassign call (no profileId/assigneeName) through to core", async () => {
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler({ ticketId: "t-9" }, { callCore });

    expect((captured[0] as any).op).toBe("ticket_assign");
    expect((captured[0] as any).args).toMatchObject({
      ticketId: "t-9",
      profileId: undefined,
      assigneeName: undefined,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_verdict
//
// Not a thin passthrough: `profileLabel` is a three-step env fallback chain —
// ZANA_PROFILE_ID, then ZANA_AGENT_NAME, then the literal "reviewer". A reviewer
// spawned by the automation pipeline has ZANA_PROFILE_ID set; a bare agent does
// not, and an unconfigured process must still record a sensible label rather
// than undefined. Pin all three rungs so a refactor can't quietly reorder them.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_verdict handler", () => {
  const handler = getHandler("zana_ticket_verdict");

  // Snapshot + restore the env vars the fallback chain reads, so tests are
  // order-independent and don't leak into the rest of the suite.
  const ENV_KEYS = ["ZANA_PROFILE_ID", "ZANA_AGENT_NAME", "ZANA_TERMINAL_ID"] as const;
  let saved: Record<string, string | undefined>;

  const restore = () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };

  function runVerdict(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]])) as Record<string, string | undefined>;
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, env);
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };
    return { captured, promise: handler({ ticketId: "t-1", verdict: "FAIL", reason: "broken" }, { callCore }) };
  }

  it("forwards verdict/reason and prefers ZANA_PROFILE_ID for profileLabel", async () => {
    const { captured, promise } = runVerdict({ ZANA_PROFILE_ID: "architect", ZANA_AGENT_NAME: "worker-4", ZANA_TERMINAL_ID: "term-1" });
    try {
      await promise;
      expect((captured[0] as any).op).toBe("ticket_verdict");
      expect((captured[0] as any).args).toMatchObject({
        ticketId: "t-1",
        verdict: "FAIL",
        reason: "broken",
        reportedBy: "term-1",
        profileLabel: "architect",
      });
    } finally {
      restore();
    }
  });

  it("falls back to ZANA_AGENT_NAME when ZANA_PROFILE_ID is unset", async () => {
    const { captured, promise } = runVerdict({ ZANA_AGENT_NAME: "worker-4" });
    try {
      await promise;
      expect((captured[0] as any).args.profileLabel).toBe("worker-4");
    } finally {
      restore();
    }
  });

  it("falls back to the literal 'reviewer' when no env label is set", async () => {
    const { captured, promise } = runVerdict({});
    try {
      await promise;
      expect((captured[0] as any).args.profileLabel).toBe("reviewer");
    } finally {
      restore();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_update
//
// Not a thin passthrough: it forwards the caller's progress/plan/status/review
// fields verbatim AND stamps the acting agent's identity — agentId from
// ZANA_TERMINAL_ID (default "agent") and agentName from ZANA_AGENT_NAME
// (default "Agent"). Critically it forwards `workRef` untouched: the workflow
// contract makes this the single most important field for a reviewer to find
// work on a non-HEAD branch/worktree, so a refactor must not drop it or the
// env stamps.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_update handler", () => {
  const handler = getHandler("zana_ticket_update");

  const ENV_KEYS = ["ZANA_AGENT_NAME", "ZANA_TERMINAL_ID"] as const;
  let saved: Record<string, string | undefined>;

  const restore = () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };

  function setup(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]])) as Record<string, string | undefined>;
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, env);
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };
    return { captured, callCore };
  }

  it("forwards all update fields (including workRef) and stamps env identity", async () => {
    const { captured, callCore } = setup({ ZANA_TERMINAL_ID: "term-7", ZANA_AGENT_NAME: "worker-4" });
    try {
      const workRef = { branch: "feature/x", commitRange: "main..feature/x", worktree: "/wt/x" };
      await handler(
        {
          ticketId: "t-1",
          status: "review",
          reviewPhase: "architecture",
          progress: "done implementing",
          planification: "step 1, step 2",
          resultSummary: "shipped",
          filesChanged: ["a.ts", "b.ts"],
          workRef,
        },
        { callCore },
      );

      expect(captured).toHaveLength(1);
      expect((captured[0] as any).op).toBe("ticket_update");
      expect((captured[0] as any).args).toEqual({
        ticketId: "t-1",
        status: "review",
        reviewPhase: "architecture",
        progress: "done implementing",
        planification: "step 1, step 2",
        resultSummary: "shipped",
        filesChanged: ["a.ts", "b.ts"],
        workRef,
        agentId: "term-7",
        agentName: "worker-4",
      });
    } finally {
      restore();
    }
  });

  it("defaults agentId to 'agent' and agentName to 'Agent' when env is unset", async () => {
    const { captured, callCore } = setup({});
    try {
      await handler({ ticketId: "t-2", progress: "wip" }, { callCore });
      expect((captured[0] as any).args).toMatchObject({
        ticketId: "t-2",
        progress: "wip",
        agentId: "agent",
        agentName: "Agent",
      });
      // Omitted optional fields are forwarded as undefined, not dropped.
      expect((captured[0] as any).args).toHaveProperty("workRef", undefined);
    } finally {
      restore();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_claim
//
// Not a thin passthrough: it resolves the acting agent's identity via an
// env/arg fallback chain before calling core. agentName prefers the explicit
// arg over ZANA_AGENT_NAME (default "Agent"); agentId comes from
// ZANA_TERMINAL_ID (default "agent"); profileId is ZANA_PROFILE_ID or null.
// A refactor must not quietly reorder these rungs or drop the null default —
// core relies on profileId being explicitly null (not undefined) when unset.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_claim handler", () => {
  const handler = getHandler("zana_ticket_claim");

  const ENV_KEYS = ["ZANA_PROFILE_ID", "ZANA_AGENT_NAME", "ZANA_TERMINAL_ID"] as const;
  let saved: Record<string, string | undefined>;

  const restore = () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };

  function setup(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]])) as Record<string, string | undefined>;
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, env);
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };
    return { captured, callCore };
  }

  it("prefers the explicit agentName arg over ZANA_AGENT_NAME and stamps env identity", async () => {
    const { captured, callCore } = setup({
      ZANA_TERMINAL_ID: "term-7",
      ZANA_AGENT_NAME: "env-name",
      ZANA_PROFILE_ID: "architect",
    });
    try {
      await handler({ ticketId: "t-1", agentName: "worker-4" }, { callCore });
      expect((captured[0] as any).op).toBe("ticket_claim");
      expect((captured[0] as any).args).toEqual({
        ticketId: "t-1",
        agentId: "term-7",
        agentName: "worker-4",
        profileId: "architect",
      });
    } finally {
      restore();
    }
  });

  it("falls back to ZANA_AGENT_NAME when no agentName arg is given", async () => {
    const { captured, callCore } = setup({ ZANA_TERMINAL_ID: "term-7", ZANA_AGENT_NAME: "env-name" });
    try {
      await handler({ ticketId: "t-2" }, { callCore });
      expect((captured[0] as any).args.agentName).toBe("env-name");
    } finally {
      restore();
    }
  });

  it("defaults agentId to 'agent', agentName to 'Agent', and profileId to null when env is unset", async () => {
    const { captured, callCore } = setup({});
    try {
      await handler({ ticketId: "t-3" }, { callCore });
      expect((captured[0] as any).args).toEqual({
        ticketId: "t-3",
        agentId: "agent",
        agentName: "Agent",
        profileId: null,
      });
    } finally {
      restore();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_claim_next
//
// The dependency-aware dispatcher. Like zana_ticket_claim it resolves the
// acting agent's identity via the SAME env/arg fallback chain — agentName
// prefers the explicit arg over ZANA_AGENT_NAME (default "Agent"); agentId is
// ZANA_TERMINAL_ID (default "agent"); profileId is ZANA_PROFILE_ID or null —
// but takes no ticketId and instead forwards an optional sprintId to scope the
// search. A refactor must not reorder the rungs, drop the null default, or lose
// the sprintId passthrough (which narrows dispatch to one sprint).
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_claim_next handler", () => {
  const handler = getHandler("zana_ticket_claim_next");

  const ENV_KEYS = ["ZANA_PROFILE_ID", "ZANA_AGENT_NAME", "ZANA_TERMINAL_ID"] as const;
  let saved: Record<string, string | undefined>;

  const restore = () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };

  function setup(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]])) as Record<string, string | undefined>;
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, env);
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };
    return { captured, callCore };
  }

  it("prefers the explicit agentName arg, stamps env identity, and forwards sprintId", async () => {
    const { captured, callCore } = setup({
      ZANA_TERMINAL_ID: "term-7",
      ZANA_AGENT_NAME: "env-name",
      ZANA_PROFILE_ID: "architect",
    });
    try {
      await handler({ agentName: "worker-4", sprintId: "s-1" }, { callCore });
      expect((captured[0] as any).op).toBe("ticket_claim_next");
      expect((captured[0] as any).args).toEqual({
        agentId: "term-7",
        agentName: "worker-4",
        profileId: "architect",
        sprintId: "s-1",
      });
    } finally {
      restore();
    }
  });

  it("falls back to ZANA_AGENT_NAME when no agentName arg is given", async () => {
    const { captured, callCore } = setup({ ZANA_TERMINAL_ID: "term-7", ZANA_AGENT_NAME: "env-name" });
    try {
      await handler({}, { callCore });
      expect((captured[0] as any).args.agentName).toBe("env-name");
    } finally {
      restore();
    }
  });

  it("defaults agentId to 'agent', agentName to 'Agent', profileId to null, and passes sprintId through as undefined when env/args are unset", async () => {
    const { captured, callCore } = setup({});
    try {
      await handler({}, { callCore });
      expect((captured[0] as any).args).toEqual({
        agentId: "agent",
        agentName: "Agent",
        profileId: null,
        sprintId: undefined,
      });
    } finally {
      restore();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_request_human
//
// Not a thin passthrough: it forwards reason/kind to the ticket_request_human
// core op AND stamps `requestedBy` from ZANA_TERMINAL_ID (default "agent") so
// the human-checkpoint alert is attributed to the acting agent. The env stamp
// and its default are the behavior worth pinning — a refactor must not drop the
// stamp or change the default, and `kind` must be forwarded verbatim (core
// treats absent kind as the "decision" default) rather than being coerced here.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_request_human handler", () => {
  const handler = getHandler("zana_ticket_request_human");

  let savedTerminalId: string | undefined;
  beforeEach(() => {
    savedTerminalId = process.env.ZANA_TERMINAL_ID;
  });
  afterEach(() => {
    if (savedTerminalId === undefined) delete process.env.ZANA_TERMINAL_ID;
    else process.env.ZANA_TERMINAL_ID = savedTerminalId;
  });

  it("forwards ticketId/reason/kind and stamps requestedBy from ZANA_TERMINAL_ID", async () => {
    process.env.ZANA_TERMINAL_ID = "term-55";
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler(
      { ticketId: "t-1", reason: "needs approval", kind: "approval" },
      { callCore },
    );

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_request_human");
    expect((captured[0] as any).args).toEqual({
      ticketId: "t-1",
      reason: "needs approval",
      kind: "approval",
      requestedBy: "term-55",
    });
  });

  it("defaults requestedBy to 'agent' and forwards an absent kind as undefined", async () => {
    delete process.env.ZANA_TERMINAL_ID;
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler({ ticketId: "t-2", reason: "which approach?" }, { callCore });

    expect((captured[0] as any).args).toEqual({
      ticketId: "t-2",
      reason: "which approach?",
      kind: undefined,
      requestedBy: "agent",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_resolve_human
//
// The sibling of request_human: it clears a human checkpoint. Not a pure
// passthrough — it stamps `resolvedBy` from ZANA_TERMINAL_ID (default "agent")
// so the audit trail records who released the gate. The resolution (approve →
// re-queue, reject → cancel, release → clear only) must reach core verbatim.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_resolve_human handler", () => {
  const handler = getHandler("zana_ticket_resolve_human");

  let savedTerminalId: string | undefined;
  beforeEach(() => {
    savedTerminalId = process.env.ZANA_TERMINAL_ID;
  });
  afterEach(() => {
    if (savedTerminalId === undefined) delete process.env.ZANA_TERMINAL_ID;
    else process.env.ZANA_TERMINAL_ID = savedTerminalId;
  });

  it("forwards ticketId/resolution/note and stamps resolvedBy from ZANA_TERMINAL_ID", async () => {
    process.env.ZANA_TERMINAL_ID = "term-77";
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler(
      { ticketId: "t-1", resolution: "approve", note: "looks good" },
      { callCore },
    );

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_resolve_human");
    expect((captured[0] as any).args).toEqual({
      ticketId: "t-1",
      resolution: "approve",
      note: "looks good",
      resolvedBy: "term-77",
    });
  });

  it("defaults resolvedBy to 'agent' and forwards an absent resolution/note as undefined", async () => {
    delete process.env.ZANA_TERMINAL_ID;
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler({ ticketId: "t-2" }, { callCore });

    expect((captured[0] as any).args).toEqual({
      ticketId: "t-2",
      resolution: undefined,
      note: undefined,
      resolvedBy: "agent",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_update_status
//
// Not a pure passthrough: it forwards ticketId/status but also stamps
// `updatedBy` from ZANA_TERMINAL_ID (default "agent"). That env stamp is who
// core credits the state-machine transition to, so a refactor must not drop it
// or change the default. It must NOT leak any other env-derived identity
// fields (unlike zana_ticket_update, which also stamps agentName).
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_update_status handler", () => {
  const handler = getHandler("zana_ticket_update_status");

  let savedTerminalId: string | undefined;
  beforeEach(() => {
    savedTerminalId = process.env.ZANA_TERMINAL_ID;
  });
  afterEach(() => {
    if (savedTerminalId === undefined) delete process.env.ZANA_TERMINAL_ID;
    else process.env.ZANA_TERMINAL_ID = savedTerminalId;
  });

  it("forwards ticketId/status to the ticket_update_status op and stamps updatedBy from ZANA_TERMINAL_ID", async () => {
    process.env.ZANA_TERMINAL_ID = "term-42";
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler({ ticketId: "t-7", status: "review" }, { callCore });

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_update_status");
    expect((captured[0] as any).args).toEqual({
      ticketId: "t-7",
      status: "review",
      updatedBy: "term-42",
    });
  });

  it("defaults updatedBy to 'agent' when ZANA_TERMINAL_ID is unset", async () => {
    delete process.env.ZANA_TERMINAL_ID;
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler({ ticketId: "t-8", status: "blocked" }, { callCore });

    expect((captured[0] as any).args).toEqual({
      ticketId: "t-8",
      status: "blocked",
      updatedBy: "agent",
    });
  });

  it("returns the core result unchanged (thin passthrough of the transition outcome)", async () => {
    const coreResult = { ok: false, error: "illegal transition backlog→done" };
    const result = await handler(
      { ticketId: "t-9", status: "done" },
      { callCore: fakeCallCore(coreResult) },
    );

    expect(result).toBe(coreResult);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_edit
//
// Like create/update_status, this is not a bare passthrough: it forwards the
// editable fields verbatim and stamps `updatedBy` from ZANA_TERMINAL_ID. The
// env stamp is the behavior worth pinning — core attributes the edit's origin
// to this value, so a refactor must not drop it or change the default. It must
// also forward parentId even when passed as an empty string (the detach-to-top
// signal), which a naive `if (args.parentId)` guard would silently swallow.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_edit handler", () => {
  const handler = getHandler("zana_ticket_edit");

  let savedTerminalId: string | undefined;
  beforeEach(() => {
    savedTerminalId = process.env.ZANA_TERMINAL_ID;
  });
  afterEach(() => {
    if (savedTerminalId === undefined) delete process.env.ZANA_TERMINAL_ID;
    else process.env.ZANA_TERMINAL_ID = savedTerminalId;
  });

  it("forwards all editable fields and stamps updatedBy from ZANA_TERMINAL_ID", async () => {
    process.env.ZANA_TERMINAL_ID = "term-77";
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler(
      {
        ticketId: "t-5",
        title: "New title",
        description: "New description",
        priority: "critical",
        labels: ["a", "b"],
        blockedBy: ["t-1", "t-2"],
        type: "bug",
        sprintId: "s-2",
        parentId: "epic-3",
      },
      { callCore },
    );

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_edit");
    expect((captured[0] as any).args).toEqual({
      ticketId: "t-5",
      title: "New title",
      description: "New description",
      priority: "critical",
      labels: ["a", "b"],
      blockedBy: ["t-1", "t-2"],
      type: "bug",
      sprintId: "s-2",
      parentId: "epic-3",
      updatedBy: "term-77",
    });
  });

  it("defaults updatedBy to 'agent' when ZANA_TERMINAL_ID is unset", async () => {
    delete process.env.ZANA_TERMINAL_ID;
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler({ ticketId: "t-6", title: "Only a title" }, { callCore });

    expect((captured[0] as any).op).toBe("ticket_edit");
    expect((captured[0] as any).args).toMatchObject({
      ticketId: "t-6",
      title: "Only a title",
      updatedBy: "agent",
    });
  });

  it("forwards an empty-string parentId verbatim (the detach-to-top signal)", async () => {
    process.env.ZANA_TERMINAL_ID = "term-77";
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler({ ticketId: "t-7", parentId: "" }, { callCore });

    expect((captured[0] as any).args).toMatchObject({
      ticketId: "t-7",
      parentId: "",
      updatedBy: "term-77",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_delete
//
// Destructive passthrough. The behavior worth pinning is that it forwards the
// `cascade` flag to core verbatim: `cascade` controls whether an epic's
// children are deleted too, so a refactor that drops or coerces it would
// silently orphan (or over-delete) child tickets. It must NOT invent a default.
// ─────────────────────────────────────────────────────────────────────────────

describe("zana_ticket_delete handler", () => {
  const handler = getHandler("zana_ticket_delete");

  it("forwards ticketId and cascade=true to the ticket_delete op", async () => {
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    const result = await handler({ ticketId: "epic-1", cascade: true }, { callCore });

    expect(captured).toHaveLength(1);
    expect((captured[0] as any).op).toBe("ticket_delete");
    expect((captured[0] as any).args).toEqual({ ticketId: "epic-1", cascade: true });
    expect(result).toEqual({ ok: true });
  });

  it("passes cascade through unchanged (undefined when omitted — no invented default)", async () => {
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await handler({ ticketId: "t-9" }, { callCore });

    expect((captured[0] as any).args).toEqual({ ticketId: "t-9", cascade: undefined });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// zana_ticket_get / zana_ticket_add_to_sprint / zana_ticket_timeline
//
// Read/link passthroughs. Each forwards exactly the caller's ids under a fixed
// op name and returns the core result verbatim. The invariant worth pinning is
// that they do NOT stamp any env-derived identity (unlike the write handlers) —
// these are read/link ops, so leaking a `requestedBy`/`updatedBy` would be a
// regression — and that they carry only the documented ids, nothing extra.
// ─────────────────────────────────────────────────────────────────────────────

describe("read/link passthrough handlers", () => {
  // Set an env identity that MUST NOT leak into these read/link ops.
  let savedTerminalId: string | undefined;
  beforeEach(() => {
    savedTerminalId = process.env.ZANA_TERMINAL_ID;
    process.env.ZANA_TERMINAL_ID = "term-should-not-leak";
  });
  afterEach(() => {
    if (savedTerminalId === undefined) delete process.env.ZANA_TERMINAL_ID;
    else process.env.ZANA_TERMINAL_ID = savedTerminalId;
  });

  it("zana_ticket_get forwards only ticketId and returns the core result verbatim", async () => {
    const fullTicket = { id: "t-1", title: "x", audit: [{}], comments: ["c"] };
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve(fullTicket);
    };

    const result = await getHandler("zana_ticket_get")({ ticketId: "t-1" }, { callCore });

    expect((captured[0] as any).op).toBe("ticket_get");
    expect((captured[0] as any).args).toEqual({ ticketId: "t-1" });
    expect(result).toBe(fullTicket); // no slimming — full record returned
  });

  it("zana_ticket_add_to_sprint forwards ticketId+sprintId with no env identity leak", async () => {
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve({ ok: true });
    };

    await getHandler("zana_ticket_add_to_sprint")({ ticketId: "t-2", sprintId: "s-3" }, { callCore });

    expect((captured[0] as any).op).toBe("ticket_add_to_sprint");
    expect((captured[0] as any).args).toEqual({ ticketId: "t-2", sprintId: "s-3" });
  });

  it("zana_ticket_timeline forwards only ticketId with no env identity leak", async () => {
    const timeline = { stages: [], reworkBounces: 0, totalMs: 0 };
    const captured: unknown[] = [];
    const callCore = (op: string, args: unknown) => {
      captured.push({ op, args });
      return Promise.resolve(timeline);
    };

    const result = await getHandler("zana_ticket_timeline")({ ticketId: "t-4" }, { callCore });

    expect((captured[0] as any).op).toBe("ticket_timeline");
    expect((captured[0] as any).args).toEqual({ ticketId: "t-4" });
    expect(result).toBe(timeline);
  });
});
