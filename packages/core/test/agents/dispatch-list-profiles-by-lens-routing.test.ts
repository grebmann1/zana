/**
 * Unit tests for agents/dispatch.ts — the `list_profiles_by_lens` routing branch
 * (dispatch.ts:200-213).
 *
 * Not a thin passthrough: it forwards `params.lens` to
 * profileStore.getProfilesByLens and maps each raw profile into the public
 * summary shape — aliasing `name`/`displayName`, deriving `origin` from the
 * `builtIn` flag, and defaulting a missing `lens` to null. Those mappings are
 * the contract a UI relies on; nothing pins them today.
 *
 * profileStore is a static import, so a plain vi.mock intercepts it — no
 * lazyRequire proxy, no disk, no daemon. The other statically-imported core
 * deps are stubbed as the sibling routing tests do.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockGetProfilesByLens } = vi.hoisted(() => ({
  mockGetProfilesByLens: vi.fn(),
}));

vi.mock("@zana-ai/core/src/agents/profile-store.ts", () => ({
  getProfile: vi.fn(),
  listProfiles: vi.fn(() => []),
  getProfilesByLens: mockGetProfilesByLens,
  saveProfile: vi.fn(),
  deleteProfile: vi.fn(),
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

vi.mock("@zana-ai/core/src/agents/team-runtime.ts", () => ({}));

vi.mock("@zana-ai/contracts", () => ({
  lazyRequire: (_arg: any) => new Proxy({}, { get: () => vi.fn(() => ({})) }),
}));

import { handleOrchestratorCommand } from "@zana-ai/core/src/agents/dispatch.ts";

function call(params: Record<string, any> = {}) {
  return handleOrchestratorCommand({ action: "list_profiles_by_lens", ...params }, () => "/ws");
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("handleOrchestratorCommand — list_profiles_by_lens", () => {
  it("forwards the requested lens to getProfilesByLens", async () => {
    mockGetProfilesByLens.mockReturnValue([]);

    await call({ lens: "security" });

    expect(mockGetProfilesByLens).toHaveBeenCalledTimes(1);
    expect(mockGetProfilesByLens).toHaveBeenCalledWith("security");
  });

  it("maps a raw profile to the public summary shape (name/displayName alias, builtin origin)", async () => {
    mockGetProfilesByLens.mockReturnValue([
      {
        id: "architect",
        displayName: "The Architect",
        icon: "📐",
        category: "design",
        description: "Designs systems",
        model: "opus",
        builtIn: true,
        allowedTools: ["Read"],
        disallowedTools: ["Bash"],
        lens: "security",
        secretInternalField: "must not leak",
      },
    ]);

    const [mapped] = (await call({ lens: "security" })) as any[];

    expect(mapped).toEqual({
      id: "architect",
      name: "The Architect",
      displayName: "The Architect",
      icon: "📐",
      category: "design",
      description: "Designs systems",
      model: "opus",
      origin: "builtin",
      allowedTools: ["Read"],
      disallowedTools: ["Bash"],
      lens: "security",
    });
    expect(mapped).not.toHaveProperty("secretInternalField");
  });

  it("stamps origin='workspace' for non-builtin profiles and defaults a missing lens to null", async () => {
    mockGetProfilesByLens.mockReturnValue([
      { id: "custom", displayName: "Custom", builtIn: false },
    ]);

    const [mapped] = (await call({ lens: "perf" })) as any[];

    expect(mapped.origin).toBe("workspace");
    expect(mapped.lens).toBeNull();
  });
});
