// Covers listChannelSubscribers() — an exported router function the main
// router.test.ts suite never exercises. It reports which agents are subscribed
// to a channel: an absent channel yields an empty subscriber list (not an
// error), and an existing one yields the current membership.
//
// (recoverFromDisk / recoverChannelsFromDisk are also untested, but their only
// observable output is persistence().recover*()'s return, and router.ts reaches
// persistence via a lazy require("@zana-ai/core") that vi.mock does NOT
// intercept here — invoking them hits the real on-disk ~/.zana state, which is
// non-deterministic. Left uncovered rather than pinned to a flaky fixture.)
//
// Deterministic: listChannelSubscribers + subscribeChannel are pure in-memory
// Map ops — no disk, network, or Claude. @zana-ai/core is mocked to match the
// sibling suite so the module loads.

import { describe, it, expect, vi } from "vitest";

vi.mock("@zana-ai/core", () => ({
  persistence: {
    persistInboxMessage: vi.fn(),
    persistInboxDrain: vi.fn(),
    persistChannelMessage: vi.fn(),
    recoverInboxes: vi.fn(() => new Map()),
    recoverChannels: vi.fn(() => new Map()),
  },
  util: { logger: { getLogger: vi.fn(() => ({ error: vi.fn() })) } },
}));

import {
  listChannelSubscribers,
  subscribeChannel,
} from "@zana-ai/swarm/src/swarm/router.ts";

// Unique ids per test so the module-level Maps don't bleed between cases.
let uid = 0;
const id = (label = "agent") => `${label}-${++uid}-${Date.now()}`;

describe("listChannelSubscribers", () => {
  it("returns an empty subscriber list for an unknown channel", () => {
    const chan = id("chan");
    expect(listChannelSubscribers(chan)).toEqual({ channel: chan, subscribers: [] });
  });

  it("lists the agents that have subscribed to a channel", () => {
    const chan = id("chan"), a = id(), b = id();
    subscribeChannel(chan, a);
    subscribeChannel(chan, b);

    const res = listChannelSubscribers(chan);
    expect(res.channel).toBe(chan);
    expect([...res.subscribers].sort()).toEqual([a, b].sort());
  });
});
