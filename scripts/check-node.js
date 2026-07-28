#!/usr/bin/env node
"use strict";
//
// Native-ABI preflight — the ONE thing that must hold before tests or the
// daemon touch SQLite.
//
// Zana ships better-sqlite3 as a native addon. If the installed addon was
// compiled for a different Node ABI than the running Node, the FIRST
// `new Database()` throws a cryptic `NODE_MODULE_VERSION` error deep inside a
// test or the daemon, far from the cause. (Seen 2026-07-28: dev box on Node 24
// / ABI 137, addon built for ABI 127 → 42 red tests, all one root cause.)
//
// This probes the ACTUAL installed addon by opening an in-memory handle. That
// is the true invariant — not "Node is exactly the pinned major", which would
// false-block a dev who rebuilt the addon for their own Node. If the addon
// isn't installed yet (preinstall) or loads cleanly, we exit 0. Only a genuine
// ABI mismatch fails, with the exact fix.
//
// Wired into `pretest`; mirrored (stricter — exact major) by the daemon's own
// startup guard, since the daemon runs the SHIPPED prebuilt. The canonical
// version lives in package.json "volta.node" — bump there and both follow.

const fs = require("node:fs");
const path = require("node:path");

const ABI_BY_MAJOR = { 20: 115, 22: 127, 23: 131, 24: 137 };

function pinnedMajor() {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")
    );
    const v = pkg.volta && pkg.volta.node;
    return v ? parseInt(String(v).split(".")[0], 10) : null;
  } catch {
    return null;
  }
}

let Database;
try {
  Database = require("better-sqlite3");
} catch (err) {
  // Not installed yet (preinstall) or resolution failed — nothing to probe.
  // `npm install` will build it; the pretest run afterwards is the real gate.
  process.exit(0);
}

try {
  // better-sqlite3 loads its native addon lazily inside the constructor, so an
  // ABI mismatch only surfaces here — not at require() above.
  const probe = new Database(":memory:");
  probe.close();
  process.exit(0);
} catch (err) {
  const currentMajor = parseInt(process.versions.node.split(".")[0], 10);
  const currentAbi = process.versions.modules;
  const pin = pinnedMajor();
  const pinAbi = pin ? ABI_BY_MAJOR[pin] || "?" : "?";

  process.stderr.write(
    `\x1b[31m[zana] better-sqlite3 native addon failed to load\x1b[0m\n` +
      `  Running: Node ${currentMajor} (ABI ${currentAbi})\n` +
      (pin ? `  Pinned:  Node ${pin} (ABI ${pinAbi}) — package.json "volta.node"\n` : "") +
      `  Error:   ${String((err && err.message) || err).split("\n")[0]}\n` +
      `\n` +
      `The installed addon was compiled for a different Node ABI. Fix (pick one):\n` +
      `  • npm rebuild better-sqlite3     — recompile for your current Node\n` +
      (pin ? `  • volta / nvm use ${pin}          — switch to the pinned Node\n` : "") +
      `\n` +
      `Note: the daemon ships a prebuilt addon and requires the pinned Node major;\n` +
      `rebuilding lets local dev/tests run on another Node, but not the shipped daemon.\n`
  );
  process.exit(1);
}
