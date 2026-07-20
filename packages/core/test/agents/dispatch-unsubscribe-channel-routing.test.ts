/**
 * Unit tests for agents/dispatch.ts — the `unsubscribe_channel` branch.
 *
 * `unsubscribe_channel` delegates to the swarm router's in-memory channel
 * registry. When the named channel was never created, the router refuses with a
 * stable `{ ok: false, error: "channel not found" }` rather than silently
 * creating an empty channel. This path is purely in-memory — no disk, no
 * network — so the assertion stays deterministic. This branch had no dedicated
 * routing test before.
 *
 * As in dispatch-send-ack-routing, the swarm package is left REAL (bare
 * `@zana-ai/*` mocks don't intercept under the repo's noExternal inlining);
 * only the lightweight, statically-imported core deps are stubbed. A unique
 * channel name keeps the module-global channel map from colliding.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@zana-ai/core/src/agents/lifecycle.ts", () => ({
  listAgents: vi.fn(() => []),
  getAgent: vi.fn(),
  killAgent: vi.fn(),
  checkSystemResources: vi.fn(() => null),
  recordSpawnOverload: vi.fn(),
  clearSpawnOverloadStreak: vi.fn(),
  getSpawnThrottleStreakLimit: vi.fn(() => 5),
  getMaxConcurrentAgents: vi.fn(() => 10),
  spawnHeadlessAgent: vi.fn(),
}));

vi.mock("@zana-ai/core/src/agents/profile-store.ts", () => ({
  getProfile: vi.fn(),
  listProfiles: vi.fn(() => []),
  saveProfile: vi.fn(),
  deleteProfile: vi.fn(),
}));

vi.mock("@zana-ai/core/src/agents/team-runtime.ts", () => ({
  listTeams: vi.fn(() => []),
  listRunningTeams: vi.fn(() => []),
}));

vi.mock("@zana-ai/contracts", () => ({
  lazyRequire: (_factory: any) => new Proxy({}, { get: () => vi.fn(() => ({})) }),
}));

import { handleOrchestratorCommand } from "@zana-ai/core/src/agents/dispatch.ts";

function call(action: string, params: Record<string, any> = {}) {
  return handleOrchestratorCommand({ action, ...params }, () => "/ws");
}

describe("handleOrchestratorCommand — unsubscribe_channel", () => {
  it("refuses with a stable error when the channel was never created", async () => {
    const result = (await call("unsubscribe_channel", {
      channel: "chan-never-created-3h8j2p",
      agentId: "agent-1",
    })) as any;
    expect(result).toEqual({ ok: false, error: "channel not found" });
  });
});
