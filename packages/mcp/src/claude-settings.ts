const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function getClaudeSettingsPath() {
  return path.join(os.homedir(), ".claude", "settings.json");
}

function readClaudeSettings(settingsPath = getClaudeSettingsPath()) {
  if (!fs.existsSync(settingsPath)) return {};
  const raw = fs.readFileSync(settingsPath, "utf8");
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    // A hand-edited settings.json with a syntax error must NOT throw here — that
    // would abort the whole read-modify-write and (via setup.ts's catch) leave
    // the server unregistered with only a scrolled-past warning. Surface it and
    // treat as empty so registration still proceeds. The subsequent atomic write
    // will replace the corrupt file with valid JSON.
    throw new SettingsParseError(settingsPath, err);
  }
}

// Distinguish "settings.json is corrupt JSON" from other read errors so callers
// can decide whether to overwrite. Carries the path for a clear message.
class SettingsParseError extends Error {
  path: string;
  constructor(settingsPath, cause) {
    super(`invalid JSON in ${settingsPath}: ${cause && cause.message ? cause.message : cause}`);
    this.name = "SettingsParseError";
    this.path = settingsPath;
  }
}

function writeClaudeSettings(settings, settingsPath = getClaudeSettingsPath()) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  // Atomic write: a crash mid-write of this file would corrupt the user's ENTIRE
  // Claude settings (every MCP server, not just zana). Write to a temp file and
  // rename — rename is atomic on POSIX, so a reader ever sees the whole old file
  // or the whole new one, never a torn half.
  const tmpPath = `${settingsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, settingsPath);
}

function ensureMcpServer({
  serverName = "zana",
  serverConfig,
  settingsPath = getClaudeSettingsPath(),
  overwrite = false,
  repairIfDifferent = false,
  migrateFrom = ["hive"],
}) {
  if (!serverConfig || typeof serverConfig !== "object") {
    throw new Error("ensureMcpServer requires a valid serverConfig object");
  }

  let settings;
  try {
    settings = readClaudeSettings(settingsPath);
  } catch (err) {
    if (err instanceof SettingsParseError) {
      // Corrupt settings.json — don't abort registration. Start from an empty
      // object; the atomic write below replaces the broken file with valid JSON.
      // (We lose any hand-added keys, but the alternative is the server never
      // registering at all, which is a silent, worse failure.)
      settings = {};
    } else {
      throw err;
    }
  }
  if (!settings.mcpServers || typeof settings.mcpServers !== "object") {
    settings.mcpServers = {};
  }

  // Preserve the user's per-server `env` (e.g. ZANA_WORKSPACE / ZANA_TERMINAL_ID
  // for per-project tenant isolation) across a repair. Without this, every
  // upgrade rewrites the entry with only { command, args } and silently drops
  // the user's workspace binding. Only inherit env the caller didn't specify.
  const existingEnv = settings.mcpServers[serverName]?.env;
  if (existingEnv && typeof existingEnv === "object" && !serverConfig.env) {
    serverConfig = { ...serverConfig, env: existingEnv };
  }

  // Hard cutover support: remove legacy server keys when migrating to new key.
  if (Array.isArray(migrateFrom)) {
    for (const legacyName of migrateFrom) {
      if (legacyName && legacyName !== serverName && settings.mcpServers[legacyName]) {
        delete settings.mcpServers[legacyName];
      }
    }
  }

  const current = settings.mcpServers[serverName];
  if (!overwrite && current) {
    const currentJson = JSON.stringify(current);
    const nextJson = JSON.stringify(serverConfig);
    if (currentJson === nextJson) {
      return { status: "unchanged", settingsPath, serverName, serverConfig: current };
    }
    if (!repairIfDifferent) {
      return { status: "different", settingsPath, serverName, serverConfig: current };
    }
  }

  const nextStatus = current ? "updated" : "added";
  settings.mcpServers[serverName] = serverConfig;
  writeClaudeSettings(settings, settingsPath);

  return { status: nextStatus, settingsPath, serverName, serverConfig };
}

function ensureStatusLine({
  scriptPath,
  settingsPath = getClaudeSettingsPath(),
  repairIfDifferent = false,
  legacyMarkers = ["statusline-zana.sh"],
}) {
  if (!scriptPath || typeof scriptPath !== "string") {
    throw new Error("ensureStatusLine requires a scriptPath");
  }

  const settings = readClaudeSettings(settingsPath);
  const escaped = scriptPath.replace(/"/g, '\\"');
  const desired = {
    type: "command",
    command: `node "${escaped}"`,
    padding: 1,
    refreshInterval: 30,
  };

  const current = settings.statusLine;
  if (current && typeof current === "object") {
    if (JSON.stringify(current) === JSON.stringify(desired)) {
      return { status: "unchanged", settingsPath };
    }
    const isLegacy =
      typeof current.command === "string" &&
      legacyMarkers.some((m) => current.command.includes(m));
    if (!isLegacy && !repairIfDifferent) {
      return { status: "different", settingsPath };
    }
  }

  const nextStatus = current ? "updated" : "added";
  settings.statusLine = desired;
  writeClaudeSettings(settings, settingsPath);
  return { status: nextStatus, settingsPath };
}

module.exports = {
  getClaudeSettingsPath,
  readClaudeSettings,
  writeClaudeSettings,
  ensureMcpServer,
  ensureStatusLine,
  SettingsParseError,
};
