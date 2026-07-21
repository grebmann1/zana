// Agent lifecycle: spawn (interactive + headless), kill, status, change-listeners,
// probe-overload state, and load-gate.
//
// Module-level state lives here (the agents Map, changeListeners, snapshotTimer,
// spawnOverloadStreaks) and is the single source of truth shared across the
// other agents/* split modules (dispatch, team-runtime, probe-agent). The thin
// manager.ts facade re-exports the public surface from this file.

import { buildInteractiveCommand, spawnHeadless } from "./spawner";
import { selectModel } from "./model-router";
import { classifySpawnError, isTransientFailure } from "./error-classifier";
import type { ProbeFailureKind } from "./error-classifier";
import { ZanaState, type AgentRecord } from "./state";
import * as crypto from "node:crypto";
import * as os from "node:os";
import * as persistence from "../persistence";
import { bus, EVENTS } from "@zana-ai/contracts";
import * as eventLog from "../events/log";
import { MAX_CONCURRENT_AGENTS } from "@zana-ai/contracts";
import * as moduleConfig from "../modules/config";

// Lazy-load pty-host only when interactive mode is needed (requires node-pty native module)
let _ptyHost: any = null;
function getPtyHost() {
  if (!_ptyHost) {
    try {
      _ptyHost = require("./pty-host");
    } catch (err: any) {
      throw new Error(
        `pty-host unavailable (node-pty not installed). Interactive mode requires node-pty. Error: ${err.message}`
      );
    }
  }
  return _ptyHost;
}

export function getMaxConcurrentAgents() {
  const cfg = moduleConfig.get();
  return Number(process.env.ZANA_MAX_WORKERS) || cfg?.system?.maxConcurrentAgents || MAX_CONCURRENT_AGENTS;
}

/**
 * Resource gate. severity="soft" (default) blocks individual agent spawns
 * when load exceeds cpuLoadThreshold * cores. severity="hard" only blocks
 * when load exceeds cpuLoadHardCap * cores — used for whole-team starts,
 * which represent multi-agent commitments and should refuse outright on
 * a melted box rather than partially commit. Returns null when ok, or a
 * human-readable reason string.
 */
export function checkSystemResources(severity: "soft" | "hard" = "soft") {
  const cfg = moduleConfig.get()?.system;
  if (cfg?.cpuGateEnabled !== true) return null; // gate off by default; opt in via system.cpuGateEnabled
  const cpuSoft = cfg?.cpuLoadThreshold ?? 4.0;
  const cpuHard = cfg?.cpuLoadHardCap ?? 8.0;
  const factor = severity === "hard" ? cpuHard : cpuSoft;

  const load1m = os.loadavg()[0];
  const cpuCount = os.cpus().length;
  const maxLoad = cpuCount * factor;
  if (load1m > maxLoad) {
    return `CPU load too high: ${load1m.toFixed(2)} exceeds ${severity} threshold ${maxLoad.toFixed(2)} (${cpuCount} cores x ${(factor * 100).toFixed(0)}%)`;
  }

  return null;
}

/**
 * Per-parent overload streak counter. When the daemon repeatedly refuses
 * a parent's spawns due to soft-load throttling, we eventually return a
 * TERMINAL error (rather than the same retryable one) so the orchestrator
 * knows to stop burning turns. Cleared on any successful spawn from that
 * parent. Top-level (parentAgentId=null) requests share the "" key.
 */
export const spawnOverloadStreaks = new Map<string, number>();

export function recordSpawnOverload(parentAgentId: string | null | undefined) {
  const key = parentAgentId || "";
  spawnOverloadStreaks.set(key, (spawnOverloadStreaks.get(key) || 0) + 1);
  return spawnOverloadStreaks.get(key) || 0;
}

export function clearSpawnOverloadStreak(parentAgentId: string | null | undefined) {
  const key = parentAgentId || "";
  spawnOverloadStreaks.delete(key);
}

export function getSpawnThrottleStreakLimit() {
  const cfg = moduleConfig.get()?.system;
  return cfg?.spawnThrottleStreakLimit ?? 5;
}

// ── Transient-error retry policy ────────────────────────────────────────────
// A headless worker that exits nonzero from a TRANSIENT failure (rate-limit /
// 529 overload / network blip) is re-spawned with `--resume <sessionId>` after
// a backoff, preserving its conversation. Structural failures (auth/quota/
// misconfig) and exhausted attempts terminate as before. Mirrors the resilience
// behavior in claude-unleashed's daemon (parks → backoff → `claude --resume`).
//
// Defaults: 3 attempts, 30s / 2m / 8m backoff. Tunable via system config.
const DEFAULT_RETRY_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BACKOFF_MS = [30_000, 120_000, 480_000];

export function getTransientRetryMaxAttempts(): number {
  const cfg = moduleConfig.get()?.system;
  const v = cfg?.transientRetryMaxAttempts;
  return typeof v === "number" && v >= 0 ? v : DEFAULT_RETRY_MAX_ATTEMPTS;
}

export function getTransientRetryBackoffMs(attempt: number): number {
  const cfg = moduleConfig.get()?.system;
  const ladder = Array.isArray(cfg?.transientRetryBackoffMs) && cfg.transientRetryBackoffMs.length > 0
    ? cfg.transientRetryBackoffMs
    : DEFAULT_RETRY_BACKOFF_MS;
  // Clamp to the last rung for attempts beyond the ladder length.
  const idx = Math.min(attempt, ladder.length - 1);
  const ms = ladder[idx];
  return typeof ms === "number" && ms >= 0 ? ms : DEFAULT_RETRY_BACKOFF_MS[DEFAULT_RETRY_BACKOFF_MS.length - 1];
}

// Test seam: the backoff timer. Overridable so unit tests can fire the retry
// synchronously instead of waiting 30s. Defaults to real setTimeout.
let _retryScheduler: (fn: () => void, ms: number) => void = (fn, ms) => {
  const t = setTimeout(fn, ms);
  // Don't let a pending retry keep the daemon process alive on shutdown.
  if (typeof (t as any).unref === "function") (t as any).unref();
};
export function _setRetryScheduler(fn: (cb: () => void, ms: number) => void) {
  _retryScheduler = fn;
}
export function _resetRetryScheduler() {
  _retryScheduler = (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (typeof (t as any).unref === "function") (t as any).unref();
  };
}

// Pure ZanaState holds all agent records. Runtime childProcess handles are
// stored in a separate side-table (childProcesses) so the pure state is
// JSON-serializable and testable without spawning processes. This mirrors
// herdr's AppState (pure data) vs PaneRuntime (live handles) split.
const state = new ZanaState();
const childProcesses = new Map<string, any>();

// The synthetic key that merges the runtime child-process handle into an agent
// view. It lives in the childProcesses side-table, NEVER in the pure record, so
// ZanaState stays JSON-serializable. Every read/write of this key on a view is
// routed to the side-table; all OTHER keys pass straight through to the record.
const CHILD_PROCESS_KEY = "childProcess";

// Build a write-through Proxy over the ACTUAL AgentRecord stored in ZanaState.
// Because ZanaState's Map holds records by reference, in-place mutation through
// the proxy (`agent.result = ...`, `agent.state = "terminated"`, `agent.pid =
// ...`) lands directly on the record, so state.serialize() reflects it
// immediately — the "single source of truth" contract. The lone exception is
// `childProcess`, which reads/writes the childProcesses side-table so the live
// handle never enters the pure/serializable state.
function makeAgentView(agentId: string, record: AgentRecord): any {
  return new Proxy(record, {
    get(target, prop, receiver) {
      if (prop === CHILD_PROCESS_KEY) return childProcesses.get(agentId);
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value, receiver) {
      if (prop === CHILD_PROCESS_KEY) {
        if (value) {
          childProcesses.set(agentId, value);
        } else {
          childProcesses.delete(agentId);
        }
        return true;
      }
      return Reflect.set(target, prop, value, receiver);
    },
    has(target, prop) {
      if (prop === CHILD_PROCESS_KEY) return childProcesses.has(agentId);
      return Reflect.has(target, prop);
    },
    deleteProperty(target, prop) {
      if (prop === CHILD_PROCESS_KEY) {
        childProcesses.delete(agentId);
        return true;
      }
      return Reflect.deleteProperty(target, prop);
    },
    ownKeys(target) {
      const keys = Reflect.ownKeys(target);
      // Surface childProcess for spread/enumeration only when a handle exists,
      // so `const { childProcess, ...pure } = agent` and Object.keys() behave
      // like the old merged-object view.
      if (childProcesses.has(agentId) && !keys.includes(CHILD_PROCESS_KEY)) {
        keys.push(CHILD_PROCESS_KEY);
      }
      return keys;
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === CHILD_PROCESS_KEY) {
        if (!childProcesses.has(agentId)) return undefined;
        // configurable:true is required by the Proxy invariants for a key that
        // is not an own property of the target object.
        return {
          value: childProcesses.get(agentId),
          writable: true,
          enumerable: true,
          configurable: true,
        };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

// Cache of write-through views, keyed by agentId, so repeated get()/values()
// return a stable proxy reference. The cache self-heals if the underlying
// record object is replaced (e.g. by set()): a cached view is reused only while
// it still wraps the record currently held in ZanaState.
const agentViewCache = new Map<string, { record: AgentRecord; view: any }>();

function getAgentView(agentId: string, record: AgentRecord): any {
  const cached = agentViewCache.get(agentId);
  if (cached && cached.record === record) return cached.view;
  const view = makeAgentView(agentId, record);
  agentViewCache.set(agentId, { record, view });
  return view;
}

// agents is a Map-compatible view that merges pure state + runtime handles so
// existing call sites (get/set/delete/values) continue working unchanged. Views
// are write-through proxies: EVERY field mutation (except childProcess) persists
// into ZanaState, so serialize() never returns a stale snapshot.
const agents = {
  get(agentId: string): any {
    const record = state.get(agentId);
    if (!record) return undefined;
    return getAgentView(agentId, record);
  },
  set(agentId: string, agent: any): void {
    // Extract childProcess if present and store it separately so it never
    // enters the pure record or its JSON serialization.
    const { childProcess, ...pureRecord } = agent;
    state.set(agentId, pureRecord as AgentRecord);
    if (childProcess) {
      childProcesses.set(agentId, childProcess);
    } else {
      childProcesses.delete(agentId);
    }
    // Invalidate cache so next get() wraps the freshly-stored record.
    agentViewCache.delete(agentId);
  },
  delete(agentId: string): boolean {
    childProcesses.delete(agentId);
    agentViewCache.delete(agentId);
    return state.delete(agentId);
  },
  values(): IterableIterator<any> {
    // Yield the same write-through proxies get() returns, so mutating a
    // values() element persists into ZanaState too.
    const views = state.list().map((record) => getAgentView(record.id, record));
    return views.values();
  },
};

// Test seam: expose state and childProcesses for test assertions.
export function _getStateForTest() {
  return { state, childProcesses };
}

// [A2 HOOK POINT] Agent status transitions (`agent.state = ...`) — kept as
// explicit, un-renamed assignments so ticket A2 can slot a
// `notifyStatusChange(agentId, state, metadata)` call in next to each without
// restructuring this module. The transition sites are:
//   - spawnInteractive:      "spawning" -> "active"           (deferred PTY write)
//   - updateAgentFromHook:   -> "idle" / "active" / "terminated" (Stop / SessionStart / SessionEnd)
//   - killAgent:             -> "terminated"
//   - launchHeadlessChild:   -> "error" (spawn/stream failure)
//   - headless exit handler: -> "terminated" (code 0) / "errored" (non-zero)
//   - maybeScheduleTransientRetry: -> "retrying"
// A2: hook after each assignment, before the corresponding notifyChange().

let changeListeners: Array<(snapshot: any[]) => void> = [];

let snapshotTimer: any = null;

function notifyChange() {
  const snapshot = listAgents();
  for (const cb of changeListeners) {
    try {
      cb(snapshot);
    } catch (err: any) {
      console.warn("[agent-manager] listener callback error:", err.message || err);
    }
  }
  // Debounced snapshot to disk
  if (!snapshotTimer) {
    snapshotTimer = setTimeout(() => {
      snapshotTimer = null;
      persistence.snapshotAgents(listAgents());
    }, 2000);
  }
}

export function spawnInteractive(profile: any, options: any = {}) {
  const agentId = crypto.randomUUID();
  const terminalId = options.terminalId || `zana-${agentId.slice(0, 8)}`;
  const cwd = options.cwd || profile.defaultCwd || process.env.HOME;

  const { command, args } = buildInteractiveCommand(profile, {
    name: `${profile.displayName} [${agentId.slice(0, 6)}]`,
    ...options,
  });

  // Spawn terminal first
  getPtyHost().spawnTerminal({
    terminalId,
    cwd,
    cols: options.cols || 120,
    rows: options.rows || 30,
  });

  const agent = {
    id: agentId,
    profileId: profile.id,
    profileName: profile.displayName,
    profileIcon: profile.icon || "🤖",
    terminalId,
    mode: "interactive",
    state: "spawning",
    model: profile.model || "default",
    pid: null,
    spawnedAt: Date.now(),
    lastActivity: Date.now(),
    toolsAllowed: profile.allowedTools?.length || null,
    toolsTotal: null,
    tokenCount: 0,
    lastAction: "Initializing...",
  };

  agents.set(agentId, agent);

  // Send the claude command to the PTY
  const fullCommand = `${command} ${args.map((a: string) => a.includes(" ") ? `"${a}"` : a).join(" ")}\n`;

  setTimeout(() => {
    getPtyHost().writeTerminal(terminalId, fullCommand);
    // Get the cached agent view so mutations persist
    const agentView = agents.get(agentId)!;
    agentView.state = "active";
    agentView.lastAction = "Claude session started";
    agentView.lastActivity = Date.now();
    notifyChange();
  }, 300);

  notifyChange();
  bus.emit(EVENTS.AGENT_SPAWNED, { agentId, profileId: profile.id, mode: "interactive" });

  return { agentId, terminalId };
}

export function updateAgentFromHook(payload: any) {
  const terminalId = payload.zana_terminal_id;
  if (!terminalId) return;

  const agent = Array.from(agents.values()).find(
    (a) => a.terminalId === terminalId,
  );
  if (!agent) return;

  agent.lastActivity = Date.now();

  const event = payload.hook_event_name;
  if (event === "PreToolUse" || event === "PostToolUse") {
    const toolName = payload.tool_name || payload.tool?.name || "unknown";
    agent.lastAction = `${event === "PreToolUse" ? "Running" : "Completed"}: ${toolName}`;
  } else if (event === "Stop") {
    agent.state = "idle";
    agent.lastAction = "Waiting for input...";
  } else if (event === "SessionStart") {
    agent.state = "active";
    agent.lastAction = "Session started";
  } else if (event === "SessionEnd") {
    agent.state = "terminated";
    agent.lastAction = "Session ended";
  }

  bus.emit(EVENTS.AGENT_HOOK, {
    agentId: agent.id,
    zana_terminal_id: terminalId,
    hook_event_name: event,
    tool_name: payload.tool_name || payload.tool?.name,
    tool_input: payload.tool_input,
    duration_ms: payload.duration_ms,
  });

  notifyChange();
}

/**
 * Signal a headless child AND its descendants. Headless agents are spawned
 * `detached` (see spawner.ts), so the child leads its own process group whose
 * pgid equals its pid. Killing the negative pid (`-pid`) signals the whole
 * group — the claude CLI's own children (MCP servers, tool subprocesses) die
 * with it instead of being orphaned. Falls back to a direct child.kill() if
 * the group signal fails (e.g. Windows, or the group already gone). Both
 * branches are best-effort: a dead process throws ESRCH, which we swallow.
 */
function signalChildTree(child: any, sig: NodeJS.Signals) {
  if (typeof child.pid === "number" && process.platform !== "win32") {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // group gone or never formed — fall through to the direct kill
    }
  }
  try {
    child.kill(sig);
  } catch {}
}

export function killAgent(agentId: string) {
  const agent = agents.get(agentId);
  if (!agent) return false;

  // Mark as killed so the headless child's close-handler suppresses its own
  // (completed/errored) AGENT_TERMINATED emit — we emit reason:"killed" here.
  agent.killed = true;

  // Headless agents own a real child process. Interactive agents are driven
  // through a PTY. Kill whichever this agent actually has — the old code only
  // handled the PTY path, so killing a headless agent was a silent no-op and
  // the process kept running (user could interrupt but not kill).
  const child = agent.childProcess;
  if (child) {
    signalChildTree(child, "SIGTERM");
    // Escalate to SIGKILL if SIGTERM didn't bring it down within the grace window.
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        signalChildTree(child, "SIGKILL");
      }
    }, 5000);
  } else if (agent.mode === "interactive" && agent.terminalId) {
    // Only interactive agents are PTY-backed. A headless agent parked in
    // "retrying" has childProcess=null and a zana-hl-* terminalId that was
    // never a PTY — routing it here would load node-pty (throwing on a
    // headless-only daemon) to kill a terminal that doesn't exist. The
    // `agent.killed` flag set above is what actually cancels its pending
    // retry (see maybeScheduleTransientRetry's guard).
    getPtyHost().killTerminal(agent.terminalId);
  }

  agent.state = "terminated";
  agent.lastAction = "Killed by user";
  notifyChange();
  emitTerminated(agentId, agent.profileId, "killed", {
    exitReason: "killed",
    outputProduced: agentProducedOutput(agent),
    toolCallCount: agent.toolCallCount || 0,
    ...(typeof agent.lastError === "string" && agent.lastError.length > 0
      ? { lastError: agent.lastError }
      : {}),
  });

  setTimeout(() => {
    agents.delete(agentId);
    notifyChange();
  }, 3000);

  return true;
}

export function getAgent(agentId: string) {
  return agents.get(agentId) || null;
}

export function listAgents() {
  return Array.from(agents.values());
}

export function writeToAgent(agentId: string, jsonMessage: any) {
  const agent = agents.get(agentId);
  if (!agent?.childProcess?.stdin?.writable) return false;
  agent.childProcess.stdin.write(JSON.stringify(jsonMessage) + "\n");
  return true;
}

export function onAgentsChange(cb: (snapshot: any[]) => void) {
  changeListeners.push(cb);
  return () => {
    changeListeners = changeListeners.filter((l) => l !== cb);
  };
}

// Normalized, orchestrator-facing exit reason. Distinct from `reason` (the
// legacy bus discriminator consumers already switch on) — this is the
// additive, retry-decidable classification requested by the silent-failure
// fix. `success` covers a clean code-0 finish even when it produced NO output;
// callers disambiguate that "silent success" from a real result via the
// companion `outputProduced` flag on the same payload.
export type AgentExitReason =
  | "success"
  | "error"
  | "timeout"
  | "permission_denied"
  | "killed";

// Redact obvious secret material from a string before it is persisted into the
// AGENT_TERMINATED event / events.ndjson / SSE. Child stderr (Claude CLI + tool
// auth failures) can echo API keys and bearer tokens; captured verbatim they
// would leak into the durable event stream. Conservative, pattern-based — the
// classifier only needs the surrounding phrasing (401/403/EACCES), not the
// secret itself, so redaction does not weaken computeExitReason.
export function redactSecrets(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  return text
    // Anthropic-style keys and generic sk-/pk- prefixed tokens.
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    // Bearer <token> / Authorization headers.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    // key=/token=/secret=/password=/authorization= value pairs. Redacts the
    // value only; leaves the surrounding prose (which the classifier reads).
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\b(\s*[:=]\s*)("?)[^\s"'&]{6,}\3/gi,
      (_m, k, sep) => `${k}${sep}[REDACTED]`);
}

// Did the agent produce any usable output before terminating? A code-0 finish
// with outputProduced=false is the "silent success" the idle_notification path
// could not previously surface — orchestrators can now retry / flag it.
export function agentProducedOutput(agent: any): boolean {
  const r = agent?.result;
  if (typeof r === "string" && r.trim().length > 0) return true;
  const a = agent?.lastAssistantText;
  if (typeof a === "string" && a.trim().length > 0) return true;
  return false;
}

// Map a just-exited agent record + its OS exit code to the normalized exit
// reason. Order matters: a deliberate kill and an idle-timeout kill both exit
// via signal (code null), so those flags win over the generic error bucket.
export function computeExitReason(agent: any, code: number | null): AgentExitReason {
  if (agent?.killed) return "killed";
  if (agent?.timedOut) return "timeout";
  if (code === 0) return "success";
  const errText = [agent?.stderrBuffer, agent?.lastError, agent?.lastAction, agent?.outputBuffer]
    .filter((s: any) => typeof s === "string" && s.length > 0)
    .join("\n");
  if (errText) {
    if (/permission[\s._-]*denied|not[\s._-]*permitted|operation[\s._-]*not[\s._-]*permitted|EACCES/i.test(errText)) {
      return "permission_denied";
    }
    if (classifySpawnError(errText) === "auth") return "permission_denied";
  }
  return "error";
}

// emitTerminated — single source of truth for the AGENT_TERMINATED payload
// shape. Multiple consumers depend on this exact shape (work/tickets/watcher,
// scheduling/service, intelligence/goap-planner, background-workers,
// server/api/sse-broadcaster, events/stats-engine).
//
// The exitReason/lastError/outputProduced/toolCallCount fields are ADDITIVE and
// optional — existing consumers that only read reason/exitCode/output are
// untouched. They carry the structured exit state so an orchestrator can tell a
// silent success (exitReason:"success", outputProduced:false) apart from an
// error / timeout / permission_denied / killed run.
export function emitTerminated(
  agentId: string,
  profileId: string,
  reason: "completed" | "errored" | "spawn-error" | "killed",
  extra: {
    exitCode?: number | null;
    output?: string | null;
    error?: string;
    exitReason?: AgentExitReason;
    lastError?: string;
    outputProduced?: boolean;
    toolCallCount?: number;
  } = {}
) {
  bus.emit(EVENTS.AGENT_TERMINATED, { agentId, profileId, reason, ...extra });
}

// persistAgentRun — writes the terminated agent's record to
// <projectDir>/runs/<agentId>.json so it survives daemon restarts. Without
// this the schedule history's agentId pointer dangles after a restart.
// Errors are swallowed (warned) — persistence failure must never block
// termination dispatch.
export function persistAgentRun(agent: any, exitCode: number | null) {
  try {
    const fsMod = require("node:fs");
    const pathMod = require("node:path");
    const workspaceContext = require("@zana-ai/contracts");
    const runsDir = workspaceContext.getProjectPaths().runsDir;
    fsMod.mkdirSync(runsDir, { recursive: true });

    // Truncate runaway result text (e.g. an agent stuck in a loop) before serializing.
    const MAX_RESULT_BYTES = 100 * 1024;
    const { childProcess: _omit, ...serializable } = agent;
    const trimmedResult =
      typeof serializable.result === "string" && serializable.result.length > MAX_RESULT_BYTES
        ? serializable.result.slice(0, MAX_RESULT_BYTES) + `\n…[truncated ${serializable.result.length - MAX_RESULT_BYTES} chars]`
        : serializable.result;

    const record = {
      ...serializable,
      result: trimmedResult,
      terminatedAt: new Date().toISOString(),
      exitCode,
    };
    fsMod.writeFileSync(
      pathMod.join(runsDir, `${agent.id}.json`),
      JSON.stringify(record, null, 2),
      "utf8"
    );
  } catch (err: any) {
    console.warn(`[agent-manager] failed to persist run record for ${agent.id}: ${err?.message || err}`);
  }
}

/**
 * Spawn an agent in headless mode (one-shot, no PTY).
 * The agent record is stored internally and accessible via getAgent(agentId).
 */
export function spawnHeadlessAgent(profile: any, options: any = {}) {
  const agentId = crypto.randomUUID();
  const terminalId = options.terminalId || `zana-hl-${agentId.slice(0, 8)}`;
  const cwd = options.cwd || profile.defaultCwd || process.env.HOME;

  // 3-tier model routing: auto-select cheapest capable model
  const routedModel = selectModel(options.prompt, {
    category: profile.category,
    model: profile.model,
  });
  const routedProfile = profile.model ? profile : { ...profile, model: routedModel };

  const agent: any = {
    id: agentId,
    profileId: profile.id,
    profileName: profile.displayName,
    profileIcon: profile.icon || "🤖",
    terminalId,
    mode: "headless",
    state: "active",
    model: routedProfile.model || "default",
    pid: null,
    spawnedAt: Date.now(),
    lastActivity: Date.now(),
    toolsAllowed: profile.allowedTools?.length || null,
    toolsTotal: null,
    tokenCount: 0,
    lastAction: "Running headless...",
    parentAgentId: options.parentAgentId || null,
    result: null,
    // Additive tool-call tally for the structured exit channel. Incremented per
    // stream-json tool_use block (see launchHeadlessChild's stdout handler).
    // Defaults to 0 so a run that made no tool calls reads as toolCallCount:0 —
    // the load-bearing "silent success" signal (code 0 + no output + 0 calls).
    toolCallCount: 0,
    // --- resume / retry bookkeeping ---
    // claudeSessionId is populated from the stream-json init frame below; the
    // prompt + cwd are retained so a transient-error retry or boot-time crash
    // recovery can re-spawn this exact worker with `--resume`.
    claudeSessionId: null,
    prompt: options.prompt ?? null,
    cwd,
    retryAttempts: 0,
  };

  agents.set(agentId, agent);

  // Spawn (or re-spawn, on transient-error retry) the underlying claude child
  // and attach all stream/exit monitors. Factored into launchHeadlessChild so a
  // retry re-runs the exact same wiring against a fresh child, reusing the
  // captured session id via `--resume`.
  launchHeadlessChild(agents.get(agentId)!, routedProfile, options, { resume: false });

  notifyChange();
  bus.emit(EVENTS.AGENT_SPAWNED, { agentId, profileId: profile.id, mode: "headless" });

  return { agentId, terminalId };
}

/**
 * Boot-time crash recovery: re-spawn a headless worker that died when a
 * previous daemon crashed, resuming its claude conversation via
 * `--resume <claudeSessionId>`. Driven by persistence.recoverOrphanedAgents()'s
 * "resumable" bucket (dead pid, headless, has session id + prompt).
 *
 * Rebuilds a fresh agent record from the snapshot (a new id — the dead one is
 * gone) and relaunches with the captured session so the work continues instead
 * of being abandoned. Returns the new agentId, or null if the snapshot lacks
 * the data needed to resume.
 */
export function resumeHeadlessAgent(snapshot: any) {
  if (!snapshot?.claudeSessionId || !snapshot?.prompt) return null;

  const agentId = crypto.randomUUID();
  const terminalId = snapshot.terminalId || `zana-hl-${agentId.slice(0, 8)}`;
  const cwd = snapshot.cwd || process.env.HOME;
  const routedProfile = {
    id: snapshot.profileId,
    displayName: snapshot.profileName || snapshot.profileId,
    model: snapshot.model || undefined,
  };
  const options = { prompt: snapshot.prompt, cwd, terminalId, parentAgentId: snapshot.parentAgentId || null };

  const agent: any = {
    id: agentId,
    profileId: snapshot.profileId,
    profileName: snapshot.profileName || snapshot.profileId,
    profileIcon: "🤖",
    terminalId,
    mode: "headless",
    state: "active",
    model: snapshot.model || "default",
    pid: null,
    spawnedAt: Date.now(),
    lastActivity: Date.now(),
    toolsAllowed: null,
    toolsTotal: null,
    tokenCount: 0,
    lastAction: "Resuming after daemon restart...",
    parentAgentId: snapshot.parentAgentId || null,
    result: null,
    // Fresh tally on a crash-resume — the counter is per-child-process, and the
    // pre-crash count wasn't persisted. Defaults to 0 (see spawnHeadlessAgent).
    toolCallCount: 0,
    claudeSessionId: snapshot.claudeSessionId,
    prompt: snapshot.prompt,
    cwd,
    // Carry forward the prior retry count so a worker that crashed mid-retry
    // doesn't get a fresh full budget on every daemon restart.
    retryAttempts: snapshot.retryAttempts ?? 0,
    resumedFromCrash: true,
  };

  agents.set(agentId, agent);
  launchHeadlessChild(agents.get(agentId)!, routedProfile, options, { resume: true });
  notifyChange();
  bus.emit(EVENTS.AGENT_SPAWNED, { agentId, profileId: snapshot.profileId, mode: "headless", resumed: true });

  return agentId;
}

// Spawn the claude child for a headless agent record and wire up stdout/stderr
// parsing, the inactivity timeout, and the exit handler (which drives the
// transient-error retry loop). Called once on initial spawn and again per
// retry. On a retry, `opts.resume` is true and the agent's captured
// `claudeSessionId` is passed through so the conversation is preserved.
function launchHeadlessChild(
  agent: any,
  routedProfile: any,
  options: any,
  opts: { resume: boolean },
) {
  const agentId = agent.id;
  const profileId = agent.profileId;

  // On a `--resume` re-spawn the prior transcript (which already holds the
  // original task and whatever progress was made before the transient failure)
  // is replayed from disk. Re-sending the ORIGINAL prompt as the next turn
  // would re-ask the whole task on top of that progress; instead send a short
  // continuation nudge so the worker picks up where it left off. A cold spawn
  // sends the real prompt as before.
  const RESUME_NUDGE = "Continue the task from where you left off before the interruption.";
  const child = spawnHeadless(routedProfile, {
    name: `${agent.profileName} [${agentId.slice(0, 6)}]`,
    cwd: agent.cwd,
    prompt: opts.resume ? RESUME_NUDGE : options.prompt,
    terminalId: agent.terminalId,
    profileId,
    multiTurn: options.multiTurn || false,
    resumeSessionId: opts.resume ? agent.claudeSessionId || undefined : undefined,
  });

  agent.pid = child.pid;
  agent.childProcess = child;
  // Fresh stdout buffer per (re)spawn — a retry starts a new transcript.
  let outputBuffer = "";
  agent.outputBuffer = "";
  // The claude CLI writes API errors (429/529/transport) to STDERR, not the
  // stream-json stdout. Accumulate it untruncated so the transient-error
  // classifier at close time sees the real error text (agent.lastAction is
  // only an 80-char stamp — too lossy to classify on). Bounded to avoid
  // unbounded growth on a chatty stderr.
  let stderrBuffer = "";
  agent.stderrBuffer = "";

  child.stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    outputBuffer += text;
    agent.outputBuffer = outputBuffer;
    agent.lastActivity = Date.now();

    // Parse stream-json lines for status
    const lines = text.split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const msg = JSON.parse(line);
        // The first stream-json line is the init/system frame carrying the
        // claude session id. Capture it so a transient-error retry (and
        // boot-time crash recovery) can re-spawn this worker with
        // `--resume <id>` and preserve the conversation. Older CLIs put it on
        // the top-level `session_id`; tolerate both shapes.
        if (agent.claudeSessionId == null) {
          const sid = msg.session_id || msg.sessionId;
          if (typeof sid === "string" && sid.length > 0) {
            agent.claudeSessionId = sid;
          }
        }
        if (msg.type === "assistant" && msg.message?.content) {
          const textBlocks = msg.message.content.filter((b: any) => b.type === "text");
          if (textBlocks.length > 0) {
            // Streaming chunks land on lastAssistantText so callers reading
            // `agent.result` see the FINAL result emitted on type:"result"
            // (or null if the stream tore before that). Prior code overwrote
            // agent.result here too, which made `result` mean "most recent
            // narration" — misled team_status during dogfooding.
            agent.lastAssistantText = textBlocks.map((b: any) => b.text).join("\n");
          }
          // Headless agents never POST hooks back to the daemon, so the
          // interactive event path (hook-server -> eventLog.append at
          // core.ts) never fires for them and events.ndjson stays empty.
          // The stream-json assistant turn carries tool_use blocks — treat
          // each as the PostToolUse-equivalent moment and feed BOTH sinks the
          // interactive path feeds: the bus (work/tracker -> stats-engine) and
          // eventLog (events.ndjson + per-agent agents/<terminalId>.ndjson).
          const toolUseBlocks = msg.message.content.filter((b: any) => b.type === "tool_use");
          // Count every tool call for the structured exit channel. This is the
          // only seam headless agents surface tool activity on (they POST no
          // hooks), so it's where toolCallCount is tallied.
          if (toolUseBlocks.length > 0) {
            agent.toolCallCount = (agent.toolCallCount || 0) + toolUseBlocks.length;
          }
          for (const b of toolUseBlocks) {
            const hookPayload = {
              agentId: agent.id,
              zana_terminal_id: agent.terminalId,
              hook_event_name: "PostToolUse",
              tool_name: b.name,
              tool_input: b.input,
            };
            bus.emit(EVENTS.AGENT_HOOK, hookPayload);
            eventLog.append(hookPayload);
          }
        }
        if (msg.type === "result") {
          if (msg.result) agent.result = msg.result;
          if (msg.usage) {
            agent.tokensIn = msg.usage.input_tokens || 0;
            agent.tokensOut = msg.usage.output_tokens || 0;
            agent.tokensCacheRead = msg.usage.cache_read_input_tokens || 0;
            agent.tokensCacheWrite = msg.usage.cache_creation_input_tokens || 0;
          }
          if (typeof msg.total_cost_usd === "number") agent.costUsd = msg.total_cost_usd;
          if (typeof msg.duration_ms === "number") agent.durationMs = msg.duration_ms;
          if (typeof msg.num_turns === "number") agent.numTurns = msg.num_turns;
        }
      } catch (err) {
        // Non-JSON lines from stdout are normal (e.g. progress indicators)
      }
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    // Keep the last ~8KB of stderr — enough to hold an API error message for
    // transient-failure classification without growing without bound.
    stderrBuffer = (stderrBuffer + text).slice(-8192);
    agent.stderrBuffer = stderrBuffer;
    if (text.includes("error") || text.includes("Error")) {
      agent.lastAction = `Error: ${redactSecrets(text.slice(0, 80))}`;
      // Retain a longer slice as the structured `lastError` (feeds the exit
      // channel + computeExitReason's permission/auth classification). Bounded,
      // and secret-redacted: this field is persisted into the AGENT_TERMINATED
      // event → events.ndjson / per-agent logs / SSE, so a token echoed in
      // child stderr (Claude CLI / tool auth failures do this) must not leak.
      agent.lastError = redactSecrets(text.trim().slice(0, 500));
    }
  });

  // Idle (not wall-clock) timeout for headless agents. A fixed wall-clock
  // timer killed long-but-healthy agents — e.g. a scheduled `npm test` that
  // streams output for >agentTimeoutMinutes was SIGTERMed (code 143) mid-run
  // even though it was actively producing results. agentTimeoutMinutes is now
  // an INACTIVITY threshold: the agent is killed only after that many minutes
  // with NO stdout. Every stdout chunk already stamps agent.lastActivity
  // (see the stdout 'data' handler above), so a working agent keeps resetting
  // the clock; a genuinely hung one (no output) still gets reaped.
  const AGENT_TIMEOUT_MS = (moduleConfig.getModuleConfig("system")?.agentTimeoutMinutes || 10) * 60 * 1000;
  let timeoutHandle: ReturnType<typeof setTimeout>;
  const scheduleIdleCheck = (delay: number) => {
    timeoutHandle = setTimeout(() => {
      const agentNow = getAgent(agentId);
      if (agentNow?.state !== "active") return;
      const idleFor = Date.now() - (agentNow.lastActivity ?? 0);
      if (idleFor < AGENT_TIMEOUT_MS) {
        // Output arrived since the timer was armed — the agent is healthy.
        // Re-arm for the remaining idle window rather than killing.
        scheduleIdleCheck(AGENT_TIMEOUT_MS - idleFor);
        return;
      }
      console.warn(
        `[agent-manager] agent ${agentId} idle for ${Math.round(idleFor / 60000)}min ` +
          `(threshold ${AGENT_TIMEOUT_MS / 60000}min, no output), killing`,
      );
      // Stamp the idle-timeout flag BEFORE signalling so the exit handler's
      // computeExitReason() classifies this as "timeout" rather than the
      // generic "error" bucket (the SIGTERM exits via signal, code null).
      agentNow.timedOut = true;
      // Signal the whole group (child is detached) so the timed-out agent's
      // grandchildren don't outlive it as orphans.
      signalChildTree(child, "SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          signalChildTree(child, "SIGKILL");
        }
      }, 5000);
    }, delay);
  };
  scheduleIdleCheck(AGENT_TIMEOUT_MS);

  child.on("error", (err: any) => {
    clearTimeout(timeoutHandle);
    console.error(`[agent-manager] spawn error for ${agentId}:`, err.message);
    agent.state = "error";
    agent.lastAction = `Spawn error: ${err.message}`;
    notifyChange();
    emitTerminated(agentId, profileId, "spawn-error", {
      error: err.message,
      exitReason: computeExitReason(agent, null),
      lastError: err.message,
      outputProduced: agentProducedOutput(agent),
      toolCallCount: agent.toolCallCount || 0,
    });
    const resilienceMod = require("../modules/loader").getModule?.("resilience");
    resilienceMod?.api?.recordFailure?.("agent-spawn");
  });

  child.on("close", (code: number) => {
    clearTimeout(timeoutHandle);
    // killAgent() already emitted reason:"killed" and set state — don't double-emit
    // a completed/errored termination for a process we deliberately tore down.
    if (agent.killed) {
      persistAgentRun(agent, code);
      return;
    }

    // Transient-error retry: a nonzero exit whose captured output looks like a
    // rate-limit / 529 overload / network blip is re-spawned with `--resume`
    // after a backoff, preserving the conversation. Structural failures
    // (auth/quota/misconfig) and exhausted attempts fall through to normal
    // termination. Gated off by setting transientRetryMaxAttempts to 0.
    if (code !== 0 && maybeScheduleTransientRetry(agent, routedProfile, options)) {
      return; // parked in "retrying"; do NOT terminate or persist yet
    }

    agent.state = code === 0 ? "terminated" : "errored";
    agent.lastAction = code === 0 ? "Completed" : `Exited (code ${code})`;
    notifyChange();
    emitTerminated(agentId, profileId, code === 0 ? "completed" : "errored", {
      exitCode: code,
      output: agent.result || null,
      exitReason: computeExitReason(agent, code),
      outputProduced: agentProducedOutput(agent),
      toolCallCount: agent.toolCallCount || 0,
      ...(code !== 0 && typeof agent.lastError === "string" && agent.lastError.length > 0
        ? { lastError: agent.lastError }
        : {}),
    });
    if (code === 0) {
      const resilienceMod = require("../modules/loader").getModule?.("resilience");
      resilienceMod?.api?.recordSuccess?.("agent-spawn");
    }
    // Post-run anomaly detection: flag a run that completed but looks unhealthy
    // (nonzero exit, near a cost/time/token ceiling). Pure detector lives in
    // @zana-ai/work; reach it via lazy require (core↔work cycle — see ADR 0001).
    // Best-effort: never let detection block termination/persistence.
    try {
      const detect = require("@zana-ai/work").runs?.anomaly?.detectAnomalies;
      const verdict = detect ? detect({ ...agent, exitCode: code }) : null;
      if (verdict && verdict.anomalies.length > 0) {
        agent.anomalies = verdict.anomalies;
        agent.anomalySeverity = verdict.severity;
        bus.emit(EVENTS.AGENT_ANOMALY, {
          agentId,
          profileId,
          severity: verdict.severity,
          anomalies: verdict.anomalies,
        });
      }
    } catch {
      // detection unavailable (e.g. work not loaded) — skip silently.
    }
    persistAgentRun(agent, code);
  });
}

// Decide whether a just-exited headless worker should be retried after a
// transient failure, and if so park it in "retrying" and arm the backoff timer.
// Returns true when a retry was scheduled (caller must NOT terminate), false
// when the caller should proceed with normal termination.
//
// Retry requires ALL of:
//   - a captured claudeSessionId (without it `--resume` can't preserve state)
//   - the failure classifies as transient (rate_limit / transport / overload)
//   - retryAttempts is below the configured ceiling
function maybeScheduleTransientRetry(agent: any, routedProfile: any, options: any): boolean {
  const maxAttempts = getTransientRetryMaxAttempts();
  if (maxAttempts <= 0) return false;
  if (agent.retryAttempts >= maxAttempts) return false;
  if (!agent.claudeSessionId) return false;

  // Classify on stderr FIRST (where the claude CLI writes API errors), then
  // fall back to stdout and the lastAction stamp. Joined so a transient marker
  // on either stream is seen even if the other holds unrelated narration.
  const errText = [agent.stderrBuffer, agent.outputBuffer, agent.lastAction]
    .filter((s: any) => typeof s === "string" && s.length > 0)
    .join("\n");
  const kind: ProbeFailureKind = classifySpawnError(errText);
  if (!isTransientFailure(kind)) return false;

  const attempt = agent.retryAttempts; // 0-based index into the backoff ladder
  const delayMs = getTransientRetryBackoffMs(attempt);
  agent.retryAttempts = attempt + 1;
  agent.state = "retrying";
  agent.lastFailureKind = kind;
  agent.lastAction = `Transient ${kind} — retry ${agent.retryAttempts}/${maxAttempts} in ${Math.round(delayMs / 1000)}s`;
  agent.childProcess = null;
  agent.pid = null;
  notifyChange();
  bus.emit(EVENTS.AGENT_RETRYING, {
    agentId: agent.id,
    profileId: agent.profileId,
    kind,
    attempt: agent.retryAttempts,
    maxAttempts,
    delayMs,
  });

  _retryScheduler(() => {
    const live = getAgent(agent.id);
    // A kill (or any external terminal transition) during the backoff window
    // cancels the retry — don't resurrect a worker the operator tore down.
    if (!live || live.killed || live.state !== "retrying") return;
    live.state = "active";
    live.lastAction = `Resuming (attempt ${live.retryAttempts}/${maxAttempts})`;
    notifyChange();
    launchHeadlessChild(live, routedProfile, options, { resume: true });
  }, delayMs);

  return true;
}
