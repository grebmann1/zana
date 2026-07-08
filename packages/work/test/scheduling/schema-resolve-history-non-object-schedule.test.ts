// Pins the `schedule && typeof schedule === "object"` guard in
// resolveHistoryConfig (scheduling/schema.ts).
//
// The existing schema suite always passes an OBJECT to resolveHistoryConfig
// (`{}`, `{ history: ... }`). When `schedule` itself is null/undefined or a
// non-object scalar, the `&&` short-circuits BEFORE the `.history` access and
// the function must fall back to HISTORY_DEFAULTS rather than throw on a
// property read of a non-object. No current test exercises that left branch,
// so a regression that dropped the guard (e.g. `schedule.history`) would still
// pass the suite while throwing on null/undefined at runtime.
import { describe, it, expect } from "vitest";
import { resolveHistoryConfig, HISTORY_DEFAULTS } from "@zana-ai/work/src/scheduling/schema.ts";

describe("resolveHistoryConfig — non-object schedule falls back to defaults", () => {
  const expected = { enabled: HISTORY_DEFAULTS.enabled, retain: HISTORY_DEFAULTS.retain };

  it("returns defaults for null without throwing", () => {
    expect(resolveHistoryConfig(null)).toEqual(expected);
  });

  it("returns defaults for undefined without throwing", () => {
    expect(resolveHistoryConfig(undefined)).toEqual(expected);
  });

  it("returns defaults for a scalar (non-object) schedule", () => {
    expect(resolveHistoryConfig("nope" as any)).toEqual(expected);
    expect(resolveHistoryConfig(42 as any)).toEqual(expected);
  });
});
