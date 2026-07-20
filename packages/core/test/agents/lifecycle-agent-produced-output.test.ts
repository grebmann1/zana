// Unit tests for agentProducedOutput() in agents/lifecycle.ts.
//
// agentProducedOutput is the flag that lets orchestrators tell a "silent
// success" (clean code-0 exit that produced NO usable output) apart from a
// real result. It reports true when EITHER `result` OR `lastAssistantText`
// is a non-blank string; everything else — including whitespace-only text,
// non-string values, and a missing/null agent — is "no output".
//
// Pure function: no bus, no spawning, no FS, no timers — fully deterministic.

import { describe, it, expect } from "vitest";
import { agentProducedOutput } from "@zana-ai/core/src/agents/lifecycle.ts";

describe("agentProducedOutput — silent-success detection", () => {
  it("returns true when result is a non-empty string", () => {
    expect(agentProducedOutput({ result: "done" })).toBe(true);
  });

  it("returns true when lastAssistantText is present even if result is absent", () => {
    expect(agentProducedOutput({ lastAssistantText: "here is the answer" })).toBe(true);
  });

  it("returns false for a clean run that produced no output (the silent success)", () => {
    expect(agentProducedOutput({ result: "", lastAssistantText: "" })).toBe(false);
  });

  it("treats a whitespace-only result/text as no output", () => {
    expect(agentProducedOutput({ result: "   \n\t  " })).toBe(false);
    expect(agentProducedOutput({ lastAssistantText: "  " })).toBe(false);
  });

  it("ignores non-string result/text values", () => {
    // A truthy-but-non-string value must not be counted as output.
    expect(agentProducedOutput({ result: 42, lastAssistantText: { text: "x" } })).toBe(false);
  });

  it("returns false for a null or undefined agent without throwing", () => {
    expect(agentProducedOutput(null)).toBe(false);
    expect(agentProducedOutput(undefined)).toBe(false);
  });
});
