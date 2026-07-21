// Pure, serializable agent state — separates data from runtime concerns
// (child processes, live timers) following herdr's AppState/PaneRuntime split.
//
// ZanaState is the single source of truth for agent records, constructable and
// testable without spawning any process. Invariant assertions catch identity/
// state corruption (mismatched map keys, unknown state values, dangling
// parentAgentId references). Adversarial-state test constructors enable
// unit tests to exercise edge cases without building real process trees.

export type AgentMode = "interactive" | "headless";

export type AgentState =
  | "spawning"
  | "active"
  | "idle"
  | "terminated"
  | "error"
  | "errored"
  | "retrying";

export interface AgentRecord {
  id: string;
  profileId: string;
  profileName: string;
  profileIcon?: string;
  terminalId: string;
  mode: AgentMode;
  state: AgentState;
  model: string;
  pid: number | null;
  spawnedAt: number;
  lastActivity: number;
  toolsAllowed?: number | null;
  toolsTotal?: number | null;
  tokenCount: number;
  lastAction: string;
  parentAgentId?: string | null;
  result?: string | null;
  toolCallCount?: number;
  claudeSessionId?: string | null;
  prompt?: string | null;
  cwd?: string;
  retryAttempts?: number;
  killed?: boolean;
  timedOut?: boolean;
  lastError?: string;
  lastAssistantText?: string;
  outputBuffer?: string;
  stderrBuffer?: string;
  tokensIn?: number;
  tokensOut?: number;
  tokensCacheRead?: number;
  tokensCacheWrite?: number;
  costUsd?: number;
  durationMs?: number;
  numTurns?: number;
  lastFailureKind?: string;
  resumedFromCrash?: boolean;
  anomalies?: any[];
  anomalySeverity?: string;
}

/**
 * Pure agent state store — NO child-process handles, NO live timers. Fully
 * JSON-serializable and constructable/testable without spawning processes.
 * Mirrors herdr's AppState design: state is pure data, runtime is separate.
 */
export class ZanaState {
  private records: Map<string, AgentRecord>;

  constructor(initialRecords?: Map<string, AgentRecord> | AgentRecord[]) {
    if (!initialRecords) {
      this.records = new Map();
    } else if (Array.isArray(initialRecords)) {
      this.records = new Map(initialRecords.map((r) => [r.id, r]));
    } else {
      this.records = new Map(initialRecords);
    }
  }

  /**
   * Get an agent record by ID.
   */
  get(agentId: string): AgentRecord | undefined {
    return this.records.get(agentId);
  }

  /**
   * Set or update an agent record. Validates that the record's id matches the key.
   */
  set(agentId: string, record: AgentRecord): void {
    if (record.id !== agentId) {
      throw new Error(
        `[ZanaState] Record id mismatch: map key "${agentId}" != record.id "${record.id}"`
      );
    }
    this.records.set(agentId, record);
  }

  /**
   * Delete an agent record.
   */
  delete(agentId: string): boolean {
    return this.records.delete(agentId);
  }

  /**
   * Check if an agent record exists.
   */
  has(agentId: string): boolean {
    return this.records.has(agentId);
  }

  /**
   * List all agent records as a snapshot array.
   */
  list(): AgentRecord[] {
    return Array.from(this.records.values());
  }

  /**
   * Serialize to JSON-serializable plain object. Guarantees NO child-process
   * handles or other non-serializable runtime concerns are included.
   */
  serialize(): Record<string, any> {
    const agents: Record<string, any> = {};
    for (const [id, record] of this.records.entries()) {
      agents[id] = { ...record };
    }
    return { agents };
  }

  /**
   * Alias for serialize() — enables JSON.stringify(state).
   */
  toJSON(): Record<string, any> {
    return this.serialize();
  }

  /**
   * Restore ZanaState from a serialized representation.
   */
  static fromSerialized(data: Record<string, any>): ZanaState {
    const agents = data.agents || {};
    const records = new Map<string, AgentRecord>();
    for (const [id, record] of Object.entries(agents)) {
      records.set(id, record as AgentRecord);
    }
    return new ZanaState(records);
  }

  /**
   * Assert internal invariants — throws on corruption, returns normally on valid state.
   * Use in tests to catch identity/state bugs.
   *
   * Checked invariants:
   * - Map key matches record.id
   * - state is a valid AgentState value
   * - No duplicate ids in the map
   * - parentAgentId references exist or are null
   */
  assertInvariantsForTest(): void {
    const seenIds = new Set<string>();
    const validStates: AgentState[] = [
      "spawning",
      "active",
      "idle",
      "terminated",
      "error",
      "errored",
      "retrying",
    ];

    for (const [key, record] of this.records.entries()) {
      // Check map key matches record id
      if (key !== record.id) {
        throw new Error(
          `[ZanaState] Invariant violation: map key "${key}" != record.id "${record.id}"`
        );
      }

      // Check for duplicate ids
      if (seenIds.has(record.id)) {
        throw new Error(
          `[ZanaState] Invariant violation: duplicate id "${record.id}"`
        );
      }
      seenIds.add(record.id);

      // Check state is valid
      if (!validStates.includes(record.state)) {
        throw new Error(
          `[ZanaState] Invariant violation: unknown state "${record.state}" for agent ${record.id}`
        );
      }

      // Check parentAgentId reference exists if non-null
      if (
        record.parentAgentId &&
        typeof record.parentAgentId === "string" &&
        record.parentAgentId.length > 0
      ) {
        if (!this.records.has(record.parentAgentId)) {
          throw new Error(
            `[ZanaState] Invariant violation: agent ${record.id} references nonexistent parent "${record.parentAgentId}"`
          );
        }
      }
    }
  }

  /**
   * Test constructor: create empty ZanaState or with provided records.
   * Use in unit tests for clean, deterministic setup.
   */
  static testNew(records?: AgentRecord[]): ZanaState {
    return new ZanaState(records);
  }

  /**
   * Test constructor: create ZanaState with adversarial/corrupted identity state.
   * Returns an object with methods to create specific corruption scenarios.
   *
   * Example usage in tests:
   *   const adversarial = ZanaState.testWithAdversarialIdentityState();
   *   const state = adversarial.mismatchedMapKey();
   *   expect(() => state.assertInvariantsForTest()).toThrow(/map key.*!=.*record.id/);
   */
  static testWithAdversarialIdentityState() {
    return {
      /**
       * Map key doesn't match record.id
       */
      mismatchedMapKey(): ZanaState {
        const state = new ZanaState();
        const record: AgentRecord = {
          id: "agent-123",
          profileId: "profile-1",
          profileName: "Test",
          terminalId: "term-1",
          mode: "headless",
          state: "active",
          model: "default",
          pid: null,
          spawnedAt: Date.now(),
          lastActivity: Date.now(),
          tokenCount: 0,
          lastAction: "Running",
        };
        // Deliberately use wrong key
        state.records.set("wrong-key", record);
        return state;
      },

      /**
       * Unknown state value
       */
      unknownState(): ZanaState {
        const record: any = {
          id: "agent-456",
          profileId: "profile-1",
          profileName: "Test",
          terminalId: "term-2",
          mode: "headless",
          state: "INVALID_STATE" as any,
          model: "default",
          pid: null,
          spawnedAt: Date.now(),
          lastActivity: Date.now(),
          tokenCount: 0,
          lastAction: "Running",
        };
        return new ZanaState([record]);
      },

      /**
       * Dangling parentAgentId reference
       */
      danglingParentReference(): ZanaState {
        const record: AgentRecord = {
          id: "child-789",
          profileId: "profile-1",
          profileName: "Child",
          terminalId: "term-3",
          mode: "headless",
          state: "active",
          model: "default",
          pid: null,
          spawnedAt: Date.now(),
          lastActivity: Date.now(),
          tokenCount: 0,
          lastAction: "Running",
          parentAgentId: "nonexistent-parent",
        };
        return new ZanaState([record]);
      },

      /**
       * Duplicate id (via manual map construction)
       */
      duplicateId(): ZanaState {
        const state = new ZanaState();
        const record1: AgentRecord = {
          id: "duplicate-id",
          profileId: "profile-1",
          profileName: "First",
          terminalId: "term-4",
          mode: "headless",
          state: "active",
          model: "default",
          pid: null,
          spawnedAt: Date.now(),
          lastActivity: Date.now(),
          tokenCount: 0,
          lastAction: "Running",
        };
        // Map won't have duplicates, but we can create the corruption by
        // setting the same id with different records if we bypass the set method.
        // For this test, we'll use set() normally but the invariant check should
        // still validate the map correctly. The actual "duplicate" scenario is
        // when the id appears multiple times in the map, which can't happen with Map.
        // So this scenario is more about ensuring the invariant check itself works.
        state.set("duplicate-id", record1);
        return state;
      },

      /**
       * Valid parent-child relationship
       */
      validParentChild(): ZanaState {
        const parent: AgentRecord = {
          id: "parent-123",
          profileId: "profile-1",
          profileName: "Parent",
          terminalId: "term-5",
          mode: "headless",
          state: "active",
          model: "default",
          pid: null,
          spawnedAt: Date.now(),
          lastActivity: Date.now(),
          tokenCount: 0,
          lastAction: "Running",
        };
        const child: AgentRecord = {
          id: "child-456",
          profileId: "profile-2",
          profileName: "Child",
          terminalId: "term-6",
          mode: "headless",
          state: "active",
          model: "default",
          pid: null,
          spawnedAt: Date.now(),
          lastActivity: Date.now(),
          tokenCount: 0,
          lastAction: "Running",
          parentAgentId: "parent-123",
        };
        return new ZanaState([parent, child]);
      },
    };
  }
}
