// Unit tests for events/hub.ts — EventHub sequence numbers, ring buffer,
// eventsAfter() filtering + honest gap reporting, and best-effort side-effects.

import { describe, it, expect, vi } from "vitest";
import { EventHub, eventHub, DEFAULT_CAPACITY } from "../../src/events/hub.ts";
import type { EventHubDeps } from "../../src/events/hub.ts";

// A hub with fully-stubbed side-effects so tests never touch the real bus or
// filesystem. `now` is deterministic.
function makeHub(overrides: EventHubDeps = {}) {
  const emitBus = vi.fn();
  const appendLog = vi.fn();
  let clock = 1000;
  const hub = new EventHub({
    emitBus,
    appendLog,
    now: () => clock,
    ...overrides,
  });
  return { hub, emitBus, appendLog, tick: () => { clock += 1; } };
}

describe("EventHub sequence numbers", () => {
  it("assigns strictly increasing, never-reused seq starting at 1", () => {
    const { hub } = makeHub();
    const a = hub.emit("t", { n: 1 });
    const b = hub.emit("t", { n: 2 });
    const c = hub.emit("t", { n: 3 });
    expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 3]);
  });

  it("keeps seq monotonic across many emits even after buffer eviction", () => {
    const { hub } = makeHub({ capacity: 4 });
    const seqs: number[] = [];
    for (let i = 0; i < 20; i++) seqs.push(hub.emit("t", i).seq);
    // strictly increasing, contiguous, never reused
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBe(seqs[i - 1] + 1);
    }
    expect(hub.latestSeq()).toBe(20);
  });

  it("latestSeq() is 0 before anything is emitted", () => {
    const { hub } = makeHub();
    expect(hub.latestSeq()).toBe(0);
    expect(hub.eventsAfter(0)).toEqual({
      events: [],
      latestSeq: 0,
      oldestSeq: null,
      gap: false,
    });
  });
});

describe("EventHub ring buffer overflow", () => {
  it("caps at the default 512 and drops the oldest", () => {
    const { hub } = makeHub();
    for (let i = 0; i < DEFAULT_CAPACITY + 50; i++) hub.emit("t", i);
    const snap = hub.snapshot();
    expect(snap).toHaveLength(DEFAULT_CAPACITY);
    // Oldest 50 (seq 1..50) dropped; buffer now holds seq 51..562.
    expect(snap[0].seq).toBe(51);
    expect(snap[snap.length - 1].seq).toBe(DEFAULT_CAPACITY + 50);
    expect(hub.latestSeq()).toBe(DEFAULT_CAPACITY + 50);
  });

  it("honours a custom capacity and evicts oldest-first", () => {
    const { hub } = makeHub({ capacity: 3 });
    hub.emit("t", "a");
    hub.emit("t", "b");
    hub.emit("t", "c");
    hub.emit("t", "d"); // evicts seq 1 ("a")
    const snap = hub.snapshot();
    expect(snap.map((e) => e.payload)).toEqual(["b", "c", "d"]);
    expect(snap.map((e) => e.seq)).toEqual([2, 3, 4]);
  });
});

describe("EventHub.eventsAfter filtering", () => {
  it("returns only events with seq strictly greater than the argument, in order", () => {
    const { hub } = makeHub();
    for (let i = 0; i < 5; i++) hub.emit("t", i); // seq 1..5
    const res = hub.eventsAfter(2);
    expect(res.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(res.gap).toBe(false);
    expect(res.latestSeq).toBe(5);
    expect(res.oldestSeq).toBe(1);
  });

  it("returns an empty list (no gap) when caller is already caught up", () => {
    const { hub } = makeHub();
    hub.emit("t", 1);
    hub.emit("t", 2);
    const res = hub.eventsAfter(2);
    expect(res.events).toEqual([]);
    expect(res.gap).toBe(false);
  });

  it("returns everything from seq 0", () => {
    const { hub } = makeHub();
    hub.emit("t", 1);
    hub.emit("t", 2);
    const res = hub.eventsAfter(0);
    expect(res.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(res.gap).toBe(false);
  });
});

describe("EventHub.eventsAfter older-than-buffer gap", () => {
  it("flags a gap when the requested seq predates the oldest buffered event", () => {
    const { hub } = makeHub({ capacity: 3 });
    for (let i = 0; i < 10; i++) hub.emit("t", i); // seq 1..10; buffer holds 8,9,10
    const res = hub.eventsAfter(2); // events 3..7 were dropped
    expect(res.oldestSeq).toBe(8);
    expect(res.gap).toBe(true);
    // Only what survives in the buffer is returned; the gap flag tells the
    // caller the list is incomplete.
    expect(res.events.map((e) => e.seq)).toEqual([8, 9, 10]);
  });

  it("does NOT flag a gap when the request lines up with the oldest retained event", () => {
    const { hub } = makeHub({ capacity: 3 });
    for (let i = 0; i < 10; i++) hub.emit("t", i); // buffer holds seq 8,9,10
    // Asking for events after seq 7 → next owed is 8, which is retained.
    const res = hub.eventsAfter(7);
    expect(res.gap).toBe(false);
    expect(res.events.map((e) => e.seq)).toEqual([8, 9, 10]);
  });
});

describe("EventHub side-effects (best-effort)", () => {
  it("fires the legacy bus and persists an NDJSON line for every emit", () => {
    const { hub, emitBus, appendLog } = makeHub();
    const ev = hub.emit("agent:statusChanged", { agentId: "a1" });
    expect(emitBus).toHaveBeenCalledWith("agent:statusChanged", { agentId: "a1" });
    expect(appendLog).toHaveBeenCalledWith(ev);
    expect(ev).toMatchObject({ seq: 1, type: "agent:statusChanged", payload: { agentId: "a1" } });
    expect(typeof ev.ts).toBe("number");
  });

  it("supports the positional emit(type, payload) form", () => {
    const { hub } = makeHub();
    const ev = hub.emit("t", { x: 1 });
    expect(ev.type).toBe("t");
    expect(ev.payload).toEqual({ x: 1 });
  });

  it("does not throw and still buffers when the legacy bus throws", () => {
    const emitBus = vi.fn(() => { throw new Error("listener blew up"); });
    const hub = new EventHub({ emitBus, appendLog: vi.fn() });
    expect(() => hub.emit("t", 1)).not.toThrow();
    expect(hub.latestSeq()).toBe(1);
    expect(hub.snapshot()).toHaveLength(1);
  });

  it("does not throw and still buffers when NDJSON persistence throws", () => {
    const appendLog = vi.fn(() => { throw new Error("disk full"); });
    const hub = new EventHub({ emitBus: vi.fn(), appendLog });
    expect(() => hub.emit("t", 1)).not.toThrow();
    expect(hub.latestSeq()).toBe(1);
    expect(hub.snapshot()).toHaveLength(1);
  });

  it("honours a caller-supplied timestamp", () => {
    const { hub } = makeHub();
    const ev = hub.emit({ type: "t", payload: null, ts: 42 });
    expect(ev.ts).toBe(42);
  });
});

describe("eventHub singleton", () => {
  it("is a shared EventHub instance", () => {
    expect(eventHub).toBeInstanceOf(EventHub);
  });
});
