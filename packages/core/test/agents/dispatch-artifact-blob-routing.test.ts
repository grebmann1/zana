/**
 * Unit tests for agents/dispatch.ts — the content-addressed blob (CAS) routing
 * branches added alongside the record-based artifact actions (dispatch.ts:
 * `artifact_store_blob` / `artifact_read_blob` / `artifact_has_blob` /
 * `artifact_list_blob`).
 *
 * These branches do real reshaping the store itself does not:
 *   - artifact_store_blob spreads the store result into a fresh object.
 *   - artifact_read_blob turns a Buffer|undefined into a
 *     { hash, found, content } shape, decoding the Buffer as utf8 and
 *     collapsing a miss to { found: false, content: null }.
 *   - artifact_has_blob wraps the store's boolean in { exists }.
 *   - artifact_list_blob forwards the store listing verbatim.
 *
 * The shared dispatch.test.ts mocks lazy-require with a generic Proxy, so these
 * branches are untested there. This file injects a controllable artifact store,
 * mirroring dispatch-artifact-routing.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockArtifacts } = vi.hoisted(() => ({
  mockArtifacts: {
    storeContentAddressed: vi.fn(),
    readContentAddressed: vi.fn(),
    hasContentAddressed: vi.fn(),
    listContentAddressed: vi.fn(),
  },
}));

vi.mock("@zana-ai/contracts", () => ({
  lazyRequire: (arg: any) => {
    if (arg === "@zana-ai/work") {
      return { runs: { artifacts: mockArtifacts } };
    }
    return new Proxy({}, { get: () => vi.fn(() => ({})) });
  },
}));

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

vi.mock("@zana-ai/core/src/agents/team-runtime.ts", () => ({}));

vi.mock("@zana-ai/swarm", () => ({ router: {}, events: {}, spawner: {} }));

import { handleOrchestratorCommand } from "@zana-ai/core/src/agents/dispatch.ts";

function call(action: string, params: Record<string, any> = {}) {
  return handleOrchestratorCommand({ action, ...params }, null);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("handleOrchestratorCommand — artifact_store_blob", () => {
  it("spreads the store result and forwards only the content", async () => {
    mockArtifacts.storeContentAddressed.mockReturnValue({ hash: "abc123", created: true });
    const result = await call("artifact_store_blob", { content: "hello world" });
    expect(result).toEqual({ hash: "abc123", created: true });
    // Spread produces a fresh object, not the same reference the store returned.
    expect(result).not.toBe(mockArtifacts.storeContentAddressed.mock.results[0].value);
    expect(mockArtifacts.storeContentAddressed).toHaveBeenCalledWith("hello world");
  });
});

describe("handleOrchestratorCommand — artifact_read_blob", () => {
  it("decodes a found Buffer as utf8 into a { hash, found, content } shape", async () => {
    mockArtifacts.readContentAddressed.mockReturnValue(Buffer.from("hello world", "utf8"));
    const result = await call("artifact_read_blob", { hash: "abc123" });
    expect(result).toEqual({ hash: "abc123", found: true, content: "hello world" });
    expect(mockArtifacts.readContentAddressed).toHaveBeenCalledWith("abc123");
  });

  it("collapses a miss to { found: false, content: null } while echoing the hash", async () => {
    mockArtifacts.readContentAddressed.mockReturnValue(undefined);
    const result = await call("artifact_read_blob", { hash: "missing" });
    expect(result).toEqual({ hash: "missing", found: false, content: null });
  });
});

describe("handleOrchestratorCommand — artifact_has_blob", () => {
  it("wraps the store's boolean in an { exists } shape", async () => {
    mockArtifacts.hasContentAddressed.mockReturnValue(false);
    const result = await call("artifact_has_blob", { hash: "abc123" });
    expect(result).toEqual({ exists: false });
    expect(mockArtifacts.hasContentAddressed).toHaveBeenCalledWith("abc123");
  });
});

describe("handleOrchestratorCommand — artifact_list_blob", () => {
  it("forwards the store listing verbatim", async () => {
    const listing = [{ hash: "a" }, { hash: "b" }];
    mockArtifacts.listContentAddressed.mockReturnValue(listing);
    const result = await call("artifact_list_blob", {});
    expect(result).toBe(listing);
    expect(mockArtifacts.listContentAddressed).toHaveBeenCalledTimes(1);
  });
});
