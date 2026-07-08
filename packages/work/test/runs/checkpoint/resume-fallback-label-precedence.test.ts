// Focused test for an unpinned branch in buildResumeContext():
//
//   if (contextParts.length === 0 && checkpoint.completedAgents?.length > 0) {
//     for (const agent of checkpoint.completedAgents) {
//       const label = agent.profileName || agent.profileId || agent.agentId;  // ← here
//
// The label precedence `profileName > profileId > agentId` is already asserted,
// but ONLY in the *dependency* branch (resume.test.ts uses a `dependencies`
// list for every label test). The all-agents *fallback* branch computes the
// label with identical logic on a different code path — and no existing test
// exercises it. A regression that changed the label only in the fallback loop
// (e.g. dropping `profileName` and rendering the raw `agentId`) would leave
// every current test green while degrading the resumed agent's prompt header.
//
// Pure function, no timers / network / globals → fully deterministic.

import { describe, it, expect } from "vitest";
import { buildResumeContext } from "@zana-ai/work/src/runs/checkpoint/resume.ts";

// pendingAgent has NO dependencies, so the dependency loop produces nothing and
// the all-agents fallback branch is the one under test.
const noDeps = {};

describe("buildResumeContext() — fallback branch label precedence", () => {
  it("prefers profileName over profileId and agentId in the fallback label", () => {
    const checkpoint = {
      completedAgents: [
        { agentId: "a1", profileId: "pid1", profileName: "Pretty Name", result: "out" },
      ],
    };
    const ctx = buildResumeContext(checkpoint, noDeps);
    expect(ctx).toContain("--- Output from Pretty Name ---");
    expect(ctx).not.toContain("pid1");
    expect(ctx).not.toContain("a1");
  });

  it("falls back to profileId when profileName is absent", () => {
    const checkpoint = {
      completedAgents: [{ agentId: "a1", profileId: "pid1", result: "out" }],
    };
    const ctx = buildResumeContext(checkpoint, noDeps);
    expect(ctx).toContain("--- Output from pid1 ---");
  });

  it("falls back to agentId when both profileName and profileId are absent", () => {
    const checkpoint = {
      completedAgents: [{ agentId: "a1", result: "out" }],
    };
    const ctx = buildResumeContext(checkpoint, noDeps);
    expect(ctx).toContain("--- Output from a1 ---");
  });
});
