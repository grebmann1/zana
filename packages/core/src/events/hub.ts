// EventHub — sequence-numbered, ring-buffered event stream for the orchestrator.
//
// The legacy bus (`@zana-ai/contracts`.bus) is a plain EventEmitter with no
// memory: a listener that connects late, or reconnects after a restart, has no
// way to catch up on events it missed. EventHub layers three things on top
// WITHOUT breaking that legacy path:
//
//   1. Monotonic, never-reused, strictly-increasing sequence numbers so a
//      client can say "give me everything after seq N".
//   2. A bounded ring buffer (512 events; oldest dropped when full) so catch-up
//      is cheap and memory is capped.
//   3. Honest gap reporting: if a caller asks for events older than the buffer
//      still holds, `eventsAfter()` says so (`gap: true`) instead of silently
//      returning a truncated slice that looks complete.
//
// On every emit EventHub ALSO fires the legacy `bus.emit(type, payload)` (so
// existing in-process listeners keep working — no breaking change) and appends
// the sequenced event as one NDJSON line to the session event log. Both of
// those side-effects are best-effort: a failure is logged and swallowed so a
// broken listener or a full disk never takes down the caller's hot path.

import { logger } from "@zana-ai/contracts";

// Resolve the logger lazily. hub.ts is loaded early via events/index + core.ts,
// and warnings only fire inside catch blocks, so there's no reason to bind at
// module-load time (and every reason not to, given the core↔contracts cycle).
function log() {
  return logger.getLogger("event-hub");
}

/** A single event with a globally-monotonic sequence number. */
export interface SequencedEvent {
  /** Global monotonic sequence number. Strictly increasing, never reused. */
  seq: number;
  /** Timestamp (ms since epoch) assigned at emit time. */
  ts: number;
  /** Event type, e.g. "agent:statusChanged". */
  type: string;
  /** Event-specific data. */
  payload: unknown;
}

/** Caller-supplied event shape. `seq` is always assigned by the hub. */
export interface EventInput {
  type: string;
  payload?: unknown;
  /** Optional caller-supplied timestamp; defaults to now. */
  ts?: number;
}

/**
 * Result of {@link EventHub.eventsAfter}.
 *
 * `events` holds the buffered events with seq > the requested value, in order.
 * `gap` is `true` when the requested seq predates the oldest event still in the
 * buffer — meaning some events after the requested seq were dropped and are NOT
 * present in `events`. Callers that see `gap: true` know the catch-up is
 * incomplete and can resync from a snapshot instead of trusting a partial list.
 */
export interface EventsAfterResult {
  events: SequencedEvent[];
  /** Highest seq the hub has assigned so far (0 if nothing emitted). */
  latestSeq: number;
  /** Oldest seq still retained in the buffer, or null if the buffer is empty. */
  oldestSeq: number | null;
  /** True if events after the requested seq were dropped from the buffer. */
  gap: boolean;
}

/** Injectable dependencies — defaulted lazily so tests can stub them. */
export interface EventHubDeps {
  /** Fire the legacy EventEmitter bus. */
  emitBus?: (type: string, payload: unknown) => void;
  /** Persist one sequenced event as an NDJSON line. */
  appendLog?: (event: SequencedEvent) => void;
  /** Clock, injectable for deterministic tests. */
  now?: () => number;
  /** Ring buffer capacity (default 512). */
  capacity?: number;
}

/** Herdr uses a 512-event ring buffer; we match it. */
export const DEFAULT_CAPACITY = 512;

export class EventHub {
  private buffer: SequencedEvent[] = [];
  private nextSeq = 1;
  private readonly capacity: number;
  private readonly deps: EventHubDeps;

  constructor(deps: EventHubDeps = {}) {
    this.deps = deps;
    const cap = deps.capacity ?? DEFAULT_CAPACITY;
    // Guard against a nonsensical capacity silently disabling the buffer.
    this.capacity = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_CAPACITY;
  }

  /**
   * Assign the next sequence number to `event`, append it to the ring buffer
   * (dropping the oldest if full), fire the legacy bus, and persist an NDJSON
   * line. Returns the fully-formed {@link SequencedEvent}.
   *
   * Accepts either an event object (`emit({ type, payload })`) or the legacy
   * `emit(type, payload)` positional form.
   */
  emit(event: EventInput): SequencedEvent;
  emit(type: string, payload?: unknown): SequencedEvent;
  emit(eventOrType: EventInput | string, payload?: unknown): SequencedEvent {
    const input: EventInput =
      typeof eventOrType === "string"
        ? { type: eventOrType, payload }
        : eventOrType;

    const now = this.deps.now ?? Date.now;
    const seq = this.nextSeq;
    this.nextSeq += 1;

    const sequenced: SequencedEvent = {
      seq,
      ts: typeof input.ts === "number" ? input.ts : now(),
      type: input.type,
      payload: input.payload,
    };

    // Append to ring buffer; drop oldest when over capacity. The buffer is
    // always a contiguous suffix [oldestSeq..latestSeq], which is what makes
    // gap detection in eventsAfter() exact.
    this.buffer.push(sequenced);
    while (this.buffer.length > this.capacity) {
      this.buffer.shift();
    }

    // Keep the legacy EventEmitter bus firing for existing in-process
    // listeners. Best-effort: a throwing listener must not corrupt our state
    // or stop persistence.
    const emitBus = this.deps.emitBus ?? defaultEmitBus;
    try {
      emitBus(sequenced.type, sequenced.payload);
    } catch (err) {
      log().warn("legacy bus emit failed", { type: sequenced.type, err: errMsg(err) });
    }

    // Persist as one NDJSON line. NEVER throw on write failure in a production
    // path — log and continue.
    const appendLog = this.deps.appendLog ?? defaultAppendLog;
    try {
      appendLog(sequenced);
    } catch (err) {
      log().warn("event log append failed", { seq: sequenced.seq, err: errMsg(err) });
    }

    return sequenced;
  }

  /**
   * Return buffered events with `seq` strictly greater than the argument, in
   * ascending seq order, plus honest gap metadata. See {@link EventsAfterResult}.
   */
  eventsAfter(seq: number): EventsAfterResult {
    const latestSeq = this.latestSeq();
    const oldestSeq = this.buffer.length > 0 ? this.buffer[0].seq : null;
    const events = this.buffer.filter((e) => e.seq > seq);

    // A gap exists when the caller wants events strictly after `seq` but the
    // next event we'd owe them (seq + 1) has already been evicted — i.e. the
    // oldest retained event's seq is beyond seq + 1. With an empty buffer
    // nothing was dropped that we could have returned, so no gap.
    const gap = oldestSeq !== null && seq + 1 < oldestSeq;

    return { events, latestSeq, oldestSeq, gap };
  }

  /** Current highest assigned sequence number (0 before anything is emitted). */
  latestSeq(): number {
    return this.nextSeq - 1;
  }

  /** Snapshot copy of the retained buffer, oldest-first. */
  snapshot(): SequencedEvent[] {
    return [...this.buffer];
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// --- default side-effects, resolved lazily to avoid require cycles ---------
//
// hub.ts is loaded early (via events/index and core.ts). Requiring the bus and
// the log module at import time can bite the core↔contracts cycle, so we defer
// to first-use like events/log.ts does.

function defaultEmitBus(type: string, payload: unknown): void {
  const bus = require("@zana-ai/contracts").bus;
  bus.emit(type, payload);
}

function defaultAppendLog(event: SequencedEvent): void {
  // events/log.append writes to `.zana/sessions/<sessionId>/events.ndjson`
  // (with size-based rotation) and is a no-op until a session is initialised —
  // exactly the best-effort persistence contract this hub wants.
  require("./log").append(event);
}

/**
 * Process-wide singleton. Sequence numbers are monotonic across the process,
 * so all callers must share one instance.
 */
export const eventHub = new EventHub();
