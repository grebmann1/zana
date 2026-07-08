// Unit test for the AGENT_SPAWNED bus payload emitted by resumeHeadlessAgent().
//
// resumeHeadlessAgent (boot-time crash recovery) re-spawns a dead headless
// worker with `--resume`. Unlike a cold spawnHeadlessAgent, it stamps the
// AGENT_SPAWNED event with `resumed: true` (lifecycle.ts) so downstream
// consumers (tracker, sse-broadcaster, stats-engine) can distinguish a
// crash-recovery respawn from a fresh spawn. The lifecycle-transient-retry
// suite covers the returned record + spawn options but never asserts this
// bus payload, so the `resumed: true` discriminator is otherwise unguarded.
//
// Strategy: mock ./spawner and ./model-router so no real process/PTY/network
// is touched, subscribe to the bus, and assert the emitted payload shape.
// Fully deterministic — no timers fire.

import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

function makeFakeChild() {
  const child: any = new EventEmitter();
  child.pid = 7777;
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
  spawnHeadless: vi.fn(() => makeFakeChild()),
}));

vi.mock("@zana-ai/core/src/agents/model-router.ts", () => ({
  selectModel: vi.fn(() => "claude-routed"),
  TIERS: {},
}));

import { resumeHeadlessAgent } from "@zana-ai/core/src/agents/lifecycle.ts";
import { bus, EVENTS } from "@zana-ai/contracts";
import * as moduleConfig from "@zana-ai/core/src/modules/config.ts";

beforeAll(() => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zana-resume-event-test-"));
  moduleConfig.setConfigPath(path.join(tmpDir, "config.json"));
});

const SNAPSHOT = {
  id: "dead-worker-1",
  profileId: "tester",
  profileName: "Tester",
  mode: "headless",
  claudeSessionId: "sess-recover-1",
  prompt: "finish the migration",
  cwd: "/tmp/work",
};

describe("resumeHeadlessAgent — AGENT_SPAWNED bus payload", () => {
  let off: () => void;
  let events: any[];

  afterEach(() => {
    off?.();
  });

  it("emits AGENT_SPAWNED stamped with resumed:true and the new (not dead) agentId", () => {
    events = [];
    const handler = (payload: any) => events.push(payload);
    bus.on(EVENTS.AGENT_SPAWNED, handler);
    off = () => bus.off(EVENTS.AGENT_SPAWNED, handler);

    const newId = resumeHeadlessAgent({ ...SNAPSHOT });
    expect(typeof newId).toBe("string");

    const spawned = events.filter((e) => e.mode === "headless");
    expect(spawned.length).toBe(1);
    expect(spawned[0].resumed).toBe(true);
    expect(spawned[0].profileId).toBe("tester");
    // The dead snapshot id must NOT leak into the event — recovery mints a
    // fresh record so the resurrected worker is addressable as its new id.
    expect(spawned[0].agentId).toBe(newId);
    expect(spawned[0].agentId).not.toBe(SNAPSHOT.id);
  });

  it("does NOT emit AGENT_SPAWNED for an unresumable snapshot (no session id)", () => {
    events = [];
    const handler = (payload: any) => events.push(payload);
    bus.on(EVENTS.AGENT_SPAWNED, handler);
    off = () => bus.off(EVENTS.AGENT_SPAWNED, handler);

    const newId = resumeHeadlessAgent({ ...SNAPSHOT, claudeSessionId: undefined });
    expect(newId).toBeNull();
    expect(events.length).toBe(0);
  });
});
