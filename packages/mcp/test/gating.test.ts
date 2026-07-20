// Unit tests for gating.ts — DAEMON_GATED_TOOL_NAMES set membership and
// the ZANA_DAEMON_TOOLS / ZANA_MASTER_MODE flag defaults.
//
// Strategy: import the module directly in the test process (env vars not set
// by this test suite, so flags reflect the "default install" state).  The
// DAEMON_GATED_TOOL_NAMES constant is purely static data and is safe to
// validate here without any subprocess overhead.

import { describe, it, expect, afterEach } from "vitest";
import {
  DAEMON_GATED_TOOL_NAMES,
  EXPERIMENTAL_TOOL_NAMES,
  ZANA_DAEMON_TOOLS,
  ZANA_MASTER_MODE,
  isFrozen,
} from "../src/gating.ts";

// The canonical list of daemon-gated tool names (must stay in sync with
// gating.ts).  If a tool is added or removed, this test will catch it.
const EXPECTED_DAEMON_GATED: ReadonlyArray<string> = [
  // Agent lifecycle
  "zana_spawn_agent",
  "zana_spawn_agent_validated",
  "zana_oneshot_query",
  "zana_list_agents",
  "zana_agent_status",
  "zana_agent_result",
  "zana_kill_agent",
  // Team lifecycle
  "zana_start_team",
  "zana_stop_team",
  "zana_team_status",
  "zana_list_running_teams",
  // P2P agent comms
  "zana_ask_agent",
  "zana_check_inbox",
  "zana_send_ack",
  // Autopilot
  "zana_autopilot_goal_driven",
  "zana_autopilot_goal_status",
  "zana_autopilot_goal_list",
  "zana_autopilot_goal_cancel",
  // Deliberation / council
  "zana_deliberate",
  "zana_deliberate_cancel",
  "zana_deliberation_status",
  "zana_deliberation_list",
  "zana_deliberation_nudge",
  "zana_deliberation_override",
  // Checkpoint mutation (writes run state / drives agent spawn via resume)
  "zana_checkpoint_update",
  "zana_checkpoint_add_completed_agent",
  "zana_checkpoint_add_pending_agent",
];

describe("DAEMON_GATED_TOOL_NAMES", () => {
  it("contains exactly 27 tool names", () => {
    expect(DAEMON_GATED_TOOL_NAMES.size).toBe(27);
  });

  it("contains every expected daemon-gated tool", () => {
    for (const name of EXPECTED_DAEMON_GATED) {
      expect(DAEMON_GATED_TOOL_NAMES.has(name), `expected '${name}' in DAEMON_GATED_TOOL_NAMES`).toBe(true);
    }
  });

  it("does NOT contain ordinary (ungated) tools", () => {
    const ungated = [
      "zana_ticket_create",
      "zana_ticket_list",
      "zana_memory_store",
      "zana_memory_search",
      "zana_artifact_create",
      "zana_list_teams",
      "zana_save_profile",
    ];
    for (const name of ungated) {
      expect(DAEMON_GATED_TOOL_NAMES.has(name), `'${name}' should NOT be gated`).toBe(false);
    }
  });

  it("does NOT contain swarm tools (those are gated by ZANA_MASTER_MODE separately)", () => {
    const swarmTools = [
      "zana_swarm_spawn",
      "zana_swarm_list",
      "zana_swarm_instruct",
      "zana_swarm_stop",
      "zana_swarm_broadcast",
      "zana_swarm_poll_events",
    ];
    for (const name of swarmTools) {
      expect(DAEMON_GATED_TOOL_NAMES.has(name), `swarm tool '${name}' should not be in DAEMON_GATED_TOOL_NAMES`).toBe(false);
    }
  });
});

describe("ZANA_DAEMON_TOOLS flag", () => {
  it("is true by default (daemon path is first-class; opt out with =0)", () => {
    // Daemon tools are surfaced by default — the flag is only false when the
    // env var is explicitly "0" or "false". In the test runner the var is
    // absent, so the flag is true.
    const val = process.env.ZANA_DAEMON_TOOLS;
    if (val !== "0" && val !== "false") {
      expect(ZANA_DAEMON_TOOLS).toBe(true);
    } else {
      expect(ZANA_DAEMON_TOOLS).toBe(false);
    }
  });
});

describe("isFrozen (ADR 0009 frozen-subsystem gate)", () => {
  // Frozen tools are hidden from tools/list AND rejected at tools/call unless
  // their ZANA_*_EXPERIMENTAL flag is set. The flag is read once at module
  // load; the test runner does not set these vars, so we derive the expected
  // value from process.env to stay deterministic regardless of the environment.
  it("reports each experimental tool as frozen iff its flag is off", () => {
    for (const [tool, flag] of EXPERIMENTAL_TOOL_NAMES) {
      const flagOn = process.env[flag] === "1" || process.env[flag] === "true";
      expect(isFrozen(tool), `${tool} frozen state must track ${flag}`).toBe(!flagOn);
    }
  });

  it("never freezes a tool that is not in the experimental map", () => {
    // Regardless of any env flag, non-experimental tools are always live.
    const nonExperimental = [
      "zana_ticket_create",
      "zana_spawn_agent", // daemon-gated, but NOT experimental/frozen
      "zana_swarm_spawn",
      "totally_unknown_tool",
    ];
    for (const name of nonExperimental) {
      expect(isFrozen(name), `'${name}' should never be frozen`).toBe(false);
    }
  });

  it("maps exactly the three frozen tools (planner + memory), not swarm", () => {
    expect([...EXPERIMENTAL_TOOL_NAMES.keys()].sort()).toEqual(
      ["zana_memory_search", "zana_memory_store", "zana_plan_create"],
    );
    expect(EXPERIMENTAL_TOOL_NAMES.has("zana_swarm_spawn")).toBe(false);
  });
});

describe("isFrozen — live flag flip (ADR 0009 re-enable path)", () => {
  // isFrozen reads its ZANA_*_EXPERIMENTAL flag at CALL time (not module load),
  // so flipping the env var must un-freeze the tool without a restart. The
  // module-load constants (ZANA_*_EXPERIMENTAL) do NOT change, but isFrozen()
  // must. This is the branch the default-state tests never reach.
  const TOUCHED = [
    "ZANA_PLANNER_EXPERIMENTAL",
    "ZANA_MEMORY_EXPERIMENTAL",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    // Restore exactly — delete keys that were originally absent so no state
    // leaks into sibling tests (which assert the flags-off default).
    for (const key of TOUCHED) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("un-freezes a frozen tool when its flag is turned on ('1' and 'true')", () => {
    for (const [tool, flag] of EXPERIMENTAL_TOOL_NAMES) {
      if (flag === "ZANA_SWARM_EXPERIMENTAL") continue; // not in TOUCHED
      saved[flag] = process.env[flag];

      // Frozen while flag is off.
      delete process.env[flag];
      expect(isFrozen(tool), `${tool} should be frozen when ${flag} is unset`).toBe(true);

      // Un-frozen for both accepted truthy spellings.
      process.env[flag] = "1";
      expect(isFrozen(tool), `${tool} should be live when ${flag}=1`).toBe(false);
      process.env[flag] = "true";
      expect(isFrozen(tool), `${tool} should be live when ${flag}=true`).toBe(false);

      // Any other value keeps it frozen (only "1"/"true" count).
      process.env[flag] = "yes";
      expect(isFrozen(tool), `${tool} should stay frozen when ${flag}=yes`).toBe(true);
    }
  });
});

describe("ZANA_MASTER_MODE flag", () => {
  it("is false when ZANA_MASTER_MODE env var is not set to 'true'", () => {
    const val = process.env.ZANA_MASTER_MODE;
    if (val !== "true") {
      expect(ZANA_MASTER_MODE).toBe(false);
    }
  });
});
