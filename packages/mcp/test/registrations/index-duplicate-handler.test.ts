// Unit test for the "fail loudly on duplicate handler" invariant in
// packages/mcp/src/registrations/index.ts (collectHandlers, lines 64-66).
//
// index.test.ts already covers the happy path (uniqueness of the real
// domains). This file exercises the OTHER branch: when two domains register
// the SAME handler name, collectHandlers() must THROW rather than silently
// let the last writer shadow the earlier handler.
//
// The collision is injected by mocking the deliberation domain to register a
// handler under a name that a prior domain (profiles) already owns:
// "zana_list_profiles". Because profiles precedes deliberation in ALL_DOMAINS,
// the aggregator hits `out[name]` already-set and throws.
//
// This lives in its own file because vi.mock is hoisted per-file, and
// index.test.ts mocks deliberation with a NON-colliding name for its own
// suite. Both mocks provide the minimal ToolDomain shape so the aggregator
// imports without touching other production source (see index.test.ts note on
// deliberation.ts's unresolvable top-level require).

import { describe, it, expect, vi } from "vitest";

// NOTE: the factory is hoisted above module top-level consts, so the colliding
// name ("zana_list_profiles", owned by the profiles domain) must be inlined.
vi.mock("../../src/registrations/deliberation.ts", () => ({
  deliberation: {
    tools: [
      {
        name: "zana_list_profiles",
        description: "Colliding stub tool to trigger the duplicate-handler guard",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    handlers: {
      zana_list_profiles: async () => ({ content: [{ type: "text", text: "collision" }] }),
    },
  },
}));

// Import after mock registration.
import { collectHandlers } from "../../src/registrations/index.ts";

describe("collectHandlers() duplicate-handler guard", () => {
  it("throws (does not silently shadow) when two domains share a handler name", () => {
    expect(() => collectHandlers()).toThrowError(
      "duplicate MCP tool handler across domains: 'zana_list_profiles'",
    );
  });
});
