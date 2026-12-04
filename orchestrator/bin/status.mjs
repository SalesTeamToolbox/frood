#!/usr/bin/env node
// Read-only one-command status: what is held, why, and what shipped. Built for the
// desktop app's Run button on a single-line `bash` fence — see the card rule in
// orchestrator/commands/frood-orchestrator.md (WAITING / NEEDS YOU / BLOCKED cards
// end with one: `node {{ORCH_REPO}}/bin/status.mjs <tickets this stream waits on>`).
//
//   node bin/status.mjs [ticket…] [--json]
//
// Sections, in order: building, held, streams, merged, claude, go. A successful
// section is a header line (`building:`) and at most 12 content lines. Every external
// read is guarded: a failing section prints exactly one line `<section>: <message>`
// (`held: unavailable (...)`, `merged: (git unavailable)`, `claude: no snapshot`)
// and the command still exits 0. Exit 2 only on bad usage. Whole run targets well
// under 10 s. Never prints message bodies, prompts, tokens or secrets.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// Read-only, honours ORCH_HOME via orchRoot; returns stream objects with a derived
// `state` (parked/done from `status`; stale from written_at; else consumed_at ?
// consumed : pending). Corrupt files surface as {name, state: "corrupt"}.
import { listStreams } from "./handoff.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DISPATCH_BIN = process.env.ORCH_DISPATCH_BIN || path.join(HERE, "dispatch.mjs");
const DISPATCH_TIMEOUT_MS = 10000;
const GIT_TIMEOUT_MS = 10000;
const STREAM_SECTION_MAX = 12;

class Usage extends Error {}
// Thrown when the dispatch binary itself cannot be spawned for a ticket (missing
// binary, ENOENT, spawn timeout). A non-zero exit from a *running* binary is a
// per-ticket failure instead and is reported on that ticket's own line.
class DispatchBinaryDown extends Error {}
const cut = (s, n) => String(s ?? "").slice(0, n);
const durMs = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return "n/a";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? `${m % 60}m` : ""}`;
};
const pctOrNa = (v) => (v == null ? "n/a" : `${v}%`);

function repoRoot(cwd) {
  try {
    const c = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS,
    }).trim();
    return c || null;
  } catch { return null; }
}
// Git root of the cwd, falling back to the git root of this file's own tree, so the
// command works from any cwd and still reports the repo's merges. Fails soft to null.
const ROOT = (() => {
  const fromCwd = repoRoot(process.cwd());
  if (fromCwd) return fromCwd;
  try { return repoRoot(path.dirname(HERE)) || null; } catch { return null; }
})();

/** First line of `dispatch.mjs plan <ticket>` (via ORCH_DISPATCH_BIN when set). */
function planFirstLine(ticket) {
  const r = spawnSync(process.execPath, [DISPATCH_BIN, "plan", ticket], {
    encoding: "utf8", timeout: DISPATCH_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.error) throw new DispatchBinaryDown(r.error.code === "ETIMEDOUT" ? "dispatch timeout" : r.error.message);
  if (r.status !== 0) throw new Error(`dispatch exit ${r.status ?? r.signal ?? "non-zero"}`);
  return (String(r.stdout || "").split(/\r?\n/).filter(Boolean)[0] || "").trimEnd();
}

/** Map a `dispatch.mjs plan <ticket>` first line to what the owner wants to see:
 *  `group N: …`        → `<id> go (group N)`   (a runnable ticket)
 *  `held: <id> — …`    → same minus the `held: ` prefix
 *  anything else       → the raw line
 *  Cut at 160 chars. */
function planLine(ticket, line) {
  const g = /^group (\d+):/.exec(line);
  if (g) return cut(`${ticket} go (group ${g[1]})`, 160);
  const h = /^held: (.*)$/.exec(line);
  if (h) return cut(h[1], 160);
  return cut(line, 160);
}

/** Stream names in state pending/consumed whose board stage is queued. */
function queuedStreamTickets() {
  const ids = [];
  for (const s of listStreams()) {
    if (s.state !== "pending" && s.state !== "consumed") continue;
    const ticket = s.ticket || s.name;
    let stage = s.stage;
    if (stage === undefined && s.repo) {
      try {
        const b = JSON.parse(fs.readFileSync(path.join(s.repo, ".opencode", "board", "tickets", `${ticket}.json`), "utf8"));
        stage = b && typeof b === "object" ? b.stage : undefined;
      } catch { /* board unreadable: not queued */ }
    }
    if (stage === "queued") ids.push(ticket);
  }
  return ids;
}

async function buildingLines() {
  const lines = [];
  if (!ROOT) return lines;
  const { statusData } = await import("./dispatch.mjs");
  const data = statusData(ROOT, { now: Date.now() });
  for (const t of data.tickets) {
    let line = `${t.id} ${t.stage}`;
    if (t.session) line += ` session ${t.session}`;
    if (t.run) line += ` run ${t.run.agent ?? "-"} ${durMs((t.run.elapsed_s ?? 0) * 1000)}`;
    lines.push(line);
  }
  return lines;
}

function streamsLines() {
  const lines = [];
  const json = [];
  const streams = listStreams()
    .filter((s) => s.state !== "done" && s.state !== "parked" && s.state !== "corrupt")
    .sort((a, b) => {
      const aw = Date.parse(a.written_at), bw = Date.parse(b.written_at);
      return (Number.isFinite(aw) && Number.isFinite(bw)) ? bw - aw : 0;
    });
  for (const s of streams.slice(0, STREAM_SECTION_MAX)) {
    const next = cut(s.next ?? "", 100);
    lines.push(`${s.name} ${s.state} ${next}`);
    json.push({ name: s.name, state: s.state, next });
  }
  return { lines, json };
}

function mergedLines() {
  const lines = [];
  const json = [];
  if (!ROOT) throw new Error("git unavailable");
  const gitOut = execFileSync("git", ["-C", ROOT, "log", "--oneline", "--merges", "-5", "origin/main"], {
    encoding: "utf8", timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
  });
  // execFileSync with encoding returns the stdout string itself (unlike spawnSync).
  for (const l of String(gitOut || "").split(/\r?\n/).filter(Boolean)) {
    const sub = l.slice(Math.max(l.indexOf(" "), 0) + 1);
    lines.push(cut(sub, 100));
    json.push(cut(sub, 100));
  }
  return { lines, json };
}

async function claudeSection() {
  const now = Date.now();
  let rec;
  try { const { readLatest } = await import("./cc-usage.mjs"); rec = readLatest(); } catch (e) { throw new Error(String(e.message ?? e).slice(0, 60)); }
  if (!rec) return { lines: ["claude: no snapshot"], json: null, single: true };
  const resetsIn = rec.weekly && rec.weekly.resets_at ? durMs(Date.parse(rec.weekly.resets_at) - now) : "n/a";
  const age = rec.at ? durMs(now - Date.parse(rec.at)) : "n/a";
  const line = `5h ${pctOrNa(rec.five_hour && rec.five_hour.pct)} weekly ${pctOrNa(rec.weekly && rec.weekly.pct)} (resets-in ${resetsIn}) age ${age}`;
  const json = {
    at: rec.at, source: rec.source,
    five_hour: rec.five_hour, weekly: rec.weekly,
    resets_in: resetsIn,
    age_s: rec.at ? Math.max(0, Math.floor((now - Date.parse(rec.at)) / 1000)) : null,
  };
  return { lines: [line], json };
}

async function goSection() {
  const { readGoPace } = await import("./pace-read.mjs");
  const pace = readGoPace();
  // One content line, no `go:` prefix: the header already names the section.
  const line = `${pace.state}${pace.reason ? ` — ${pace.reason}` : ""}`;
  return { lines: [line], json: { state: pace.state, reason: pace.reason || null } };
}

function heldLines(tickets) {
  const lines = [];
  let failures = 0;
  let lastMsg = "";
  for (const id of tickets) {
    try {
      lines.push(planLine(id, planFirstLine(id)));
    } catch (e) {
      failures++;
      lastMsg = String(e.message ?? e).slice(0, 60);
      if (!(e instanceof DispatchBinaryDown)) {
        // A ticket whose plan could not be built (e.g. a mistyped id, exit 2)
        // prints its own unavailable line instead of taking down the section.
        lines.push(`${id}: unavailable (${lastMsg})`);
      }
    }
  }
  // The section fails as a whole only when the dispatch binary itself cannot run
  // for every ticket (spawn failure on all of them). A single mistyped id does
  // not hide the other tickets' answers.
  if (failures === tickets.length && tickets.length > 0) throw new Error(lastMsg);
  return lines;
}

async function runSection(name, compute, failMsg) {
  try {
    return { name, ...await compute(), failed: false };
  } catch (e) {
    const msg = failMsg || `unavailable (${String(e.message ?? e).slice(0, 60)})`;
    return { name, text: [`${name}: ${msg}`], json: null, failed: true };
  }
}
// Render one section: failed → the single failure line; single → one full line (no header);
// otherwise header + up to 12 content lines.
function renderSection(s, out, json) {
  if (s.failed) { out.push(s.text[0]); json[s.name] = null; return; }
  if (s.single) { out.push(s.lines[0]); json[s.name] = s.json; return; }
  out.push(`${s.name}:`, ...s.lines.slice(0, STREAM_SECTION_MAX));
  json[s.name] = s.json;
}

function usage() {
  return `status.mjs [ticket…] [--json]\n  Read-only roll-up: building · held · streams · merged · claude · go.\n  Exit 0 on any read (a failing section prints <section>: <message>); exit 2 on bad usage.`;
}
function parse(argv) {
  const tickets = []; let json = false;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--json") json = true;
    else if (k === "--help" || k === "-h") return { help: true };
    else if (k.startsWith("--")) throw new Usage(`unknown flag ${k}`);
    else tickets.push(k);
  }
  return { tickets, json };
}
async function main(argv) {
  const o = parse(argv);
  if (o.help) { console.log(usage()); return 0; }
  const tickets = o.tickets.length ? o.tickets : queuedStreamTickets();
  const out = [];
  const json = {};
  const sections = [
    runSection("building", async () => { const l = await buildingLines(); return { lines: l, json: l }; }),
    runSection("held", () => { const l = heldLines(tickets); return { lines: l, json: l }; }),
    runSection("streams", () => streamsLines()),
    runSection("merged", () => mergedLines(), "(git unavailable)"),
    runSection("claude", async () => claudeSection()),
    runSection("go", async () => goSection()),
  ];
  const results = await Promise.all(sections);
  for (const s of results) renderSection(s, out, json);
  if (o.json) { console.log(JSON.stringify(json)); return 0; }
  console.log(out.join("\n"));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    console.error(`status: ${e instanceof Error ? e.message : e}`);
    process.exit(e instanceof Usage ? 2 : 0);
  });
}
