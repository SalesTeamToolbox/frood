#!/usr/bin/env node
// Tiny settings store for orchestrator preferences.
//
//   node bin/settings.mjs get <key>      prints the effective value, exit 0 (unknown key: exit 2)
//   node bin/settings.mjs set <key> <true|false>   writes atomically, exit 0 (unknown key / non-boolean: exit 2)
//   node bin/settings.mjs list           prints the effective settings as JSON, exit 0
//
// State: <ORCH_HOME || ~>/.config/orchestrator/settings.json
//   Missing or unreadable file  -> the defaults apply.
//   Corrupt file                -> the defaults apply, exit 0.
//
// Defaults (from code): { "archive_nested_sessions": true, "archive_finished_sessions": true,
//                         "auto_next_module": true, "auto_push": true, "fresh_successor": true,
//                         "repo_scoped_streams": true, "desk_desktop_notify": false }
//   `install.mjs` is intentionally not edited: the default ships from here.
//
// Exports `getSetting(key)` for other scripts. `getSetting` always returns a
// boolean for a known key: a non-boolean value in the file is ignored and the
// default applies, nothing throws.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function desktopNotify() {
  return process.env.ORCH_DESKTOP_NOTIFY === "1" || getSetting("desk_desktop_notify");
}

// Known keys and their defaults.
// `repo_scoped_streams` makes `handoff.mjs show/claim/consume` and the desk's holder mail
// only see streams of the repo the process runs in ("current repo" = the main checkout root
// of the cwd's repo, resolved worktree-proof as the parent of `git rev-parse --path-format=absolute
// --git-common-dir`, as board.mjs/dispatch.mjs resolve it). A stream is in scope when its `repo`
// equals the current repo; an empty-`repo` stream is in scope only when its `plan` resolves inside
// the current repo; nothing is in scope when the cwd is not in a git repo. `--all-repos` on `show` and the global
// `list`/`list --json` views are unaffected. `settings.mjs set repo_scoped_streams false`
// restores today's behaviour (the off switch, also noted in the orchestrator Standing rules).
export const DEFAULTS = Object.freeze({
  desk_desktop_notify: false,
  archive_nested_sessions: true, // archive finished nested children once their work has shipped
  archive_finished_sessions: true, // archive a finished top-level session once its stream ships; default on
  auto_next_module: true, // top-level parent starts the next module's nested session without asking
  auto_push: true, // top-level parent pushes the base branch after its train lands a ticket
  fresh_successor: true, // long top-level session hands off to a fresh, detached top-level successor
  repo_scoped_streams: true, // streams are scoped to the current git repo; false = global view everywhere
});

export function settingsFile() {
  return path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "settings.json");
}

// Read the file, or {} when missing, unreadable or corrupt: defaults apply.
export function readSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return {};
  } catch {
    return {};
  }
}

// Effective value for a known key: the file's value if it is a boolean, else
// the default. Unknown keys return undefined (the CLI treats them as an error,
// exit 2). Using Object.hasOwn (not `in`) so prototype keys such as
// `toString` / `constructor` are rejected rather than resolved.
export function getSetting(key) {
  if (!Object.hasOwn(DEFAULTS, key)) return undefined;
  const file = readSettings();
  if (Object.hasOwn(file, key)) {
    const v = file[key];
    return typeof v === "boolean" ? v : DEFAULTS[key];
  }
  return DEFAULTS[key];
}

// All effective settings (defaults overlaid with the file's known keys).
export function effectiveSettings() {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) out[key] = getSetting(key);
  return out;
}

function writeSettings(key, value) {
  const file = settingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true }); // create parent dir if missing
  const current = readSettings();
  current[key] = value;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", { encoding: "utf8" });
    fs.renameSync(tmp, file); // atomic on the same filesystem
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    console.error(`settings: cannot write ${file}: ${e.message}`); // one line, no stack trace
    return 1;
  }
  return 0;
}

function isBooleanString(v) {
  return v === "true" || v === "false";
}

async function main(argv) {
  const [cmd, key, value] = argv;
  switch (cmd) {
    case "get":
      if (!key) {
        console.error("usage: settings.mjs get <key>");
        return 2;
      }
      if (!Object.hasOwn(DEFAULTS, key)) {
        console.error(`settings: unknown key "${key}"`);
        return 2;
      }
      console.log(String(getSetting(key)));
      return 0;
    case "set":
      if (!key || value === undefined) {
        console.error('usage: settings.mjs set <key> <true|false>');
        return 2;
      }
      if (!Object.hasOwn(DEFAULTS, key)) {
        console.error(`settings: unknown key "${key}"`);
        return 2; // file unchanged
      }
      if (!isBooleanString(value)) {
        console.error(`settings: value for "${key}" must be true or false, got "${value}"`);
        return 2; // file unchanged
      }
      return writeSettings(key, value === "true");
    case "list":
      console.log(JSON.stringify(effectiveSettings()));
      return 0;
    default:
      console.error('usage: settings.mjs <get <key> | set <key> <true|false> | list>');
      return 2;
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
// No top-level await: handoff.mjs imports this module, and a top-level await would make every
// module that imports it an async ESM graph that `require()` refuses (ERR_REQUIRE_ASYNC_MODULE).
if (isMain) Promise.resolve(main(process.argv.slice(2))).then((code) => process.exit(code));
