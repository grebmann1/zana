// Regression test for the ticket-board outage caused by a better-sqlite3 ABI
// mismatch (NODE_MODULE_VERSION 127 vs 147, i.e. the daemon's Node was upgraded
// but the prebuilt native binary was not rebuilt).
//
// The subtlety this pins: better-sqlite3 loads its native addon LAZILY, inside
// the Database constructor — NOT at require() time. So db.ts's original guard
//
//     try { Database = require("better-sqlite3"); } catch { Database = null; }
//
// never tripped on an ABI mismatch: require() returned a function, `Database`
// stayed truthy, every export bound to the SQLite path, and the FIRST
// `new Database()` threw ERR_DLOPEN_FAILED — uncaught — taking the whole board
// down instead of degrading to the JSON fallback store (store.ts), which exists
// precisely for the "sqlite unavailable" case.
//
// The fix probes the addon with a throwaway in-memory handle at load time, so
// an unusable native binding is detected and the fallback is selected cleanly.
// This test simulates that failure mode by mocking better-sqlite3 with a
// constructor that throws exactly like a dlopen ABI failure.
//
// Deterministic: no real native module, no disk, no network. The mock makes the
// outcome independent of whatever ABI the test runner's binary happens to have.

import { describe, it, expect, vi } from "vitest";

// Simulate the real failure: `require("better-sqlite3")` succeeds and yields a
// constructor, but instantiating it throws the same dlopen error the stale
// prebuilt binary throws under a newer Node.
vi.mock("better-sqlite3", () => {
  class AbiMismatchDatabase {
    constructor() {
      const err: any = new Error(
        "The module '/x/better_sqlite3.node' was compiled against a " +
          "different Node.js version using NODE_MODULE_VERSION 127. This " +
          "version of Node.js requires NODE_MODULE_VERSION 147.",
      );
      err.code = "ERR_DLOPEN_FAILED";
      throw err;
    }
  }
  return { default: AbiMismatchDatabase };
});

describe("db.ts — better-sqlite3 ABI mismatch degrades to JSON fallback", () => {
  it("selects the JSON fallback store instead of letting the constructor escape", async () => {
    // Importing db.ts runs its module-level load guard. With the mocked
    // (throwing) constructor, the guard's in-memory probe must catch the
    // ERR_DLOPEN_FAILED and set Database = null — so the exports bind to the
    // fallback store rather than the SQLite implementation.
    const db: any = await import("@zana-ai/work/src/tickets/db.ts");
    const fallback: any = await import("@zana-ai/work/src/tickets/store.ts");

    // If the guard worked, the board's read/write surface IS the fallback's —
    // same function identities, not the SQLite-backed `_listTickets` et al.
    expect(db.listTickets).toBe(fallback.listTickets);
    expect(db.getTicket).toBe(fallback.getTicket);
    expect(db.saveTicket).toBe(fallback.saveTicket);
    expect(db.deleteTicket).toBe(fallback.deleteTicket);
    expect(db.listSprints).toBe(fallback.listSprints);
    expect(db.getSprint).toBe(fallback.getSprint);
    expect(db.saveSprint).toBe(fallback.saveSprint);
    expect(db.deleteSprint).toBe(fallback.deleteSprint);
  });
});
