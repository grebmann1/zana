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

  // ── signal-exit (code null) that we did NOT initiate ─────────────────────
  // A worker killed by an EXTERNAL signal (OOM killer, operator SIGKILL) exits
  // with code null but carries neither the killed nor the timedOut flag — those
  // are only set when WE tear an agent down. code === null is not === 0, so the
  // success branch is skipped, and with no diagnostic buffers errText is empty,
  // so it must land in the generic (retryable) "error" bucket rather than being
  // misread as a clean success. The suite pins code-null only alongside the
  // kill/timeout flags above; this pins the bare signal-exit fall-through.
  it("returns 'error' for a bare signal exit (code null) with no flags or buffers", () => {
    expect(computeExitReason({}, null)).toBe("error");
  });

  // ── auth-classifier arm of the permission_denied bucket ──────────────────
  // computeExitReason has TWO ways to reach "permission_denied": the literal
  // permission-denied/EACCES regex, AND — only when that regex misses — the
  // classifySpawnError(errText) === "auth" fallback (auth buckets 401/403/
  // unauthorized/forbidden/invalid-token). The existing suite exercises only
  // the regex arm (EACCES). A gateway "401 Unauthorized" contains none of the
  // permission-denied phrases, so it must fall through to the auth classifier
  // and still surface as permission_denied — an escalate-no-retry signal, not
  // the generic retryable "error" bucket. This pins that second arm.
  it("classifies a 401/auth error buffer as 'permission_denied' via the auth classifier", () => {
    // "401 Unauthorized" does NOT match the permission-denied/EACCES regex,
    // so this reaches permission_denied only through classifySpawnError → auth.
    expect(computeExitReason({ stderrBuffer: "401 Unauthorized" }, 1)).toBe(
      "permission_denied",
    );
    // The auth signal is read from lastError too (errText joins multiple fields).
    expect(computeExitReason({ lastError: "403 Forbidden" }, 1)).toBe(
      "permission_denied",
    );
  });

  // ── kill/timeout flags outrank a diagnostic error buffer ─────────────────
  // The killed/timedOut precedence is pinned above only against a code-0 exit.
  // But a killed agent also carries error text (the SIGTERM often leaves an
  // auth/permission trace in stderr), and that must NOT reclassify the exit:
  // killed/timedOut are checked before errText is ever built. Pins that a
  // deliberate kill reads as "killed", not "permission_denied".
  it("returns 'killed' over an auth/permission error buffer", () => {
    expect(
      computeExitReason({ killed: true, stderrBuffer: "401 Unauthorized" }, 1),
    ).toBe("killed");
    expect(
      computeExitReason({ timedOut: true, stderrBuffer: "EACCES: permission denied" }, 1),
    ).toBe("timeout");
  });
});
