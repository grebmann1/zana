// Unit tests for computeExitReason() in agents/lifecycle.ts.
//
// computeExitReason maps a just-exited agent record + its OS exit code to the
// normalized AgentExitReason. The ORDER of the checks is load-bearing: a
// deliberate kill and an idle-timeout kill both exit via signal (code null),
// so the killed/timedOut flags must win over the generic error bucket — and
// even over a code-0 "success" — which is exactly the precedence pinned here.
//
// Pure function: no bus, no spawning, no FS, no timers — fully deterministic.

import { describe, it, expect } from "vitest";
import { computeExitReason } from "@zana-ai/core/src/agents/lifecycle.ts";

describe("computeExitReason — precedence and classification", () => {
  it("returns 'killed' when the killed flag is set, even on a code-0 exit", () => {
    // killed is checked first, so it wins over the success (code === 0) branch.
    expect(computeExitReason({ killed: true }, 0)).toBe("killed");
  });

  it("returns 'timeout' when timedOut is set, even on a code-0 exit", () => {
    // timedOut is checked before code === 0, so it also outranks success.
    expect(computeExitReason({ timedOut: true }, 0)).toBe("timeout");
  });

  it("prefers 'killed' over 'timeout' when both flags are set", () => {
    expect(computeExitReason({ killed: true, timedOut: true }, null)).toBe("killed");
  });

  it("returns 'success' for a clean code-0 exit with no kill/timeout flags", () => {
    expect(computeExitReason({}, 0)).toBe("success");
  });

  it("classifies a permission-denied error buffer as 'permission_denied'", () => {
    expect(
      computeExitReason({ stderrBuffer: "EACCES: permission denied, open '/x'" }, 1),
    ).toBe("permission_denied");
  });

  it("falls back to 'error' for a non-zero exit with no diagnostic buffers", () => {
    // errText is empty, so neither classifier fires and the generic bucket wins.
    expect(computeExitReason({}, 1)).toBe("error");
  });
});
