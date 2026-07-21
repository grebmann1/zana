// Event-bus tools — emit/query custom events.

import type { ToolDomain } from "../types";

const env = (k: string, fallback: string) => process.env[k] || fallback;

export const events: ToolDomain = {
  tools: [
    {
      name: "zana_event_emit",
      description: "Emit a custom event to the swarm event bus. Other agents and UI can observe it.",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string", description: "Event type (e.g. 'progress', 'milestone')" },
          payload: { type: "object", description: "Event data" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["type"],
      },
    },
    {
      name: "zana_event_query",
      description: "Query recent events from the swarm event bus.",
      inputSchema: {
        type: "object",
        properties: {
          types: { type: "array", items: { type: "string" }, description: "Filter by event types" },
          source: { type: "string", description: "Filter by source agent/daemon" },
          since: { type: "number", description: "Timestamp (ms) — only events after this" },
          limit: { type: "number", description: "Max events to return (default 50)" },
        },
      },
    },
    {
      name: "zana_events_subscribe",
      description:
        "Catch up on the sequenced event stream. Returns buffered events after `seq` (or the last 100 when omitted) plus the latest sequence number. MCP is request/response, so poll zana_events_after to keep tailing live.",
      inputSchema: {
        type: "object",
        properties: {
          seq: { type: "number", description: "Return events with seq greater than this. Omit to get the most recent events." },
          limit: { type: "number", description: "Max recent events when `seq` is omitted (default 100)." },
        },
      },
    },
    {
      name: "zana_events_after",
      description:
        "One-shot catch-up: returns buffered events with seq strictly greater than the provided value, in order. If `seq` predates the oldest buffered event, `gap` is true — the returned list is incomplete and you should resync.",
      inputSchema: {
        type: "object",
        properties: {
          seq: { type: "number", description: "Return events with seq strictly greater than this." },
        },
        required: ["seq"],
      },
    },
    {
      name: "zana_latest_seq",
      description: "Return the highest sequence number assigned so far (0 if no events yet). Use to bootstrap a subscription.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
  ],

  handlers: {
    zana_event_emit: (args, { callCore }) =>
      callCore("event_emit", {
        type: args.type,
        payload: args.payload,
        tags: args.tags,
        source: env("ZANA_TERMINAL_ID", "agent"),
      }),
    zana_event_query: (args, { callCore }) =>
      callCore("event_query", {
        types: args.types,
        source: args.source,
        since: args.since,
        limit: args.limit || 50,
      }),
    zana_events_subscribe: (args, { callCore }) =>
      callCore("events_subscribe", { seq: args.seq, limit: args.limit }),
    zana_events_after: (args, { callCore }) =>
      callCore("events_after", { seq: args.seq }),
    zana_latest_seq: (_args, { callCore }) => callCore("latest_seq", {}),
  },
};
