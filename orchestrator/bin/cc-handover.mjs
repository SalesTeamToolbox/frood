#!/usr/bin/env node
// cc-handover.mjs — move desktop Claude Code sessions to gateway terminals.
//
//   node cc-handover.mjs list [--json]
//   node cc-handover.mjs pick [--mode go|zen|nvidia] [--dry-run] [--yes] [--force]
//
// Discovery reads every <pid>.json under CC_HANDOVER_SESSIONS (default
// ~/.claude/sessions), keeps rows whose /proc/<pid>/stat field 22 equals the
// file's procStart and whose entrypoint is claude-desktop, and joins the
// stream (handoff.mjs list --json) and transcript
// (~/.claude/projects/<slug>/<sessionId>.jsonl, slug = cwd with every char
// outside [A-Za-z0-9] replaced by -). The picker ticks rows active within
// 2 h that are not nested under a parent stream and not busy, then the move
// (no display, or no cwd: the rows are skipped, never claimed) claims the
// stream lease, spawns a
// terminal per row, mails the old session to stand down, and appends one
// jsonl line per row. All side effects go through one injectable deps object
// so tests use fakes (never a real terminal, mail or claim).
import "./no-window.mjs"; // hide console windows of every child process (Windows)
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { orchDir } from "./usage.mjs";
import { sendDeskMail } from "./desk.mjs";

export const FRESH_BYTES = 25 * 1024 * 1024;
export const FRESH_MB_DEFAULT = 25;
export const TICK_MS = 2 * 3600_000;

/** Fresh-transcript threshold in bytes: CC_HANDOVER_FRESH_MB (a positive
 * number) overrides the 25 MB default; anything else falls back to 25. */
export function freshBytes(env = process.env) {
  const mb = Number(env?.CC_HANDOVER_FRESH_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : FRESH_MB_DEFAULT) * 1024 * 1024;
}
const GIT_TIMEOUT_MS = 5000;
const STREAMS_TIMEOUT_MS = 10_000;
// The picker preflight shells to `python3 frood-cc-launcher.py <mode> --check`,
// which may start Frood and poll up to 60 s (plus a 15 s start call), so the
// timeout covers that whole window instead of killing a slow cold start.
export const PREFLIGHT_TIMEOUT_MS = 90_000;

// ---------------------------------------------------------------- roots

export function sessionsDir(env = process.env) {
  return env.CC_HANDOVER_SESSIONS || path.join(os.homedir(), ".claude", "sessions");
}

export function procDir(env = process.env) {
  return env.CC_HANDOVER_PROC || "/proc";
}

export function projectsDir(env = process.env) {
  return env.CC_HANDOVER_PROJECTS || path.join(os.homedir(), ".claude", "projects");
}

export function froodRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function handoffBin() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "handoff.mjs");
}

export function launcherPath() {
  return path.join(froodRoot(), "frood-cc-launcher.py");
}

// ---------------------------------------------------------------- small helpers

/** Slug rule: every character outside [A-Za-z0-9] becomes -. */
export function slugOf(cwd) {
  return String(cwd ?? "").replace(/[^A-Za-z0-9]/g, "-");
}

export function cut8(s) {
  return String(s ?? "").slice(0, 8);
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatAge(ms) {
  const m = Math.max(0, Math.floor(ms / 1000));
  if (m < 60) return `${m}s`;
  if (m < 3600) return `${Math.floor(m / 60)}m`;
  if (m < 48 * 3600) return `${Math.floor(m / 3600)}h`;
  return `${Math.floor(m / 86400)}d`;
}

export function lastLine(s) {
  const lines = String(s ?? "").split(/\r?\n/).filter((l) => l.trim() !== "");
  return lines.length ? lines[lines.length - 1] : "";
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// Field 22 of /proc/<pid>/stat is the start time (clock ticks since boot).
// The comm field (2) may hold spaces or parens, so cut after the last ")":
// tokens[0] is then field 3 and field 22 is tokens[19].
export function readProcStart(pid, procRoot) {
  try {
    const text = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
    const cut = text.lastIndexOf(")");
    if (cut < 0) return null;
    const tokens = text.slice(cut + 1).trim().split(/\s+/);
    const start = tokens[19];
    return start !== undefined && start !== "" ? String(start) : null;
  } catch {
    return null; // dead pid (or unreadable): not a live row
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null; // unparsable session files are skipped, never fatal
  }
}

// Every <pid>.json session file; unparsable files are skipped.
export function listSessionFiles(sessionsRoot) {
  let entries;
  try {
    entries = fs.readdirSync(sessionsRoot);
  } catch {
    return [];
  }
  const out = [];
  for (const name of entries) {
    const m = /^(\d+)\.json$/.exec(name);
    if (!m) continue;
    const data = readJsonFile(path.join(sessionsRoot, name));
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    out.push({ pid: Number(m[1]), data });
  }
  return out;
}

// Default handoff runner: one spawnSync per call (the streams list is loaded
// once per discover; claims run per row). Never throws: a dead handoff is an
// empty stream list / a failed claim, surfaced by the caller.
export function defaultRunHandoff(args) {
  try {
    const r = spawnSync(process.execPath, [handoffBin(), ...args], {
      encoding: "utf8",
      timeout: STREAMS_TIMEOUT_MS,
    });
    if (r.error) return { code: 1, stdout: "", stderr: String(r.error.message || r.error) };
    return { code: r.status ?? 1, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
  } catch (e) {
    return { code: 1, stdout: "", stderr: String((e && e.message) || e) };
  }
}

// The stream list, loaded once. Returns the raw array (empty when handoff is
// unreachable or its output is not JSON).
export function loadStreams(runHandoff = defaultRunHandoff) {
  const r = runHandoff(["list", "--json"]);
  if (!r || r.code !== 0) return [];
  try {
    const v = JSON.parse(String(r.stdout || ""));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// Default git runner: repo root + worktree flag for one cwd (5 s timeout).
// On any error the repo is the cwd itself (never throws).
export function defaultRunGit(cwd) {
  try {
    const r = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
    });
    if (r.error || r.status !== 0) return { repo: cwd, worktree: false };
    const root = String(r.stdout || "").trim() || cwd;
    const c = spawnSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
    });
    if (c.error || c.status !== 0) return { repo: root, worktree: false };
    const common = path.resolve(cwd, String(c.stdout || "").trim());
    return { repo: root, worktree: common !== path.join(root, ".git") };
  } catch {
    return { repo: cwd, worktree: false };
  }
}

// One live desktop row per session file. `env` carries the injectable roots
// (CC_HANDOVER_SESSIONS / _PROC / _PROJECTS, CLAUDE_CODE_SESSION_ID to skip
// the caller's own session); `streams` is loadStreams() output (fetched once
// by the caller); `runGit` resolves repo/worktree; `now` is Date.now.
export function discover({ env = process.env, streams = null, runGit = defaultRunGit, now = Date.now() } = {}) {
  const sDir = sessionsDir(env);
  const pDir = procDir(env);
  const jDir = projectsDir(env);
  const caller = env.CLAUDE_CODE_SESSION_ID;
  const list = streams ?? loadStreams();
  const rows = [];
  for (const { pid, data } of listSessionFiles(sDir)) {
    if (data.entrypoint !== "claude-desktop") continue;
    const sid = data.sessionId;
    if (typeof sid !== "string" || !sid) continue;
    if (caller && sid === caller) continue;
    const start = readProcStart(pid, pDir);
    if (start === null) continue; // dead pid: no stat
    if (String(data.procStart) !== start) continue; // pid was reused
    const cwd = typeof data.cwd === "string" && data.cwd ? data.cwd : "";
    const slug = slugOf(cwd);
    const transcript = path.join(jDir, slug, `${sid}.jsonl`);
    let tbytes = 0;
    let tmtime = 0;
    try {
      const st = fs.statSync(transcript);
      tbytes = st.size;
      tmtime = st.mtimeMs;
    } catch {
      // Missing transcript: 0 bytes, last_activity falls back to updatedAt.
    }
    const updated = Number(data.updatedAt) || 0;
    const git = runGit(cwd);
    let stream = null;
    let nested = false;
    for (const s of list) {
      if (!s || typeof s !== "object") continue;
      if (s.state === "done" || s.state === "parked") continue;
      if (s.held_session !== sid) continue;
      stream = typeof s.name === "string" ? s.name : null;
      // A row whose stream is held under a parent session moves with the
      // parent: shown nested and unticked by default.
      nested = Boolean(s.held_parent);
      break;
    }
    rows.push({
      pid,
      session_id: sid,
      host_session_id: typeof data.hostSessionId === "string" ? data.hostSessionId : null,
      name: typeof data.name === "string" ? data.name : "",
      status: typeof data.status === "string" ? data.status : "",
      cwd,
      repo: git.repo,
      worktree: git.worktree,
      stream,
      nested,
      // Never set by the held_session-only join above, but the picker and
      // the move both gate on it: a row whose stream is held by another
      // session is unticked/untickable without --force and skipped by
      // runMove without force. Kept as the enforcement point for that rule.
      held_by: null,
      last_activity: Math.max(updated, tmtime),
      transcript_bytes: tbytes,
      transcript_path: transcript,
    });
  }
  rows.sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : b.last_activity - a.last_activity));
  return rows;
}

// ---------------------------------------------------------------- display

export function homeRel(p, home = os.homedir()) {
  const s = String(p ?? "");
  return s === home ? "." : s.startsWith(home + path.sep) ? s.slice(home.length + 1) : s;
}

/** A row is tickable unless its stream is held by another session (needs --force). */
export function tickable(row, force = false) {
  return !row.held_by || force;
}

/** Default tick: active within the last 2 h, not nested under a parent stream,
 * and not busy. A stream row idle longer than that stays unticked (shown with
 * its stream name and idle age). Held rows stay unticked without --force;
 * --force overrides only the held rule, never nested or busy. */
export function defaultTicked(row, now = Date.now(), force = false) {
  if (!tickable(row, force)) return false;
  if (row.nested) return false;
  if (row.status === "busy") return false;
  return now - row.last_activity < TICK_MS;
}

export function rowKind(row, limit = freshBytes()) {
  if (row.stream) return "stream";
  if (row.transcript_bytes > limit) return "fresh";
  return "fork";
}

// [x] 3  [frood-stream] frood/.claude/worktrees/x  "name"  idle 12m  1.4 MB
export function formatRow(n, row, ticked, { now = Date.now(), home = os.homedir() } = {}) {
  const box = ticked ? "x" : " ";
  const stream = row.stream ? `[${row.stream}]` : "[--]";
  let extra = "";
  if (rowKind(row) === "fresh") extra = " fresh (big transcript)";
  if (row.nested) extra += " nested";
  if (row.held_by) extra += ` held by ${cut8(row.held_by)}`;
  if (row.worktree) extra += " worktree";
  const age = row.last_activity ? formatAge(now - row.last_activity) : "-";
  const state = row.status === "busy" ? "busy" : `idle ${age}`;
  return `[${box}] ${n}  ${stream} ${homeRel(row.cwd, home)}  "${row.name || cut8(row.session_id)}"  ${state}  ${formatBytes(row.transcript_bytes)}${extra}`;
}

export function renderList(rows, ticked, { now = Date.now(), home = os.homedir(), error = null } = {}) {
  const lines = rows.map((row, i) => formatRow(i + 1, row, ticked[i], { now, home }));
  if (error) lines.push(`error: ${error}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------- picker

// Apply one prompt line to the tick vector. Returns {ticked, done, quit}.
// Throws (bad input: reprint the list with the message) on anything else.
export function applyToggle(input, ticked, rows, force = false) {
  const raw = String(input ?? "").trim().toLowerCase();
  if (raw === "") return { ticked, done: true, quit: false };
  if (raw === "q") return { ticked, done: false, quit: true };
  const next = ticked.slice();
  if (raw === "a") {
    rows.forEach((row, i) => {
      if (tickable(row, force)) next[i] = true;
    });
    return { ticked: next, done: false, quit: false };
  }
  if (raw === "n") {
    return { ticked: next.fill(false), done: false, quit: false };
  }
  const tokens = raw.split(/[\s,]+/).filter(Boolean);
  if (!tokens.length) throw new Error("use numbers like 1 3-5, a, n, Enter or q");
  for (const tok of tokens) {
    let lo;
    let hi;
    const range = /^(\d+)-(\d+)$/.exec(tok);
    if (range) {
      lo = Number(range[1]);
      hi = Number(range[2]);
      if (lo > hi) [lo, hi] = [hi, lo];
    } else if (/^\d+$/.exec(tok)) {
      lo = hi = Number(tok);
    } else {
      throw new Error(`bad selection ${JSON.stringify(tok)}: use numbers like 1 3-5, a, n, Enter or q`);
    }
    if (lo < 1 || hi > rows.length) {
      throw new Error(`bad selection ${JSON.stringify(tok)}: rows run 1-${rows.length}`);
    }
    for (let k = lo; k <= hi; k++) {
      if (!tickable(rows[k - 1], force)) {
        throw new Error(`row ${k} is held by ${cut8(rows[k - 1].held_by)} (use --force to take it)`);
      }
      next[k - 1] = !next[k - 1];
    }
  }
  return { ticked: next, done: false, quit: false };
}

const PROMPT = "toggle numbers (e.g. 1 3-5), a=all, n=none, Enter=go, q=quit: ";

// Run the interactive picker. `answers` (tests) feeds one prompt line each;
// exhausted answers read as EOF. Returns the selected rows, or null on quit.
export async function runPicker(rows, { yes = false, force = false, now = Date.now(), answers = null, print = console.log } = {}) {
  let ticked = rows.map((row) => defaultTicked(row, now, force));
  if (yes) return rows.filter((_, i) => ticked[i]);
  let pending = answers ? answers.slice() : null;
  let rl = null;
  const ask = () =>
    pending
      ? Promise.resolve(pending.length ? pending.shift() : null)
      : new Promise((resolve) => {
          if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          rl.question(PROMPT, (line) => resolve(line));
        });
  try {
    for (;;) {
      print(renderList(rows, ticked, { now }));
      const line = await ask();
      if (line === null || line === undefined) return null; // EOF or q
      try {
        const out = applyToggle(line, ticked, rows, force);
        ticked = out.ticked;
        if (out.quit) return null;
        if (out.done) return rows.filter((_, i) => ticked[i]);
      } catch (e) {
        print(renderList(rows, ticked, { now, error: e.message }));
      }
    }
  } finally {
    if (rl) rl.close();
  }
}

// ---------------------------------------------------------------- launch + move

// Launch argv for one row (base: xdg-terminal-exec --title --dir -- python3
// launcher <mode> --here --). The gateway token never appears: the launcher
// reads it from .env itself.
export function buildLaunch(row, newId, { mode = "go", root = froodRoot() } = {}) {
  const launcher = path.join(root, "frood-cc-launcher.py");
  const kind = rowKind(row);
  const repoBase = path.basename(row.repo || row.cwd || "session");
  let title;
  let claudeArgs;
  if (kind === "stream") {
    title = `[${row.stream}] ${repoBase}`;
    claudeArgs = ["--session-id", newId, `/frood-next ${row.stream}`];
  } else if (kind === "fork") {
    title = `${repoBase}: ${row.name || path.basename(row.cwd || "session")}`;
    claudeArgs = ["--resume", row.session_id, "--fork-session", "--session-id", newId];
  } else {
    title = `${repoBase}: ${row.name || path.basename(row.cwd || "session")}`;
    const prompt =
      `You continue desktop session ${row.session_id}. ` +
      `Its transcript is ${row.transcript_path}; read the tail, not the whole file. ` +
      `Ask the owner what to pick up.`;
    claudeArgs = ["--session-id", newId, prompt];
  }
  const argv = [
    "xdg-terminal-exec",
    `--title=${title}`,
    `--dir=${row.cwd}`,
    "--",
    "python3",
    launcher,
    mode,
    "--here",
    "--",
    ...claudeArgs,
  ];
  return { argv, title, kind };
}

export function mailBody({ newId, stream, cwd }) {
  return (
    `Terminal session ${newId} now owns this work (stream: ${stream || "none"}, cwd: ${cwd}).\n` +
    `stand down: stop work, do not claim or commit; the terminal session owns this now. ` +
    `Resume here only after the owner says so.`
  );
}

export function lockPath() {
  return path.join(orchDir(), "cc-handover.lock");
}

export function jsonlPath() {
  return path.join(orchDir(), "cc-handover.jsonl");
}

// Create the lock with O_EXCL ({pid, at}). A lock whose pid is dead (or
// unreadable) is stale and replaced. Returns release(). Throws {exitCode: 5}
// when a live pid holds it.
export function acquireLock() {
  const file = lockPath();
  const mine = { pid: process.pid, at: new Date().toISOString() };
  const take = () => {
    const fd = fs.openSync(file, "wx");
    try {
      fs.writeFileSync(fd, JSON.stringify(mine));
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    take();
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    let owner = null;
    try {
      owner = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      owner = null;
    }
    const holder = Number(owner && owner.pid);
    if (Number.isInteger(holder) && holder > 0 && pidAlive(holder)) {
      const err = new Error(`cc-handover: another picker (pid ${holder}) holds the move lock`);
      err.exitCode = 5;
      throw err;
    }
    fs.rmSync(file, { force: true }); // stale (dead pid or junk): replace it
    take();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const cur = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Number(cur.pid) === process.pid) fs.rmSync(file, { force: true });
    } catch {
      // Already gone (or replaced): leave it alone.
    }
  };
}

// Resolve a command against PATH (null when not executable). Used to check
// the terminal launcher before any stream lease is claimed.
export function resolveOnPath(cmd) {
  try {
    if (cmd.includes(path.sep)) {
      fs.accessSync(cmd, fs.constants.X_OK);
      return cmd;
    }
    for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, cmd);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // not here; keep looking
      }
    }
  } catch {
    // Unreadable PATH or command: not resolvable.
  }
  return null;
}

// Default side effects (replaced by fakes in tests).
export const defaultDeps = {
  // Promise settled by the child's spawn/error events: Node reports ENOENT
  // and friends asynchronously, so a fire-and-forget spawn can never observe
  // a failed exec. The detached child is unref'd; only the spawn event is awaited.
  spawnTerminal(argv) {
    return new Promise((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore" });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  },
  resolveTerminal: (cmd) => resolveOnPath(cmd),
  runHandoff: defaultRunHandoff,
  sendMail: (to, subject, body) => sendDeskMail(to, subject, body),
  preflight(mode) {
    const r = spawnSync("python3", [launcherPath(), mode, "--check"], {
      encoding: "utf8",
      timeout: PREFLIGHT_TIMEOUT_MS,
    });
    if (r.error) return { code: 1, lastLine: String(r.error.message || r.error) };
    const line = lastLine(r.stderr) || lastLine(r.stdout);
    return { code: r.status ?? 1, lastLine: line || `preflight exited ${r.status ?? "?"}` };
  },
  now: () => Date.now(),
  uuid: () => crypto.randomUUID(),
};

// The move, in mandate order: preflight once, then per row (new id, claim
// stream rows, spawn the terminal, mail the old session, append the jsonl
// line). Returns an exit code. --dry-run prints everything and touches
// nothing (no lock file either).
export async function runMove(selected, { mode = "go", dryRun = false, force = false, deps = defaultDeps, print = console.log, now = null, env = process.env } = {}) {
  const d = { ...defaultDeps, ...deps };
  const clock = now ?? d.now;
  const root = froodRoot();
  if (dryRun) {
    print(`would run: python3 ${launcherPath()} ${mode} --check`);
    for (const row of selected) {
      const newId = d.uuid();
      const { argv, kind } = buildLaunch(row, newId, { mode, root });
      if (row.stream) print(`would claim: handoff.mjs claim --stream ${row.stream} --by cc --session ${newId} --takeover`);
      print(`would spawn: ${argv.join(" ")}`);
      print(`would mail ${cut8(row.session_id)}: moved to terminal (${kind})`);
      print(`would append: ${JSON.stringify({ old: row.session_id, new: newId, stream: row.stream, cwd: row.cwd, mode, how: kind })}`);
    }
    return 0;
  }
  let release;
  try {
    release = acquireLock();
  } catch (e) {
    print(e.message);
    return e.exitCode ?? 5;
  }
  const onSigint = () => {
    try {
      release();
    } finally {
      process.exit(130);
    }
  };
  process.on("SIGINT", onSigint);
  try {
    // No display means no terminal can open: skip every row with one line
    // before any claim is made (exit 3).
    if (!env.WAYLAND_DISPLAY && !env.DISPLAY) {
      print("no display: WAYLAND_DISPLAY and DISPLAY are unset, no terminal can be opened");
      return 3;
    }
    const pre = d.preflight(mode);
    if (pre.code !== 0) {
      print(pre.lastLine);
      return 3;
    }
    // The terminal launcher must resolve before any lease is claimed: a
    // missing xdg-terminal-exec (no display, ssh) would otherwise move the
    // stream lease to a session that never starts. Fall back to printing the
    // --here command for every row instead.
    if (!d.resolveTerminal("xdg-terminal-exec")) {
      print("xdg-terminal-exec is not on PATH: no terminal can be opened; printing --here commands to run by hand");
      for (const row of selected) {
        const newId = d.uuid();
        const { argv, kind } = buildLaunch(row, newId, { mode, root });
        const tag = row.stream ? `[${row.stream}]` : "[--]";
        print(`${tag} ${cut8(row.session_id)} skipped: no terminal launcher on PATH`);
        print(`to run by hand in ${row.cwd}: ${argv.slice(argv.indexOf("python3")).join(" ")}`);
        appendRecord({ row, newId, stream: row.stream, mode, how: kind, mailed: false, ok: false, now: clock });
      }
      return 0;
    }
    for (const row of selected) {
      const newId = d.uuid();
      const { argv, kind } = buildLaunch(row, newId, { mode, root });
      const tag = row.stream ? `[${row.stream}]` : "[--]";
      if (!row.cwd) {
        const manual = argv.slice(argv.indexOf("python3")).join(" ");
        print(`${tag} ${cut8(row.session_id)} skipped: no cwd; to run by hand: ${manual}`);
        appendRecord({ row, newId, stream: row.stream, mode, how: kind, mailed: false, ok: false, now: clock });
        continue;
      }
      if (row.held_by && !force) {
        print(`${tag} ${cut8(row.session_id)} skipped: held by ${cut8(row.held_by)} (use --force to take it)`);
        continue;
      }
      if (row.stream) {
        const claim = d.runHandoff(["claim", "--stream", row.stream, "--by", "cc", "--session", newId, "--takeover"]);
        if (!claim || claim.code !== 0) {
          print(`${tag} ${cut8(row.session_id)} skipped: ${lastLine(claim && claim.stderr) || `claim exited ${claim ? claim.code : "?"}`}`);
          continue;
        }
      }
      try {
        await d.spawnTerminal(argv);
      } catch (e) {
        if (row.stream) {
          d.runHandoff(["claim", "--stream", row.stream, "--by", "cc", "--session", row.session_id, "--takeover"]);
        }
        const manual = argv.slice(argv.indexOf("python3")).join(" ");
        print(`${tag} ${cut8(row.session_id)} spawn failed, rolled back${row.stream ? " claim" : ""}: ${String((e && e.message) || e)}`);
        print(`to run by hand in ${row.cwd}: ${manual}`);
        appendRecord({ row, newId, stream: row.stream, mode, how: kind, mailed: false, ok: false, now: clock });
        continue;
      }
      const mailed = d.sendMail(row.session_id, "moved to terminal", mailBody({ newId, stream: row.stream, cwd: row.cwd })) === true;
      appendRecord({ row, newId, stream: row.stream, mode, how: kind, mailed, ok: true, now: clock });
      print(`${tag} ${cut8(row.session_id)} -> terminal ${cut8(newId)} (${kind})${mailed ? "" : " mail not sent"}`);
    }
    return 0;
  } finally {
    process.removeListener("SIGINT", onSigint);
    release();
  }
}

function appendRecord({ row, newId, stream, mode, how, mailed, ok, now }) {
  const line = {
    at: new Date(now()).toISOString(),
    old: row.session_id,
    new: newId,
    stream: stream || null,
    cwd: row.cwd,
    mode,
    how,
    mailed,
    ok,
  };
  fs.mkdirSync(path.dirname(jsonlPath()), { recursive: true });
  fs.appendFileSync(jsonlPath(), JSON.stringify(line) + "\n");
}

// ---------------------------------------------------------------- CLI

function usageError(msg) {
  console.error(`cc-handover: ${msg}`);
  console.error("usage: cc-handover.mjs list [--json]");
  console.error("       cc-handover.mjs pick [--mode go|zen|nvidia] [--dry-run] [--yes] [--force]");
  return 2;
}

async function cmdList(rest) {
  for (const a of rest) {
    if (a !== "--json") return usageError(`unexpected argument ${JSON.stringify(a)}`);
  }
  const rows = discover({ streams: loadStreams() });
  if (rest.includes("--json")) {
    console.log(JSON.stringify(rows, null, 2));
  } else if (!rows.length) {
    console.log("(no live desktop sessions)");
  } else {
    const now = Date.now();
    console.log(renderList(rows, rows.map((row) => defaultTicked(row, now)), { now }));
  }
  return 0;
}

async function cmdPick(rest) {
  let mode = "go";
  let dryRun = false;
  let yes = false;
  let force = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--mode") {
      mode = rest[++i];
    } else if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--yes") {
      yes = true;
    } else if (a === "--force") {
      force = true;
    } else {
      return usageError(`unexpected argument ${JSON.stringify(a)}`);
    }
  }
  if (mode !== "go" && mode !== "zen" && mode !== "nvidia") return usageError("--mode must be go, zen or nvidia");
  const rows = discover({ streams: loadStreams() });
  if (!rows.length) {
    console.log("(no live desktop sessions)");
    return 0;
  }
  const selected = await runPicker(rows, { yes, force });
  if (!selected) return 0; // q or EOF: do nothing
  if (!selected.length) {
    console.log("nothing selected");
    return 0;
  }
  return runMove(selected, { mode, dryRun, force });
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "list") return cmdList(rest);
  if (cmd === "pick") return cmdPick(rest);
  return usageError(cmd === undefined ? "a command is required" : `unknown command ${JSON.stringify(cmd)}`);
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invoked) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code ?? 0),
    (e) => {
      console.error(`cc-handover: ${e.message}`);
      process.exit(e.exitCode ?? 1);
    },
  );
}
