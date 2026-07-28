// Unit tests for ZanaRuntime in agents/runtime.ts.
//
// ZanaRuntime is the "live handles" half of the AppState-vs-runtime split
// (herdr's PaneRuntime analog): it pairs a pure ZanaState with the
// non-serializable per-agent process handles. These tests exercise the layer
// WITHOUT spawning any real process — the "child" is just a sentinel object —
// proving the runtime layer stays correlated with pure state by agent id and
// never leaks handles into the serializable store.

import { describe, it, expect } from "vitest";
import { ZanaRuntime } from "@zana-ai/core/src/agents/runtime.ts";
import { ZanaState, type AgentRecord } from "@zana-ai/core/src/agents/state.ts";

const makeRecord = (id: string, overrides?: Partial<AgentRecord>): AgentRecord => ({
  id,
  profileId: "profile-1",
  profileName: "Test Profile",
  terminalId: `term-${id}`,
  mode: "headless",
  state: "active",
  model: "default",
  pid: null,
  spawnedAt: Date.now(),
  lastActivity: Date.now(),
  tokenCount: 0,
  lastAction: "Running",
  ...overrides,
});

describe("ZanaRuntime — construction", () => {
  it("creates a fresh empty state by default", () => {
    const runtime = new ZanaRuntime();
    expect(runtime.state).toBeInstanceOf(ZanaState);
    expect(runtime.listAgents()).toEqual([]);
  });

  it("wraps a provided ZanaState", () => {
    const state = new ZanaState([makeRecord("agent-1")]);
    const runtime = new ZanaRuntime(state);
    expect(runtime.state).toBe(state);
    expect(runtime.listAgents()).toHaveLength(1);
  });
});

describe("ZanaRuntime — pure-state passthroughs", () => {
  it("registerAgent stores the record and returns it", () => {
    const runtime = new ZanaRuntime();
    const record = makeRecord("agent-1");
    const returned = runtime.registerAgent(record);
    expect(returned).toBe(record);
    expect(runtime.getAgent("agent-1")).toEqual(record);
  });

  it("getAgent returns null for an unknown id", () => {
    const runtime = new ZanaRuntime();
    expect(runtime.getAgent("nope")).toBeNull();
  });

  it("listAgents reflects registered agents", () => {
    const runtime = new ZanaRuntime();
    runtime.registerAgent(makeRecord("agent-1"));
    runtime.registerAgent(makeRecord("agent-2"));
    expect(runtime.listAgents().map((r) => r.id).sort()).toEqual(["agent-1", "agent-2"]);
  });
});

describe("ZanaRuntime — live handle management", () => {
  it("stores and retrieves a child-process handle keyed by agent id", () => {
    const runtime = new ZanaRuntime();
    runtime.registerAgent(makeRecord("agent-1"));
    const child = { pid: 4242 }; // sentinel — no real process spawned
    runtime.setChildProcess("agent-1", child);
    expect(runtime.getChildProcess("agent-1")).toBe(child);
  });

  it("getChildProcess returns undefined when no handle is set", () => {
    const runtime = new ZanaRuntime();
    runtime.registerAgent(makeRecord("agent-1"));
    expect(runtime.getChildProcess("agent-1")).toBeUndefined();
  });

  it("setChildProcess overwrites an existing handle in place", () => {
    const runtime = new ZanaRuntime();
    const first = { pid: 1 };
    const second = { pid: 2 };
    runtime.setChildProcess("agent-1", first);
    runtime.setChildProcess("agent-1", second);
    expect(runtime.getChildProcess("agent-1")).toBe(second);
  });

  it("clearChildProcess drops the handle but keeps the pure record", () => {
    const runtime = new ZanaRuntime();
    runtime.registerAgent(makeRecord("agent-1"));
    runtime.setChildProcess("agent-1", { pid: 4242 });
    runtime.clearChildProcess("agent-1");
    expect(runtime.getChildProcess("agent-1")).toBeUndefined();
    expect(runtime.getAgent("agent-1")).not.toBeNull();
  });

  it("clearChildProcess is a no-op for an unknown agent", () => {
    const runtime = new ZanaRuntime();
    expect(() => runtime.clearChildProcess("ghost")).not.toThrow();
  });
});

describe("ZanaRuntime — delete drops state AND handles together", () => {
  it("deleteAgent removes the record and its child-process handle", () => {
    const runtime = new ZanaRuntime();
    runtime.registerAgent(makeRecord("agent-1"));
    runtime.setChildProcess("agent-1", { pid: 4242 });

    expect(runtime.deleteAgent("agent-1")).toBe(true);
    expect(runtime.getAgent("agent-1")).toBeNull();
    expect(runtime.getChildProcess("agent-1")).toBeUndefined();
  });

  it("deleteAgent returns false for an unknown agent", () => {
    const runtime = new ZanaRuntime();
    expect(runtime.deleteAgent("nope")).toBe(false);
  });
});

describe("ZanaRuntime — purity of the underlying state", () => {
  it("handles never leak into the serializable pure state", () => {
    const runtime = new ZanaRuntime();
    runtime.registerAgent(makeRecord("agent-1"));
    runtime.setChildProcess("agent-1", { pid: 4242, kill: () => {} });

    // The pure record must be JSON-round-trippable with no handle attached.
    const record = runtime.state.get("agent-1");
    expect(record).toBeDefined();
    expect((record as any).childProcess).toBeUndefined();

    const serialized = runtime.state.serialize();
    const roundTripped = JSON.parse(JSON.stringify(serialized));
    expect(roundTripped.agents["agent-1"].childProcess).toBeUndefined();
    expect(roundTripped.agents["agent-1"].id).toBe("agent-1");

    // Pure state still passes its own invariants after handle management.
    expect(() => runtime.state.assertInvariantsForTest()).not.toThrow();
  });
});
