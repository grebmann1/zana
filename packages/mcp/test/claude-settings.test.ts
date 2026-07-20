// claude-settings unit tests — file I/O via a tmp path so no real ~/.claude is touched.
import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const {
  readClaudeSettings,
  writeClaudeSettings,
  ensureMcpServer,
  ensureStatusLine,
  SettingsParseError,
} = require("../src/claude-settings.ts");

function tmpSettings(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zana-settings-test-"));
  return path.join(dir, "settings.json");
}

// ── readClaudeSettings ─────────────────────────────────────────────────────────

describe("readClaudeSettings", () => {
  it("returns {} when the file does not exist", () => {
    const p = path.join(os.tmpdir(), "no-such-file-zana-test.json");
    expect(readClaudeSettings(p)).toEqual({});
  });

  it("returns {} for an empty file", () => {
    const p = tmpSettings();
    fs.writeFileSync(p, "   ");
    expect(readClaudeSettings(p)).toEqual({});
  });

  it("parses valid JSON from the file", () => {
    const p = tmpSettings();
    fs.writeFileSync(p, JSON.stringify({ mcpServers: { zana: { cmd: "node" } } }));
    expect(readClaudeSettings(p)).toEqual({ mcpServers: { zana: { cmd: "node" } } });
  });

  it("throws a SettingsParseError on invalid JSON (rather than a bare SyntaxError)", () => {
    const p = tmpSettings();
    fs.writeFileSync(p, '{ "mcpServers": { "zana": }'); // trailing garbage
    expect(() => readClaudeSettings(p)).toThrow(SettingsParseError);
  });
});

// ── writeClaudeSettings ────────────────────────────────────────────────────────

describe("writeClaudeSettings", () => {
  it("creates the directory if needed and writes pretty-printed JSON with trailing newline", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zana-write-test-"));
    const p = path.join(dir, "nested", "settings.json");
    writeClaudeSettings({ foo: "bar" }, p);
    const raw = fs.readFileSync(p, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw)).toEqual({ foo: "bar" });
  });
});

// ── ensureMcpServer ────────────────────────────────────────────────────────────

describe("ensureMcpServer", () => {
  it("throws when serverConfig is missing", () => {
    expect(() => ensureMcpServer({ serverConfig: null, settingsPath: tmpSettings() })).toThrow(
      /valid serverConfig/
    );
  });

  it("adds a new server entry and returns status=added", () => {
    const p = tmpSettings();
    const cfg = { command: "node", args: ["server.js"] };
    const result = ensureMcpServer({ serverConfig: cfg, settingsPath: p });
    expect(result.status).toBe("added");
    expect(JSON.parse(fs.readFileSync(p, "utf8")).mcpServers.zana).toEqual(cfg);
  });

  it("returns status=unchanged when config matches existing entry", () => {
    const p = tmpSettings();
    const cfg = { command: "node" };
    ensureMcpServer({ serverConfig: cfg, settingsPath: p });
    const result = ensureMcpServer({ serverConfig: cfg, settingsPath: p });
    expect(result.status).toBe("unchanged");
  });

  it("returns status=different when config differs and repairIfDifferent is false", () => {
    const p = tmpSettings();
    ensureMcpServer({ serverConfig: { command: "node" }, settingsPath: p });
    const result = ensureMcpServer({
      serverConfig: { command: "bun" },
      settingsPath: p,
    });
    expect(result.status).toBe("different");
    // original config must not be overwritten
    expect(JSON.parse(fs.readFileSync(p, "utf8")).mcpServers.zana.command).toBe("node");
  });

  it("updates config and returns status=updated when repairIfDifferent=true", () => {
    const p = tmpSettings();
    ensureMcpServer({ serverConfig: { command: "node" }, settingsPath: p });
    const result = ensureMcpServer({
      serverConfig: { command: "bun" },
      settingsPath: p,
      repairIfDifferent: true,
    });
    expect(result.status).toBe("updated");
    expect(JSON.parse(fs.readFileSync(p, "utf8")).mcpServers.zana.command).toBe("bun");
  });

  it("overwrites an existing entry and returns status=updated when overwrite=true, even if config matches", () => {
    const p = tmpSettings();
    const cfg = { command: "node" };
    ensureMcpServer({ serverConfig: cfg, settingsPath: p });
    // Identical config would normally yield "unchanged"; overwrite forces a write.
    const result = ensureMcpServer({ serverConfig: cfg, settingsPath: p, overwrite: true });
    expect(result.status).toBe("updated");
    expect(JSON.parse(fs.readFileSync(p, "utf8")).mcpServers.zana).toEqual(cfg);
  });

  it("registers the server even when settings.json is corrupt JSON (no silent skip)", () => {
    const p = tmpSettings();
    fs.writeFileSync(p, "{ this is not json ]");
    const result = ensureMcpServer({ serverConfig: { command: "node" }, settingsPath: p });
    expect(result.status).toBe("added");
    // File is now valid JSON with the server registered.
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    expect(saved.mcpServers.zana.command).toBe("node");
  });

  it("preserves a user's per-server env across a repair (does not clobber ZANA_WORKSPACE)", () => {
    const p = tmpSettings();
    writeClaudeSettings(
      { mcpServers: { zana: { command: "node", args: ["old.js"], env: { ZANA_WORKSPACE: "/my/project" } } } },
      p,
    );
    // Simulate an upgrade: new config has no env field, path changed.
    const result = ensureMcpServer({
      serverConfig: { command: "node", args: ["new.js"] },
      settingsPath: p,
      repairIfDifferent: true,
    });
    expect(result.status).toBe("updated");
    const saved = JSON.parse(fs.readFileSync(p, "utf8")).mcpServers.zana;
    expect(saved.args).toEqual(["new.js"]);
    expect(saved.env).toEqual({ ZANA_WORKSPACE: "/my/project" }); // preserved
  });

  it("returns unchanged with NO rewrite when env is the only field the caller omits (idempotent startup)", () => {
    // Env inheritance (claude-settings.ts:81-84) folds the stored per-server env
    // into serverConfig BEFORE the unchanged/different compare (:96-99). So a
    // boot-time re-registration using the canonical env-less config template
    // must compare EQUAL to a stored entry that differs only by that env, and
    // return "unchanged" without touching the file. Without the pre-compare
    // inheritance the daemon would rewrite the user's entire ~/.claude/settings.json
    // on every startup. The "preserves env across repair" test above also changes
    // `args`, so it lands in "updated"; this pins the pure-idempotence path where
    // the inherited env is the ONLY thing that would otherwise differ.
    const p = tmpSettings();
    writeClaudeSettings(
      { mcpServers: { zana: { command: "node", env: { ZANA_WORKSPACE: "/proj" } } } },
      p,
    );
    const before = fs.readFileSync(p, "utf8");
    const result = ensureMcpServer({
      serverConfig: { command: "node" }, // no env — equals stored once inherited
      settingsPath: p,
    });
    expect(result.status).toBe("unchanged");
    // The returned (current) config still carries the user's env...
    expect(result.serverConfig.env).toEqual({ ZANA_WORKSPACE: "/proj" });
    // ...and the file on disk was not rewritten (byte-for-byte identical).
    expect(fs.readFileSync(p, "utf8")).toBe(before);
  });

  it("does not override an env explicitly provided by the caller", () => {
    const p = tmpSettings();
    writeClaudeSettings(
      { mcpServers: { zana: { command: "node", env: { ZANA_WORKSPACE: "/old" } } } },
      p,
    );
    const result = ensureMcpServer({
      serverConfig: { command: "node", env: { ZANA_WORKSPACE: "/new" } },
      settingsPath: p,
      repairIfDifferent: true,
    });
    expect(result.status).toBe("updated");
    expect(JSON.parse(fs.readFileSync(p, "utf8")).mcpServers.zana.env).toEqual({ ZANA_WORKSPACE: "/new" });
  });

  it("removes legacy keys listed in migrateFrom", () => {
    const p = tmpSettings();
    // Seed with old "hive" key
    writeClaudeSettings({ mcpServers: { hive: { command: "old" } } }, p);
    ensureMcpServer({ serverConfig: { command: "node" }, settingsPath: p });
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    expect(saved.mcpServers.hive).toBeUndefined();
    expect(saved.mcpServers.zana).toBeDefined();
  });

  it("never deletes its OWN entry when serverName is (mistakenly) listed in migrateFrom", () => {
    // The migrateFrom loop guards each deletion with `legacyName !== serverName`
    // (claude-settings.ts:89). Without it, passing the managed server's own name
    // in migrateFrom would delete settings.mcpServers[serverName] BEFORE the
    // current-vs-next comparison — so `current` would read undefined and a
    // byte-identical config would be needlessly rewritten as "added" instead of
    // short-circuiting to "unchanged". Pin the guard: a self-referential
    // migrateFrom is a no-op, and an already-correct entry stays unchanged.
    const p = tmpSettings();
    writeClaudeSettings({ mcpServers: { zana: { command: "node" } } }, p);
    const result = ensureMcpServer({
      serverConfig: { command: "node" },
      settingsPath: p,
      migrateFrom: ["zana"],
    });
    expect(result.status).toBe("unchanged");
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    expect(saved.mcpServers.zana).toEqual({ command: "node" });
  });
});

// ── ensureStatusLine ──────────────────────────────────────────────────────────

describe("ensureStatusLine", () => {
  it("throws when scriptPath is missing", () => {
    expect(() => ensureStatusLine({ scriptPath: "", settingsPath: tmpSettings() })).toThrow(
      /scriptPath/
    );
  });

  it("adds statusLine and returns status=added on a fresh file", () => {
    const p = tmpSettings();
    const result = ensureStatusLine({ scriptPath: "/usr/local/bin/statusline.js", settingsPath: p });
    expect(result.status).toBe("added");
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    expect(saved.statusLine.type).toBe("command");
    expect(saved.statusLine.command).toContain("statusline.js");
  });

  it("returns status=unchanged when identical config already exists", () => {
    const p = tmpSettings();
    ensureStatusLine({ scriptPath: "/bin/sl.js", settingsPath: p });
    const result = ensureStatusLine({ scriptPath: "/bin/sl.js", settingsPath: p });
    expect(result.status).toBe("unchanged");
  });

  it("returns status=different for a non-legacy different config without repair", () => {
    const p = tmpSettings();
    writeClaudeSettings({ statusLine: { type: "command", command: "echo hi", padding: 1, refreshInterval: 30 } }, p);
    const result = ensureStatusLine({ scriptPath: "/bin/sl.js", settingsPath: p });
    expect(result.status).toBe("different");
  });

  it("replaces a legacy statusLine command when matched against legacyMarkers", () => {
    const p = tmpSettings();
    writeClaudeSettings(
      { statusLine: { type: "command", command: 'node "statusline-zana.sh"', padding: 1, refreshInterval: 30 } },
      p
    );
    const result = ensureStatusLine({ scriptPath: "/new/statusline.js", settingsPath: p });
    expect(result.status).toBe("updated");
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    expect(saved.statusLine.command).toContain("statusline.js");
  });

  it("overwrites a non-legacy different config when repairIfDifferent=true", () => {
    // Without repairIfDifferent this yields "different" (see test above). With
    // it, the repair branch (`if (!isLegacy && !repairIfDifferent)`) is skipped
    // and the user's custom statusLine is replaced with the desired one.
    const p = tmpSettings();
    writeClaudeSettings(
      { statusLine: { type: "command", command: "echo hi", padding: 1, refreshInterval: 30 } },
      p
    );
    const result = ensureStatusLine({
      scriptPath: "/new/statusline.js",
      settingsPath: p,
      repairIfDifferent: true,
    });
    expect(result.status).toBe("updated");
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    expect(saved.statusLine.command).toContain("statusline.js");
    expect(saved.statusLine.command).not.toContain("echo hi");
  });

  it("escapes double-quotes in scriptPath", () => {
    const p = tmpSettings();
    const weirdPath = '/path/with "quotes"/sl.js';
    ensureStatusLine({ scriptPath: weirdPath, settingsPath: p });
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    expect(saved.statusLine.command).toContain('\\"quotes\\"');
  });

  it("overwrites a non-object statusLine (legacy string form) unconditionally, without repair", () => {
    // The unchanged/different/legacy branch is gated on
    // `if (current && typeof current === "object")` (claude-settings.ts:134).
    // A statusLine stored as a bare STRING (an older Claude settings format)
    // is truthy but not an object, so that whole block is skipped: no
    // legacyMarkers check, no `repairIfDifferent` gate. Control falls straight
    // to `nextStatus = current ? "updated" : "added"` → "updated", and the
    // string is replaced with the desired command object. Pin that: a
    // non-object statusLine is ALWAYS repaired (never returns "different" the
    // way a custom OBJECT config does at :225), even though repairIfDifferent
    // is left at its false default.
    const p = tmpSettings();
    writeClaudeSettings({ statusLine: "node old-inline-statusline.sh" }, p);
    const result = ensureStatusLine({ scriptPath: "/new/statusline.js", settingsPath: p });
    expect(result.status).toBe("updated");
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    expect(saved.statusLine).toMatchObject({ type: "command" });
    expect(saved.statusLine.command).toContain("statusline.js");
  });
});
