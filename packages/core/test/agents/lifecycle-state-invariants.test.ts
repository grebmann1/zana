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
