// Runtime layer — the "live handles" half of the AppState-vs-runtime split
// (modeled on herdr's `PaneRuntime`; see the Track C design, C0.4).
//
// ZanaRuntime pairs a pure ZanaState (data, serializable) with the
// non-serializable runtime objects that back each agent: the spawned child
// process / pty. Handles are keyed by the SAME agent id as the pure record, so
// the two stay correlated without the pure store ever holding a process handle.
//
// Keeping handles here (not on the agent record) is what makes ZanaState
// JSON-round-trippable and unit-testable without spawning processes.

import { ZanaState, type AgentRecord } from "./state";

/**
 * Non-serializable, per-agent runtime handles. Deliberately NOT part of
 * ZanaState. Today only the spawned child process (headless) needs tracking;
 * the field is typed loosely (`any`) because it may be a Node ChildProcess or a
 * node-pty instance and this module must not hard-depend on either.
 */
export interface AgentRuntimeHandles {
  childProcess?: any;
}

export class ZanaRuntime {
  readonly state: ZanaState;
  private readonly handles: Map<string, AgentRuntimeHandles> = new Map();

  constructor(state: ZanaState = new ZanaState()) {
    this.state = state;
  }

  // ── Pure-state passthroughs (kept for call-site ergonomics) ───────────────

  registerAgent(agent: AgentRecord): AgentRecord {
    this.state.set(agent.id, agent);
    return agent;
  }

  getAgent(id: string): AgentRecord | null {
    return this.state.get(id) ?? null;
  }

  listAgents(): AgentRecord[] {
    return this.state.list();
  }

  /** Remove an agent's pure state AND drop its runtime handles together. */
  deleteAgent(id: string): boolean {
    this.handles.delete(id);
    return this.state.delete(id);
  }

  // ── Live handle management (the non-serializable half) ────────────────────

  setChildProcess(id: string, child: any): void {
    const existing = this.handles.get(id);
    if (existing) {
      existing.childProcess = child;
    } else {
      this.handles.set(id, { childProcess: child });
    }
  }

  getChildProcess(id: string): any | undefined {
    return this.handles.get(id)?.childProcess;
  }

  /** Drop the child-process handle for an agent (e.g. when parking to retry). */
  clearChildProcess(id: string): void {
    const existing = this.handles.get(id);
    if (existing) existing.childProcess = undefined;
  }
}
