// Unit tests for redactSecrets() in agents/lifecycle.ts.
//
// redactSecrets scrubs obvious secret material from child stderr before it is
// persisted into the AGENT_TERMINATED event / events.ndjson / SSE. Two things
// matter and are pinned here: (1) each pattern arm actually masks its secret,
// and (2) the surrounding prose (status codes, phrasing) SURVIVES — because
// computeExitReason's classifier reads that prose (401/403/EACCES) to bucket
// the exit, so over-eager redaction would weaken classification.
//
// Pure function: no bus, no spawning, no FS, no timers — fully deterministic.

import { describe, it, expect } from "vitest";
import { redactSecrets } from "@zana-ai/core/src/agents/lifecycle.ts";

describe("redactSecrets — masking and prose preservation", () => {
  it("returns the input unchanged for empty or non-string values", () => {
    expect(redactSecrets("")).toBe("");
    // Non-strings short-circuit before any .replace() call.
    expect(redactSecrets(null as any)).toBe(null);
    expect(redactSecrets(undefined as any)).toBe(undefined);
  });

  it("masks sk-/pk- prefixed API keys", () => {
    expect(redactSecrets("using key sk-ant-abc12345XYZ now")).toBe(
      "using key [REDACTED] now",
    );
    expect(redactSecrets("pk-live_0123456789")).toBe("[REDACTED]");
  });

  it("masks a Bearer token but keeps the 'Bearer' scheme word", () => {
    // No "authorization" field name here, so only the Bearer arm fires and the
    // scheme word survives. (When the header literally reads "Authorization:
    // Bearer <tok>", the authorization= value-pair arm ALSO fires and masks the
    // word "Bearer" too — that combined behavior is pinned separately below.)
    expect(redactSecrets("sent Bearer abcDEF123._~+/=-tok upstream")).toBe(
      "sent Bearer [REDACTED] upstream",
    );
  });

  it("masks both scheme and token for a full 'Authorization: Bearer …' header", () => {
    // The authorization= arm runs after the Bearer arm and treats the (already
    // Bearer-masked) word "Bearer" as the field value, so a full header collapses
    // to two [REDACTED] tokens. Pinned so a regex tweak can't silently start
    // leaking the scheme/value split.
    expect(redactSecrets("Authorization: Bearer abcDEF123._~+/=-tok")).toBe(
      "Authorization: [REDACTED] [REDACTED]",
    );
  });

  it("masks key=/token=/secret=/password= values while keeping the field name", () => {
    expect(redactSecrets("api_key=supersecretvalue")).toBe("api_key=[REDACTED]");
    expect(redactSecrets('password: "hunter2xyz"')).toBe("password: [REDACTED]");
    expect(redactSecrets("token = abcdef123456")).toBe("token = [REDACTED]");
  });

  it("preserves the surrounding diagnostic prose the classifier depends on", () => {
    // The 401/Unauthorized phrasing must survive so computeExitReason can still
    // bucket this as an auth failure — only the token itself is scrubbed.
    const out = redactSecrets("401 Unauthorized: Bearer sk-ant-deadbeef1234 rejected");
    expect(out).toContain("401 Unauthorized");
    expect(out).not.toContain("sk-ant-deadbeef1234");
    expect(out).toContain("Bearer [REDACTED]");
  });

  it("leaves text with no secret material untouched", () => {
    const clean = "EACCES: permission denied, open '/etc/hosts'";
    expect(redactSecrets(clean)).toBe(clean);
  });
});
