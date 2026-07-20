// Focused coverage for containsPattern's STRING-argument path in
// packages/core/src/guardrails/builtins.ts.
//
// containsPattern accepts either a RegExp or a string; a string is compiled
// with `new RegExp(regex)` (builtins.ts line 116), so regex metacharacters in
// the string are ACTIVE, not matched literally. When no description is given,
// both the guard `name` and the failure `feedback` fall back to
// `pattern.source` (lines 119, 124) — i.e. the compiled regex source, not the
// original argument. The existing suite only checks a string pattern's happy
// path with a plain literal ("DONE") and a described RegExp; it never pins that
// (a) a string is interpreted as a regex, nor (b) the description-less
// name/feedback fallback. A regression that switched to a literal
// `output.includes(regex)` for strings, or changed the fallback source, would
// pass the current suite while silently altering guard semantics.
// All pure value-in / {pass, feedback} out — no network, no Claude, no time.

import { describe, it, expect } from "vitest";

import { containsPattern } from "../../src/guardrails/builtins.ts";

describe("containsPattern — string argument is compiled as a RegExp", () => {
  it("treats a string pattern's metacharacters as regex, not literal text", () => {
    const guard = containsPattern("a.c");
    // '.' is any-char: "abc" matches even though it is not the literal "a.c".
    expect(guard.validate("abc").pass).toBe(true);
    // The literal string "a.c" also matches (the dot still matches a dot).
    expect(guard.validate("a.c").pass).toBe(true);
    // A string lacking the 3-char a<any>c shape fails.
    expect(guard.validate("ac").pass).toBe(false);
  });

  it("derives name and failure feedback from the compiled pattern.source when no description is given", () => {
    const guard = containsPattern("DONE");
    // name falls back to `Matches: ${pattern.source}` (pattern.source === "DONE").
    expect(guard.name).toBe("Matches: DONE");

    const result = guard.validate("still working");
    expect(result.pass).toBe(false);
    // feedback falls back to pattern.source, not to a raw/original argument.
    expect((result as any).feedback).toContain("DONE");
  });
});
