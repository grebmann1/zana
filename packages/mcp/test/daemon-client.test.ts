// Unit tests for ADR 0006 daemon-forwarding client. Covers: the forwardable
// action set, the action→HTTP-endpoint mapping (fetch mocked), auth-token
// reading, and the auth-vs-unreachable error classification that decides
// whether the caller falls back to in-process (unreachable) or surfaces the
// error (auth — must NOT silently re-fragment).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  isForwardable,
  forwardToDaemon,
  authorityPortFor,
  FORWARDED_ACTIONS,
  DaemonAuthError,
  DaemonUnreachableError,
} from "@zana-ai/mcp/src/daemon-client.ts";

// Point HOME at a tmp dir so readAuthToken reads our fixture, not the real one.
let tmpHome: string;
let origHome: string | undefined;
let origFetch: any;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "zana-daemon-client-"));
  origHome = process.env.HOME;
  process.env.HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, ".zana"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".zana", "auth.json"),
    JSON.stringify({ token: "test-token-abc", createdAt: 1 }),
    "utf8",
  );
  origFetch = globalThis.fetch;
});

afterEach(() => {
  if (origHome !== undefined) process.env.HOME = origHome;
  globalThis.fetch = origFetch;
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
});

function mockFetch(impl: (url: string, init: any) => { status: number; body: string }) {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    const { status, body } = impl(String(url), init);
    return {
      status,
      text: async () => body,
    } as any;
  }) as any;
}

describe("isForwardable / FORWARDED_ACTIONS", () => {
  it("forwards the lifecycle actions and nothing else", () => {
    for (const a of ["spawn_agent", "spawn_agent_validated", "spawn_oneshot", "list_agents", "agent_status", "agent_result", "kill_agent"]) {
      expect(isForwardable(a)).toBe(true);
    }
    // file/DB-backed domains stay in-process
    for (const a of ["ticket_create", "ticket_update", "artifact_create", "schedule_create", "memory_store", "deliberate"]) {
      expect(isForwardable(a)).toBe(false);
    }
    expect(FORWARDED_ACTIONS.size).toBe(7);
  });
});

describe("authorityPortFor — forwarding decision (ADR 0006)", () => {
  const SELF = 5000;
  it("forwards to a SEPARATE daemon that has an apiPort", () => {
    expect(authorityPortFor({ apiPort: 47401, pid: 6000 }, SELF)).toBe(47401);
  });
  it("does NOT forward to our own in-process core (no apiPort)", () => {
    expect(authorityPortFor({ pid: 6000 }, SELF)).toBeNull();
  });
  it("does NOT forward to ourselves (same pid), even with an apiPort", () => {
    expect(authorityPortFor({ apiPort: 47401, pid: SELF }, SELF)).toBeNull();
  });
  it("returns null when there is no daemon entry", () => {
    expect(authorityPortFor(null, SELF)).toBeNull();
    expect(authorityPortFor(undefined, SELF)).toBeNull();
  });
});

describe("forwardToDaemon — action → HTTP endpoint mapping", () => {
  it("spawn_agent → POST /agents with profileId/prompt/cwd + Bearer token", async () => {
    let seen: any = null;
    mockFetch((url, init) => { seen = { url, init }; return { status: 201, body: JSON.stringify({ agentId: "a1" }) }; });
    const out = await forwardToDaemon(47401, "spawn_agent", { profileId: "coder", prompt: "go", cwd: "/ws" });
    expect(out).toEqual({ agentId: "a1" });
    expect(seen.url).toBe("http://127.0.0.1:47401/agents");
    expect(seen.init.method).toBe("POST");
    expect(seen.init.headers.authorization).toBe("Bearer test-token-abc");
    expect(JSON.parse(seen.init.body)).toEqual({ profileId: "coder", prompt: "go", cwd: "/ws" });
  });

  it("spawn_agent_validated and spawn_oneshot collapse to POST /agents and forward projectId (confinement)", async () => {
    // ADR 0006: validated/oneshot spawn share the single POST /agents endpoint;
    // the daemon owns the live process either way. The projectId (used with cwd
    // for daemon-side confinement) must be forwarded, not dropped. Only
    // spawn_agent is covered above — pin the two aliases and the projectId field.
    for (const action of ["spawn_agent_validated", "spawn_oneshot"]) {
      let seen: any = null;
      mockFetch((url, init) => { seen = { url, init }; return { status: 201, body: JSON.stringify({ agentId: "a2" }) }; });
      const out = await forwardToDaemon(47401, action, {
        profileId: "coder", prompt: "go", cwd: "/ws", projectId: "proj-1",
      });
      expect(out).toEqual({ agentId: "a2" });
      expect(seen.url).toBe("http://127.0.0.1:47401/agents");
      expect(seen.init.method).toBe("POST");
      expect(JSON.parse(seen.init.body)).toEqual({
        profileId: "coder", prompt: "go", cwd: "/ws", projectId: "proj-1",
      });
    }
  });

  it("throws for a non-forwardable action (default branch — should never be reached via isForwardable)", async () => {
    // The switch default guards against a caller bypassing isForwardable(). It
    // throws synchronously before any fetch, so no HTTP mock is needed.
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;
    await expect(forwardToDaemon(47401, "ticket_create", {})).rejects.toThrow(/not forwardable/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("list_agents → GET /agents", async () => {
    let seen: any = null;
    mockFetch((url, init) => { seen = { url, method: init.method }; return { status: 200, body: "[]" }; });
    await forwardToDaemon(47401, "list_agents", {});
    expect(seen).toEqual({ url: "http://127.0.0.1:47401/agents", method: "GET" });
  });

  it("agent_status → GET /agents/:id (id encoded)", async () => {
    let seen: any = null;
    mockFetch((url, init) => { seen = url; return { status: 200, body: "{}" }; });
    await forwardToDaemon(47401, "agent_status", { agentId: "a b/c" });
    expect(seen).toBe("http://127.0.0.1:47401/agents/a%20b%2Fc");
  });

  it("agent_result → GET /agents/:id/result", async () => {
    let seen: any = null;
    mockFetch((url) => { seen = url; return { status: 200, body: "{}" }; });
    await forwardToDaemon(47401, "agent_result", { agentId: "a1" });
    expect(seen).toBe("http://127.0.0.1:47401/agents/a1/result");
  });

  it("kill_agent → DELETE /agents/:id", async () => {
    let seen: any = null;
    mockFetch((url, init) => { seen = { url, method: init.method }; return { status: 200, body: '{"ok":true}' }; });
    const out = await forwardToDaemon(47401, "kill_agent", { agentId: "a1" });
    expect(out).toEqual({ ok: true });
    expect(seen).toEqual({ url: "http://127.0.0.1:47401/agents/a1", method: "DELETE" });
  });

  it("sets content-type only when a request body is sent (POST spawn) and omits it on bodyless GET", async () => {
    // httpJson attaches `content-type: application/json` conditionally on the
    // presence of a body: a POST /agents spawn carries a JSON body and MUST
    // declare the header (else the daemon's JSON body parser would ignore the
    // payload), while a bodyless GET /agents must NOT send it. Both arms share
    // the Bearer token. Only the auth header was pinned before — this guards
    // the header contract from silently regressing in either direction.
    let postInit: any = null;
    mockFetch((_url, init) => { postInit = init; return { status: 201, body: "{}" }; });
    await forwardToDaemon(47401, "spawn_agent", { profileId: "coder", prompt: "go", cwd: "/ws" });
    expect(postInit.body).toBeDefined();
    expect(postInit.headers["content-type"]).toBe("application/json");
    expect(postInit.headers.authorization).toBe("Bearer test-token-abc");

    let getInit: any = null;
    mockFetch((_url, init) => { getInit = init; return { status: 200, body: "[]" }; });
    await forwardToDaemon(47401, "list_agents", {});
    expect(getInit.body).toBeUndefined();
    expect(getInit.headers["content-type"]).toBeUndefined();
    expect(getInit.headers.authorization).toBe("Bearer test-token-abc");
  });
});

describe("forwardToDaemon — response body decoding", () => {
  // httpJson decodes the daemon's 2xx body defensively: a well-formed JSON body
  // is parsed, an empty body becomes {}, and a non-JSON body (e.g. a proxy that
  // returns an HTML error page with a 200, or plain text) is wrapped as
  // { raw: text } rather than thrown. Every mapping test above returns valid
  // JSON, so both non-JSON fallback arms are otherwise unexercised — a raw
  // JSON.parse throw here would crash the whole tool call.
  it("returns {} for an empty 2xx body and { raw } for a non-JSON body (never throws)", async () => {
    mockFetch(() => ({ status: 200, body: "" }));
    await expect(forwardToDaemon(47401, "list_agents", {})).resolves.toEqual({});

    mockFetch(() => ({ status: 200, body: "<html>gateway error</html>" }));
    await expect(forwardToDaemon(47401, "list_agents", {})).resolves.toEqual({
      raw: "<html>gateway error</html>",
    });
  });
});

describe("forwardToDaemon — error classification (ADR 0006)", () => {
  it("throws DaemonAuthError on 401 (caller must NOT fall back)", async () => {
    mockFetch(() => ({ status: 401, body: "" }));
    await expect(forwardToDaemon(47401, "list_agents", {})).rejects.toBeInstanceOf(DaemonAuthError);
  });

  it("throws DaemonAuthError on 403", async () => {
    mockFetch(() => ({ status: 403, body: "" }));
    await expect(forwardToDaemon(47401, "list_agents", {})).rejects.toBeInstanceOf(DaemonAuthError);
  });

  it("throws DaemonUnreachableError when fetch rejects (daemon down → caller falls back)", async () => {
    globalThis.fetch = vi.fn(async () => { throw new Error("ECONNREFUSED"); }) as any;
    await expect(forwardToDaemon(47401, "list_agents", {})).rejects.toBeInstanceOf(DaemonUnreachableError);
  });

  it("classifies an AbortSignal.timeout (TimeoutError) as unreachable with the timeout message", async () => {
    // A daemon that accepts the connection but never responds trips
    // AbortSignal.timeout(HTTP_TIMEOUT_MS), which rejects fetch with a
    // TimeoutError. httpJson's `err?.name === "TimeoutError"` arm must map it to
    // DaemonUnreachableError (so the caller falls back to in-process) AND surface
    // the distinct "timed out" reason — the generic ECONNREFUSED test above only
    // hits the else branch, leaving this arm otherwise unexercised.
    const timeoutErr = new Error("The operation was aborted due to timeout");
    timeoutErr.name = "TimeoutError";
    globalThis.fetch = vi.fn(async () => { throw timeoutErr; }) as any;
    await expect(forwardToDaemon(47401, "list_agents", {})).rejects.toMatchObject({
      name: "DaemonUnreachableError",
      message: expect.stringContaining("timed out"),
    });
  });

  it("throws DaemonUnreachableError when no auth token file exists", async () => {
    fs.rmSync(path.join(tmpHome, ".zana", "auth.json"));
    await expect(forwardToDaemon(47401, "list_agents", {})).rejects.toBeInstanceOf(DaemonUnreachableError);
  });

  it("throws DaemonUnreachableError when auth.json has an empty token (guard at readAuthToken)", async () => {
    // The file EXISTS but carries an empty token — readAuthToken's
    // `token.length > 0` guard must reject it as no-token (→ unreachable, fall
    // back to in-process) rather than sending an empty `Bearer ` header that a
    // daemon would 401. fetch must never be called on this path.
    fs.writeFileSync(
      path.join(tmpHome, ".zana", "auth.json"),
      JSON.stringify({ token: "", createdAt: 1 }),
      "utf8",
    );
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;
    await expect(forwardToDaemon(47401, "list_agents", {})).rejects.toBeInstanceOf(DaemonUnreachableError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("throws DaemonUnreachableError when auth.json is corrupt/non-JSON (JSON.parse throws → readAuthToken catch)", async () => {
    // The file EXISTS and is readable, but its contents are not valid JSON
    // (e.g. a truncated/partial write). readAuthToken's try/catch must swallow
    // the parse error and return null → the call is classified unreachable
    // (fall back to in-process), never sending a bogus Bearer header.
    fs.writeFileSync(
      path.join(tmpHome, ".zana", "auth.json"),
      "{ not valid json",
      "utf8",
    );
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;
    await expect(forwardToDaemon(47401, "list_agents", {})).rejects.toBeInstanceOf(DaemonUnreachableError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("throws DaemonUnreachableError when auth.json token is a non-string (typeof guard)", async () => {
    // A numeric/non-string token must fail readAuthToken's `typeof === "string"`
    // guard and be treated as no-token → unreachable, not coerced into a header.
    fs.writeFileSync(
      path.join(tmpHome, ".zana", "auth.json"),
      JSON.stringify({ token: 12345, createdAt: 1 }),
      "utf8",
    );
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;
    await expect(forwardToDaemon(47401, "list_agents", {})).rejects.toBeInstanceOf(DaemonUnreachableError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
