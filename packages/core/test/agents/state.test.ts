// Unit tests for ZanaState in agents/state.ts.
//
// Tests the pure state store, invariant assertions, and adversarial-state
// constructors. No real spawning, no PTY, no network — fully deterministic.

import { describe, it, expect } from "vitest";
import { ZanaState, type AgentRecord } from "@zana-ai/core/src/agents/state";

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

describe("ZanaState — basic operations", () => {
  it("constructs an empty state", () => {
    const state = new ZanaState();
    expect(state.list()).toEqual([]);
  });

  it("constructs with initial records array", () => {
    const records = [makeRecord("agent-1"), makeRecord("agent-2")];
    const state = new ZanaState(records);
    expect(state.list()).toHaveLength(2);
    expect(state.get("agent-1")).toEqual(records[0]);
    expect(state.get("agent-2")).toEqual(records[1]);
  });

  it("constructs with initial records map", () => {
    const records = new Map([
      ["agent-1", makeRecord("agent-1")],
      ["agent-2", makeRecord("agent-2")],
    ]);
    const state = new ZanaState(records);
    expect(state.list()).toHaveLength(2);
    expect(state.has("agent-1")).toBe(true);
    expect(state.has("agent-2")).toBe(true);
  });

  it("get returns undefined for unknown id", () => {
    const state = new ZanaState();
    expect(state.get("unknown")).toBeUndefined();
  });

  it("set adds a record", () => {
    const state = new ZanaState();
    const record = makeRecord("agent-1");
    state.set("agent-1", record);
    expect(state.get("agent-1")).toEqual(record);
  });

  it("set throws if record id doesn't match key", () => {
    const state = new ZanaState();
    const record = makeRecord("agent-1");
    expect(() => state.set("wrong-key", record)).toThrow(/id mismatch/);
  });

  it("delete removes a record", () => {
    const state = new ZanaState([makeRecord("agent-1")]);
    expect(state.has("agent-1")).toBe(true);
    state.delete("agent-1");
    expect(state.has("agent-1")).toBe(false);
  });

  it("list returns a snapshot array", () => {
    const records = [makeRecord("agent-1"), makeRecord("agent-2")];
    const state = new ZanaState(records);
    const list1 = state.list();
    const list2 = state.list();
    expect(list1).toEqual(list2);
    expect(list1).not.toBe(list2); // different array instances
  });
});

describe("ZanaState — serialization", () => {
  it("serialize returns JSON-serializable object", () => {
    const state = new ZanaState([makeRecord("agent-1"), makeRecord("agent-2")]);
    const serialized = state.serialize();
    expect(serialized).toHaveProperty("agents");
    expect(Object.keys(serialized.agents)).toEqual(["agent-1", "agent-2"]);
  });

  it("toJSON is an alias for serialize", () => {
    const state = new ZanaState([makeRecord("agent-1")]);
    expect(state.toJSON()).toEqual(state.serialize());
  });

  it("JSON.stringify works on ZanaState", () => {
    const state = new ZanaState([makeRecord("agent-1")]);
    const json = JSON.stringify(state);
    const parsed = JSON.parse(json);
    expect(parsed).toHaveProperty("agents");
    expect(parsed.agents["agent-1"]).toBeDefined();
  });

  it("fromSerialized restores state", () => {
    const original = new ZanaState([makeRecord("agent-1"), makeRecord("agent-2")]);
    const serialized = original.serialize();
    const restored = ZanaState.fromSerialized(serialized);
    expect(restored.list()).toHaveLength(2);
    expect(restored.get("agent-1")).toEqual(original.get("agent-1"));
    expect(restored.get("agent-2")).toEqual(original.get("agent-2"));
  });

  it("round-trip serialization preserves data", () => {
    const record = makeRecord("agent-1", {
      result: "Hello world",
      tokenCount: 42,
      parentAgentId: null,
    });
    const state = new ZanaState([record]);
    const serialized = state.serialize();
    const json = JSON.stringify(serialized);
    const parsed = JSON.parse(json);
    const restored = ZanaState.fromSerialized(parsed);
    expect(restored.get("agent-1")).toEqual(record);
  });
});

describe("ZanaState — assertInvariantsForTest", () => {
  it("passes on valid empty state", () => {
    const state = new ZanaState();
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });

  it("passes on valid state with records", () => {
    const state = new ZanaState([makeRecord("agent-1"), makeRecord("agent-2")]);
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });

  it("passes on valid parent-child relationship", () => {
    const parent = makeRecord("parent-1");
    const child = makeRecord("child-1", { parentAgentId: "parent-1" });
    const state = new ZanaState([parent, child]);
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });

  it("passes when parentAgentId is null", () => {
    const record = makeRecord("agent-1", { parentAgentId: null });
    const state = new ZanaState([record]);
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });

  it("passes when parentAgentId is undefined", () => {
    const record = makeRecord("agent-1"); // no parentAgentId field
    const state = new ZanaState([record]);
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });

  it("throws on mismatched map key", () => {
    const state = new ZanaState();
    const record = makeRecord("agent-1");
    // Bypass set() to create corruption
    (state as any).records.set("wrong-key", record);
    expect(() => state.assertInvariantsForTest()).toThrow(/map key.*!=.*record.id/);
  });

  it("throws on unknown state value", () => {
    const record: any = makeRecord("agent-1", { state: "INVALID_STATE" as any });
    const state = new ZanaState([record]);
    expect(() => state.assertInvariantsForTest()).toThrow(/unknown state/);
  });

  it("throws on dangling parentAgentId reference", () => {
    const record = makeRecord("child-1", { parentAgentId: "nonexistent" });
    const state = new ZanaState([record]);
    expect(() => state.assertInvariantsForTest()).toThrow(/references nonexistent parent/);
  });

  it("accepts all valid state values", () => {
    const validStates = ["spawning", "active", "idle", "terminated", "error", "errored", "retrying"];
    for (const s of validStates) {
      const record = makeRecord(`agent-${s}`, { state: s as any });
      const state = new ZanaState([record]);
      expect(() => state.assertInvariantsForTest()).not.toThrow();
    }
  });
});

describe("ZanaState — test constructors", () => {
  it("testNew creates empty state", () => {
    const state = ZanaState.testNew();
    expect(state.list()).toEqual([]);
  });

  it("testNew creates state with records", () => {
    const records = [makeRecord("agent-1"), makeRecord("agent-2")];
    const state = ZanaState.testNew(records);
    expect(state.list()).toHaveLength(2);
  });

  it("testNew state passes invariants", () => {
    const state = ZanaState.testNew([makeRecord("agent-1")]);
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });
});

describe("ZanaState — adversarial test constructors", () => {
  const adversarial = ZanaState.testWithAdversarialIdentityState();

  it("mismatchedMapKey creates corrupt state that fails invariants", () => {
    const state = adversarial.mismatchedMapKey();
    expect(() => state.assertInvariantsForTest()).toThrow(/map key.*!=.*record.id/);
  });

  it("unknownState creates corrupt state that fails invariants", () => {
    const state = adversarial.unknownState();
    expect(() => state.assertInvariantsForTest()).toThrow(/unknown state/);
  });

  it("danglingParentReference creates corrupt state that fails invariants", () => {
    const state = adversarial.danglingParentReference();
    expect(() => state.assertInvariantsForTest()).toThrow(/references nonexistent parent/);
  });

  it("validParentChild creates valid state that passes invariants", () => {
    const state = adversarial.validParentChild();
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });
});

describe("ZanaState — edge cases", () => {
  it("handles records with all optional fields present", () => {
    const record = makeRecord("agent-1", {
      result: "output",
      toolCallCount: 5,
      claudeSessionId: "session-123",
      prompt: "Do something",
      cwd: "/home/user",
      retryAttempts: 2,
      killed: false,
      timedOut: false,
      lastError: "Some error",
      lastAssistantText: "Assistant message",
      outputBuffer: "buffer",
      stderrBuffer: "stderr",
      tokensIn: 100,
      tokensOut: 200,
      tokensCacheRead: 50,
      tokensCacheWrite: 25,
      costUsd: 0.01,
      durationMs: 5000,
      numTurns: 3,
      lastFailureKind: "rate_limit",
      resumedFromCrash: true,
    });
    const state = new ZanaState([record]);
    expect(() => state.assertInvariantsForTest()).not.toThrow();
    const restored = ZanaState.fromSerialized(state.serialize());
    expect(restored.get("agent-1")).toEqual(record);
  });

  it("handles empty string parentAgentId as falsy (not a real reference)", () => {
    const record = makeRecord("agent-1", { parentAgentId: "" });
    const state = new ZanaState([record]);
    // Empty string should be treated as no reference (not fail on nonexistent parent)
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });

  it("handles interactive mode", () => {
    const record = makeRecord("agent-1", { mode: "interactive" });
    const state = new ZanaState([record]);
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });
});
