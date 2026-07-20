// Integration test for packages/server/src/hooks/installer.ts.
//
// Strategy: redirect HOME to a tmpdir so the REAL @zana-ai/core's
// `config.BIN_DIR` / `config.CLAUDE_SETTINGS_BACKUP` resolve under the
// tmpdir. `isClaudeHost()` is steered by the public `ZANA_HOST_OVERRIDE`
// env var rather than a module mock — that's the documented external-control
// knob and keeps the boundary explicit. No internal-module mocks.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";

const { fakeHome, origHome } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const _fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const _path = require("node:path") as typeof import("node:path");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const _os = require("node:os") as typeof import("node:os");
  const fakeHome = _fs.mkdtempSync(_path.join(_os.tmpdir(), "zana-installer-home-"));
  const origHome = process.env.HOME;
  process.env.HOME = fakeHome;
  return { fakeHome, origHome };
});

import {
  HOOK_EVENTS,
  isHooksInstalled,
  isMcpInstalled,
  installMcpServer,
  uninstallMcpServer,
  uninstallHooks,
  settingsPath,
} from "../../src/hooks/installer.ts";

// ── Helpers ───────────────────────────────────────────────────────────────────

let tmpHome: string;
let origHomeBeforeEach: string | undefined;
let origHostOverride: string | undefined;

function writeSettings(obj: unknown) {
  const dir = path.join(tmpHome, ".claude");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(obj), "utf8");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readSettingsBack(): any {
  return JSON.parse(fs.readFileSync(path.join(tmpHome, ".claude", "settings.json"), "utf8"));
}

// ── Setup / teardown ─────────────────────────────────────────────────────────

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "zana-installer-test-"));
  origHomeBeforeEach = process.env.HOME;
  process.env.HOME = tmpHome;
  origHostOverride = process.env.ZANA_HOST_OVERRIDE;
  // Default each test to "Claude host present" via the public env override.
  process.env.ZANA_HOST_OVERRIDE = "claude";
});

afterEach(() => {
  process.env.HOME = origHomeBeforeEach;
  if (origHostOverride === undefined) {
    delete process.env.ZANA_HOST_OVERRIDE;
  } else {
    process.env.ZANA_HOST_OVERRIDE = origHostOverride;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

afterAll(() => {
  process.env.HOME = origHome;
  try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch {}
});

// ── HOOK_EVENTS ───────────────────────────────────────────────────────────────

describe("HOOK_EVENTS", () => {
  it("exports exactly 7 hook events", () => {
    expect(HOOK_EVENTS).toHaveLength(7);
  });

  it("includes all required Claude Code lifecycle events", () => {
    for (const evt of ["SessionStart", "UserPromptSubmit", "PreToolUse",
                        "PostToolUse", "PostToolUseFailure", "Stop", "SessionEnd"]) {
      expect(HOOK_EVENTS).toContain(evt);
    }
  });
});

// ── settingsPath ────────────────────────────────────────────────────────────
// Resolves off process.env.HOME (not core config), so the beforeEach HOME
// redirect makes it fully deterministic. Every read/write helper in the module
// funnels through this path, so pinning it guards the whole file's I/O target.

describe("settingsPath", () => {
  it("resolves to <HOME>/.claude/settings.json using the current HOME", () => {
    expect(settingsPath()).toBe(path.join(tmpHome, ".claude", "settings.json"));
  });
});

// ── installMcpServer ──────────────────────────────────────────────────────────

describe("installMcpServer", () => {
  it("returns {ok:true, skipped:true} when ZANA_SKIP_MCP_INSTALL=1", () => {
    const orig = process.env.ZANA_SKIP_MCP_INSTALL;
    process.env.ZANA_SKIP_MCP_INSTALL = "1";
    try {
      expect(installMcpServer(3000)).toEqual({ ok: true, skipped: true });
    } finally {
      if (orig === undefined) delete process.env.ZANA_SKIP_MCP_INSTALL;
      else process.env.ZANA_SKIP_MCP_INSTALL = orig;
    }
  });

  it("returns {ok:false} for a non-finite port (NaN)", () => {
    delete process.env.ZANA_SKIP_MCP_INSTALL;
    expect(installMcpServer(NaN)).toEqual({ ok: false, error: "invalid port" });
  });
});

// ── isMcpInstalled ────────────────────────────────────────────────────────────

describe("isMcpInstalled", () => {
  it("returns false when settings.json does not exist", () => {
    expect(isMcpInstalled()).toBe(false);
  });

  it("returns false when settings.json has no mcpServers.zana key", () => {
    writeSettings({ mcpServers: { other: {} } });
    expect(isMcpInstalled()).toBe(false);
  });

  it("returns true when settings.json contains mcpServers.zana", () => {
    writeSettings({ mcpServers: { zana: { command: "node", args: [] } } });
    expect(isMcpInstalled()).toBe(true);
  });
});

// ── isHooksInstalled ──────────────────────────────────────────────────────────

describe("isHooksInstalled", () => {
  it("returns false immediately when isClaudeHost() is false", () => {
    process.env.ZANA_HOST_OVERRIDE = "generic";
    expect(isHooksInstalled()).toBe(false);
  });

  it("returns false when settings.json does not exist", () => {
    expect(isHooksInstalled()).toBe(false);
  });

  it("returns false when settings.json exists but has no hooks property", () => {
    writeSettings({ mcpServers: {} });
    expect(isHooksInstalled()).toBe(false);
  });

  it("returns false when hooks object contains no entry with our command signature", () => {
    writeSettings({
      hooks: {
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "some-other-tool" }] }],
      },
    });
    expect(isHooksInstalled()).toBe(false);
  });
});

// ── uninstallMcpServer ─────────────────────────────────────────────────────────
// Unlike the hooks path, this is NOT gated on isClaudeHost() — it only rewrites
// ~/.claude/settings.json, so it runs on any host. Pins that it removes ONLY the
// zana entry (plus the legacy `hive` key), leaves co-resident servers and
// unrelated top-level keys intact, and prunes an emptied mcpServers object.

// ── uninstallHooks ─────────────────────────────────────────────────────────────
// Like uninstallMcpServer, this only rewrites ~/.claude/settings.json — it never
// touches BIN_DIR/wrapperPath — so with HOME redirected and ZANA_HOST_OVERRIDE
// set, it is fully deterministic. An entry is "ours" iff a hook command contains
// both "zana" and "post-hook.sh"; everything else must survive, and an event
// array emptied by the removal is dropped entirely.

describe("uninstallHooks", () => {
  const ourEntry = { matcher: "*", hooks: [{ type: "command", command: "bash /x/zana/post-hook.sh" }] };
  const foreignEntry = { matcher: "*", hooks: [{ type: "command", command: "some-other-tool" }] };

  it("returns {ok:true, skipped} without writing when host is not Claude", () => {
    process.env.ZANA_HOST_OVERRIDE = "generic";
    const r = uninstallHooks();
    expect(r.ok).toBe(true);
    expect(r.skipped).toBeTruthy();
    expect(fs.existsSync(path.join(tmpHome, ".claude", "settings.json"))).toBe(false);
  });

  it("removes only our hook entries, preserves foreign ones, and drops emptied event arrays", () => {
    writeSettings({ hooks: { PreToolUse: [ourEntry, foreignEntry], Stop: [ourEntry] } });
    expect(uninstallHooks()).toEqual({ ok: true });
    const s = readSettingsBack();
    expect(s.hooks.PreToolUse).toEqual([foreignEntry]); // foreign survives
    expect(s.hooks.Stop).toBeUndefined();               // emptied → event key deleted
  });
});

describe("uninstallMcpServer", () => {
  it("returns {ok:true} and writes nothing when settings.json does not exist", () => {
    expect(uninstallMcpServer()).toEqual({ ok: true });
    expect(fs.existsSync(path.join(tmpHome, ".claude", "settings.json"))).toBe(false);
  });

  it("removes the zana server but preserves co-resident servers", () => {
    writeSettings({ mcpServers: { zana: { command: "node" }, other: { command: "x" } } });
    expect(uninstallMcpServer()).toEqual({ ok: true });
    const s = readSettingsBack();
    expect(s.mcpServers.zana).toBeUndefined();
    expect(s.mcpServers.other).toEqual({ command: "x" });
  });

  it("also removes the legacy 'hive' key and prunes an emptied mcpServers object", () => {
    writeSettings({ mcpServers: { zana: {}, hive: {} }, otherTop: 1 });
    expect(uninstallMcpServer()).toEqual({ ok: true });
    const s = readSettingsBack();
    expect(s.mcpServers).toBeUndefined(); // pruned once no servers remain
    expect(s.otherTop).toBe(1);           // unrelated top-level keys preserved
  });

  it("leaves settings untouched when neither zana nor hive is present", () => {
    writeSettings({ mcpServers: { other: { command: "x" } } });
    expect(uninstallMcpServer()).toEqual({ ok: true });
    const s = readSettingsBack();
    expect(s.mcpServers).toEqual({ other: { command: "x" } }); // not pruned
  });
});
