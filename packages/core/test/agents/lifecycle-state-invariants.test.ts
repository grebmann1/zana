// Unit tests for ZanaState integration in agents/lifecycle.ts.
//
// Tests that lifecycle uses ZanaState correctly and maintains invariants:
//   - Pure state is serializable without childProcess
//   - Runtime handles are separate
//   - Invariants pass after normal operations
//
// No real spawning, no PTY, no network — fully deterministic.

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// Mock dependencies
let lastChild: any;
function makeFakeChild() {
  const child: any = new EventEmitter();
  child.pid = 4242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { writable: false };
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

vi.mock("@zana-ai/core/src/agents/spawner.ts", () => ({
  buildInteractiveCommand: vi.fn(() => ({ command: "echo", args: [] })),
  spawnHeadless: vi.fn(() => {
    lastChild = makeFakeChild();
    return lastChild;
  }),
}));

vi.mock("@zana-ai/core/src/agents/model-router.ts", () => ({
  selectModel: vi.fn(() => "claude-haiku-routed"),
  TIERS: {},
}));

import {
  spawnHeadlessAgent,
  getAgent,
  listAgents,
  _getStateForTest,
} from "@zana-ai/core/src/agents/lifecycle.ts";
import { ZanaState } from "@zana-ai/core/src/agents/state.ts";
import * as moduleConfig from "@zana-ai/core/src/modules/config.ts";

const PROFILE = {
  id: "tester",
  displayName: "Tester",
  icon: "🧪",
  category: "general",
};

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zana-state-inv-test-"));
  moduleConfig.setConfigPath(path.join(tmpDir, "config.json"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ZanaState integration — invariants", () => {
  beforeEach(() => {
    // Clear any existing agents
    const { state, childProcesses } = _getStateForTest();
    for (const id of state.list().map((r) => r.id)) {
      state.delete(id);
      childProcesses.delete(id);
    }
  });

  it("spawned agent state passes invariants", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "test task" });
    const { state } = _getStateForTest();
    
    // Pure state should pass all invariants
    expect(() => state.assertInvariantsForTest()).not.toThrow();
  });

  it("pure state does not contain childProcess handle", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "test task" });
    const { state } = _getStateForTest();
    
    const record = state.get(agentId);
    expect(record).toBeDefined();
    // @ts-expect-error — verifying absence of childProcess
    expect(record!.childProcess).toBeUndefined();
  });

  it("childProcess handle is in separate side-table", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "test task" });
    const { childProcesses } = _getStateForTest();
    
    expect(childProcesses.has(agentId)).toBe(true);
    expect(childProcesses.get(agentId)).toBe(lastChild);
  });

  it("getAgent merges childProcess back for compatibility", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "test task" });
    
    const agent = getAgent(agentId);
    expect(agent).toBeDefined();
    expect(agent!.childProcess).toBe(lastChild);
  });

  it("pure state is JSON-serializable", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "test task" });
    const { state } = _getStateForTest();
    
    const serialized = state.serialize();
    const json = JSON.stringify(serialized);
    const parsed = JSON.parse(json);
    
    expect(parsed.agents[agentId]).toBeDefined();
    expect(parsed.agents[agentId].id).toBe(agentId);
    // childProcess should NOT be in the serialized state
    expect(parsed.agents[agentId].childProcess).toBeUndefined();
  });

  it("parent-child relationship maintains invariants", () => {
    const { agentId: parentId } = spawnHeadlessAgent(PROFILE, { prompt: "parent task" });
    const { agentId: childId } = spawnHeadlessAgent(PROFILE, {
      prompt: "child task",
      parentAgentId: parentId,
    });
    
    const { state } = _getStateForTest();
    expect(() => state.assertInvariantsForTest()).not.toThrow();
    
    const childRecord = state.get(childId);
    expect(childRecord!.parentAgentId).toBe(parentId);
  });

  it("setting childProcess to null removes it from side-table", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "test task" });
    const { childProcesses } = _getStateForTest();
    
    expect(childProcesses.has(agentId)).toBe(true);
    
    // Get the agent and set childProcess to null
    const agent = getAgent(agentId);
    agent!.childProcess = null;
    
    // childProcess should be removed from side-table
    expect(childProcesses.has(agentId)).toBe(false);
  });

  it("listAgents returns merged records with childProcess", () => {
    const { agentId: id1 } = spawnHeadlessAgent(PROFILE, { prompt: "task 1" });
    const { agentId: id2 } = spawnHeadlessAgent(PROFILE, { prompt: "task 2" });
    
    const agents = listAgents();
    expect(agents.length).toBeGreaterThanOrEqual(2);
    
    const agent1 = agents.find((a) => a.id === id1);
    const agent2 = agents.find((a) => a.id === id2);
    
    expect(agent1!.childProcess).toBeDefined();
    expect(agent2!.childProcess).toBeDefined();
  });

  it("state round-trip preserves agent data except childProcess", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, {
      prompt: "test task",
      cwd: "/test/dir",
    });

    const originalAgent = getAgent(agentId);
    expect(originalAgent!.childProcess).toBeDefined();

    const { state } = _getStateForTest();
    const serialized = state.serialize();
    const json = JSON.stringify(serialized);
    const parsed = JSON.parse(json);

    const restoredRecord = parsed.agents[agentId];
    expect(restoredRecord.id).toBe(originalAgent!.id);
    expect(restoredRecord.prompt).toBe(originalAgent!.prompt);
    expect(restoredRecord.cwd).toBe(originalAgent!.cwd);
    expect(restoredRecord.childProcess).toBeUndefined();
  });
});

// Regression: the agent view returned by get()/values() must be WRITE-THROUGH
// to the underlying ZanaState record. The prior implementation returned a
// shallow copy ({ ...record, childProcess }) and cached it, so every field
// mutation EXCEPT childProcess landed on the copy and was silently dropped —
// state.serialize() then returned stale initial snapshots, breaking the
// restart-survival foundation and the "single source of truth" contract.
// These tests fail on the shallow-copy code and pass on the proxy fix.
describe("ZanaState integration — write-through views", () => {
  beforeEach(() => {
    const { state, childProcesses } = _getStateForTest();
    for (const id of state.list().map((r) => r.id)) {
      state.delete(id);
      childProcesses.delete(id);
    }
  });

  it("post-spawn field mutations persist into ZanaState and serialize()", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "test task" });

    // Mutate the full set of post-spawn fields real call sites touch.
    const agent = getAgent(agentId)!;
    agent.claudeSessionId = "sess-abc123";
    agent.result = "final answer";
    agent.state = "terminated";
    agent.tokenCount = 4321;
    agent.tokensIn = 111;
    agent.tokensOut = 222;
    agent.retryAttempts = 2;
    agent.lastActivity = 1234567890;

    // 1) The record held inside ZanaState reflects every mutation.
    const { state } = _getStateForTest();
    const record = state.get(agentId)!;
    expect(record.claudeSessionId).toBe("sess-abc123");
    expect(record.result).toBe("final answer");
    expect(record.state).toBe("terminated");
    expect(record.tokenCount).toBe(4321);
    expect(record.tokensIn).toBe(111);
    expect(record.tokensOut).toBe(222);
    expect(record.retryAttempts).toBe(2);
    expect(record.lastActivity).toBe(1234567890);

    // 2) serialize() (the restart-survival snapshot) reflects them too — NOT
    //    the initial spawn values.
    const snap = state.serialize().agents[agentId];
    expect(snap.claudeSessionId).toBe("sess-abc123");
    expect(snap.result).toBe("final answer");
    expect(snap.state).toBe("terminated");
    expect(snap.tokenCount).toBe(4321);
    expect(snap.tokensIn).toBe(111);
    expect(snap.tokensOut).toBe(222);
    expect(snap.retryAttempts).toBe(2);
    expect(snap.lastActivity).toBe(1234567890);

    // 3) A full serialize -> JSON -> fromSerialized round-trip (the actual
    //    restart-survival path) restores the MUTATED values, proving the
    //    single-source-of-truth snapshot survives a process restart — NOT the
    //    stale initial spawn snapshot the old shallow-copy view produced.
    const restored = ZanaState.fromSerialized(
      JSON.parse(JSON.stringify(state.serialize())),
    );
    expect(() => restored.assertInvariantsForTest()).not.toThrow();
    const restoredRecord = restored.get(agentId)!;
    expect(restoredRecord.claudeSessionId).toBe("sess-abc123");
    expect(restoredRecord.result).toBe("final answer");
    expect(restoredRecord.state).toBe("terminated");
    expect(restoredRecord.tokenCount).toBe(4321);
    expect(restoredRecord.tokensIn).toBe(111);
    expect(restoredRecord.tokensOut).toBe(222);
    expect(restoredRecord.retryAttempts).toBe(2);
    expect(restoredRecord.lastActivity).toBe(1234567890);
    // childProcess never enters the serialized snapshot, so it is absent after
    // a restart round-trip.
    expect("childProcess" in restoredRecord).toBe(false);
  });

  it("childProcess stays out of serialize() and only touches the side-table", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "test task" });
    const { state, childProcesses } = _getStateForTest();

    // childProcess must never appear in the pure serialized state.
    const snap = state.serialize().agents[agentId];
    expect(snap.childProcess).toBeUndefined();
    expect("childProcess" in state.get(agentId)!).toBe(false);

    // Setting a new child updates ONLY the side-table (not the record).
    const agent = getAgent(agentId)!;
    const fakeChild = { pid: 9999 };
    agent.childProcess = fakeChild;
    expect(childProcesses.get(agentId)).toBe(fakeChild);
    expect("childProcess" in state.get(agentId)!).toBe(false);
    expect(state.serialize().agents[agentId].childProcess).toBeUndefined();

    // Clearing it removes it from the side-table, still never touching state.
    agent.childProcess = null;
    expect(childProcesses.has(agentId)).toBe(false);
    expect("childProcess" in state.get(agentId)!).toBe(false);
  });

  it("spreading a view separates childProcess from the pure fields", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "test task" });
    const agent = getAgent(agentId)!;

    const { childProcess, ...pure } = agent;
    expect(childProcess).toBeDefined();
    expect(childProcess).toBe(lastChild);
    // The spread rest object carries the record fields but NOT childProcess.
    expect(pure.id).toBe(agentId);
    expect(pure.prompt).toBe("test task");
    expect("childProcess" in pure).toBe(false);
  });

  it("values() yields write-through objects that persist into ZanaState", () => {
    const { agentId } = spawnHeadlessAgent(PROFILE, { prompt: "task via values" });

    // listAgents() is Array.from(agents.values()).
    const fromValues = listAgents().find((a) => a.id === agentId)!;
    expect(fromValues).toBeDefined();

    fromValues.state = "idle";
    fromValues.lastAction = "mutated via values()";
    fromValues.tokenCount = 777;

    const { state } = _getStateForTest();
    const record = state.get(agentId)!;
    expect(record.state).toBe("idle");
    expect(record.lastAction).toBe("mutated via values()");
    expect(record.tokenCount).toBe(777);
    expect(state.serialize().agents[agentId].tokenCount).toBe(777);
  });
});
