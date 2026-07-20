// Unit tests for the LENGTH THRESHOLDS in redactSecrets() (agents/lifecycle.ts).
//
// The existing lifecycle-redact-secrets.test.ts pins that each pattern arm masks
// its secret and that surrounding prose survives. This file pins the *negative*
// boundary the other suite does not cover: the minimum-length guards that stop
// redactSecrets from clobbering short, non-secret tokens. Over-redaction would
// blank out ordinary diagnostic text (short flags, tiny values) and weaken the
// prose computeExitReason classifies — so these thresholds are load-bearing.
//
// Thresholds in the source regexes:
//   sk-/pk- keys: [A-Za-z0-9_-]{8,}  → 8+ chars AFTER the prefix
//   key=value:    [^\s"'&]{6,}       → 6+ char value
//
// Pure function: no bus, no spawning, no FS, no timers — fully deterministic.

import { describe, it, expect } from "vitest";
import { redactSecrets } from "@zana-ai/core/src/agents/lifecycle.ts";

describe("redactSecrets — length thresholds (no over-redaction)", () => {
  it("leaves an sk-/pk- token with fewer than 8 trailing chars untouched", () => {
    // 7 chars after "sk-" is below the {8,} floor → not a plausible key.
    expect(redactSecrets("sk-1234567")).toBe("sk-1234567");
  });

  it("masks an sk- token once it reaches the 8-char floor", () => {
    // Boundary case: exactly 8 trailing chars trips the pattern.
    expect(redactSecrets("sk-12345678")).toBe("[REDACTED]");
  });

  it("leaves a key=value pair with a value shorter than 6 chars untouched", () => {
    // 5-char value is below the {6,} floor → left as-is so short prose survives.
    expect(redactSecrets("token=abcde")).toBe("token=abcde");
  });

  it("masks a key=value pair once the value reaches 6 chars", () => {
    // Boundary case: exactly 6 chars trips the value-pair arm.
    expect(redactSecrets("token=abcdef")).toBe("token=[REDACTED]");
  });
});
