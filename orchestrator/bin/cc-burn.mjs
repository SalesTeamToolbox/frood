#!/usr/bin/env node
// Claude Code burn meter (orch-token-diet-d1). Reads Claude Code transcripts under
// <ORCH_HOME or ~>/.claude/projects/**/*.jsonl and reports weighted token burn per
// session and model over a time window. Counts only: never prints message content
// beyond a 60-char label, never prints prompts or tool output.
//
//   node cc-burn.mjs [--window <min>] [--json | --line]
//   --window <min>  window in minutes (default 60); ORCH_NOW_MS replaces the clock
//   --json          print the full report as JSON
//   --line          print one short burn line (top 3, <= 200 chars)
// Exit 0 for any read (unreadable tree -> empty report + stderr line), 2 on bad usage.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export const WINDOW_DEFAULT_MIN = 60;
export const MAX_CTX_WAIT = 150000;   // max-context threshold (tokens) for woken-to-wait
export const AUTO_SHARE_WAIT = 0.5;   // automatic share strictly greater than 50% of user turns
export const TOP_N = 10;              // text-table rows
export const LINE_TOP = 3;            // --line top sessions
export const LINE_MAX = 200;          // --line max chars

// One place for the weight function and its constants.
// weighted = input_tokens + cache_creation_input_tokens + 5*output_tokens + 0.1*cache_read_input_tokens
export const WEIGHTS = Object.freeze({ input: 1, cache_creation: 1, output: 5, cache_read: 0.1 });
// Automatic-turn markers: a user turn whose string content starts with or contains any of these.
export const AUTO_MARKERS = Object.freeze([
  "<side-sessions-event>",
  "<task-notification>",
  "peer-mail",
  "<ci-monitor-event>",
  "ScheduleWakeup",
]);

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** Weighted tokens of one usage record. */
export function weightedTokens(u) {
  const usage = u ?? {};
  return WEIGHTS.input * num(usage.input_tokens)
    + WEIGHTS.cache_creation * num(usage.cache_creation_input_tokens)
    + WEIGHTS.output * num(usage.output_tokens)
    + WEIGHTS.cache_read * num(usage.cache_read_input_tokens);
}

/** Transcript root: $ORCH_HOME/.claude/projects or ~/.claude/projects. */
export function projectsDir(env = process.env) {
  return path.join(env.ORCH_HOME || os.homedir(), ".claude", "projects");
}

/** Lowercased model -> first of fable/opus/sonnet/haiku it contains, else "other". */
export function modelFamily(model) {
  const m = String(model ?? "").toLowerCase();
  return ["fable", "opus", "sonnet", "haiku"].find((f) => m.includes(f)) ?? "other";
}

/** True when user-string content is an automatic turn. */
export function isAutomatic(content) {
  const s = String(content ?? "");
  return AUTO_MARKERS.some((m) => s.startsWith(m) || s.includes(m));
}

/** Fresh session accumulator. */
function newSession(session, project) {
  return {
    session, project, calls: 0, weighted: 0, byModel: {}, byModelCalls: {},
    subagentWeighted: 0, maxCtx: 0, userTurns: 0, autoTurns: 0,
    label: null, aiTitle: null, firstUserString: null, files: [],
  };
}

/** Weighted tokens of one call, split per model family for `byModel`. */
function addCall(sess, usage, model, isSubagent) {
  sess.calls++;
  sess.byModelCalls[modelFamily(model)] = (sess.byModelCalls[modelFamily(model)] ?? 0) + 1;
  const w = weightedTokens(usage);
  sess.weighted += w;
  const fam = modelFamily(model);
  sess.byModel[fam] = (sess.byModel[fam] ?? 0) + w;
  if (isSubagent) sess.subagentWeighted += w;
  const ctx = num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens);
  if (ctx > sess.maxCtx) sess.maxCtx = ctx;
}

/** Extract the user-visible string content, or null when there is none
 *  (e.g. an array of tool_result blocks is not a user turn). */
function userStringContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === "text" && typeof block.text === "string") return block.text;
    }
  }
  return null;
}

function addUserTurn(sess, content) {
  const s = userStringContent(content);
  if (s == null) return;        // tool-result array: not a user turn
  sess.userTurns++;
  if (sess.firstUserString == null) sess.firstUserString = s;
  if (isAutomatic(s)) sess.autoTurns++;
}

/** Collect per-session burn over [windowStartMs, nowMs] from *.jsonl under dir.
 *  Only files with mtime inside the window are opened; lines are streamed with
 *  readline (never readFileSync of a tree); unparsable lines are skipped.
 *  Subagent files (<session>/subagents/*.jsonl) attribute to their parent session.
 */
export async function collectSessions(dir, windowStartMs, nowMs) {
  const sessions = new Map();
  let files = 0, lines = 0, skipped = 0, errors = 0;
  // A missing or unreadable root propagates so main() prints the stderr line;
  // per-file errors inside the tree are swallowed below.
  try { fs.statSync(dir); } catch (e) { throw e; }
  const walk = async (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { await walk(p); continue; }
      if (!e.name.endsWith(".jsonl")) continue;
      files++;
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      // mtime filter: only files touched inside the window.
      if (st.mtimeMs < windowStartMs || st.mtimeMs > nowMs) continue;
      const rel = path.relative(dir, p);
      const parts = rel.split(path.sep);
      const subIdx = parts.indexOf("subagents");
      const session = subIdx >= 0 ? parts[subIdx - 1] : parts[parts.length - 1].replace(/\.jsonl$/, "");
      const project = parts.length > 1 ? parts[0] : "";
      const isSubagent = subIdx >= 0;
      let sess = sessions.get(session);
      if (!sess) { sess = newSession(session, project); sessions.set(session, sess); }
      if (!sess.files.includes(p)) sess.files.push(p);
      try {
        const rl = readline.createInterface({ input: fs.createReadStream(p), crlfDelay: Infinity });
        for await (const line of rl) {
          lines++;
          let j;
          try { j = JSON.parse(line); } catch { skipped++; continue; }
          const ts = j.timestamp == null ? null : Date.parse(String(j.timestamp));
          if (!Number.isFinite(ts) || ts < windowStartMs || ts > nowMs) continue;
          if (j.aiTitle != null && typeof j.aiTitle === "string") sess.aiTitle = j.aiTitle;
          if (j.type === "assistant") {
            const m = j.message;
            if (m && m.usage && typeof m.usage === "object" && !Array.isArray(m.usage)) {
              addCall(sess, m.usage, m.model, isSubagent);
            }
          } else if (j.type === "user") {
            const m = j.message;
            const content = m && m.content != null ? m.content : j.content;
            if (content != null) addUserTurn(sess, content);
          }
        }
      } catch { errors++; }
    }
  };
  await walk(dir);
  return { sessions, files, lines, skipped, errors };
}

/** Finish a session: derived fields + label. */
function finish(sess) {
  const userTurns = sess.userTurns || 0;
  const autoShare = userTurns > 0 ? sess.autoTurns / userTurns : 0;
  const wokenToWait = autoShare > AUTO_SHARE_WAIT && sess.maxCtx > MAX_CTX_WAIT;
  const label = sess.aiTitle != null
    ? sess.aiTitle
    : (sess.firstUserString != null ? sess.firstUserString.slice(0, 60) : "");
  return {
    session: sess.session, project: sess.project, calls: sess.calls,
    weighted: sess.weighted, byModel: { ...sess.byModel },
    byModelCalls: { ...sess.byModelCalls },
    subagentWeighted: sess.subagentWeighted,
    subagentShare: sess.weighted > 0 ? sess.subagentWeighted / sess.weighted : 0,
    maxCtx: sess.maxCtx, userTurns, autoTurns: sess.autoTurns, wokenToWait,
    label: String(label).replace(/\s+/g, " ").trim().slice(0, 60),
    files: [...sess.files],
  };
}

export const mNum = (n) => (n / 1e6).toFixed(1);

/** Build the full report object. */
export function buildReport({ sessions, files, lines, skipped, errors }, windowMin, nowMs) {
  const windowStartMs = nowMs - windowMin * 60 * 1000;
  const list = Array.from(sessions.values()).map(finish);
  list.sort((a, b) => b.weighted - a.weighted || b.calls - a.calls);
  const byModel = {};
  let totalWeighted = 0, totalCalls = 0, waitCount = 0;
  for (const s of list) {
    totalWeighted += s.weighted;
    totalCalls += s.calls;
    if (s.wokenToWait) waitCount++;
    for (const [fam, w] of Object.entries(s.byModel)) {
      const cell = byModel[fam] ?? { weighted: 0, calls: 0 };
      cell.weighted += w;
      cell.calls += s.byModelCalls[fam] ?? 0;
      byModel[fam] = cell;
    }
  }
  const opus = Number(byModel.opus?.weighted ?? 0);
  const opusPct = totalWeighted > 0 ? Math.round((opus / totalWeighted) * 100) : 0;
  return {
    windowMin, nowMs, windowStartMs,
    totalWeighted, totalCalls, opusPct, waitCount,
    files, lines, skipped, errors,
    byModel,
    sessions: list,
  };
}

/** One short burn line: `burn 60m: <total>M (opus <p>%) top: <label> <w>M <calls>c <ctx>k …` */
export function lineText(report, windowMin = report.windowMin) {
  const head = `burn ${windowMin}m: ${mNum(report.totalWeighted)}M (opus ${report.opusPct}%) top:`;
  let line = head;
  for (const s of report.sessions.slice(0, LINE_TOP)) {
    const entry = ` ${s.label} ${mNum(s.weighted)}M ${s.calls}c ${Math.round(s.maxCtx / 1000)}k`;
    if (line.length + entry.length > LINE_MAX) break;
    line += entry;
  }
  if (report.waitCount > 0) {
    const wait = ` wait:${report.waitCount}`;
    if (line.length + wait.length <= LINE_MAX) line += wait;
  }
  return line.slice(0, LINE_MAX);
}

const fCtx = (n) => `${Math.round(n / 1000)}k`;
const fAuto = (s) => `${s.autoTurns}/${s.userTurns}`;

/** Human-readable text table. */
export function textTable(report) {
  const out = [];
  out.push(`cc-burn ${report.windowMin}m: total ${mNum(report.totalWeighted)}M weighted, ${report.totalCalls} calls`);
  out.push(`by model:`);
  const models = Object.entries(report.byModel).sort((a, b) => b[1].weighted - a[1].weighted);
  for (const [fam, c] of models) out.push(`  ${fam.padEnd(8)} ${mNum(c.weighted)}M  ${c.calls} calls`);
  out.push(`top sessions:`);
  out.push(`  weighted     calls  maxCtx  auto/user  label`);
  for (const s of report.sessions.slice(0, TOP_N)) {
    const mark = s.wokenToWait ? "WAIT  " : "      ";
    out.push(`  ${mark}${mNum(s.weighted).padStart(8)} ${String(s.calls).padStart(5)} ${fCtx(s.maxCtx).padStart(6)} ${fAuto(s).padStart(9)} ${s.label}`);
  }
  if (report.sessions.length === 0) out.push(`  (none)`);
  if (report.errors || report.skipped) out.push(`  ${report.errors} errors, ${report.skipped} skipped lines`);
  return out.join("\n");
}

const USAGE = "usage: cc-burn.mjs [--window <min>] [--json | --line]";

export async function main(argv) {
  const fail = (m) => { console.error(`cc-burn: ${m}\n${USAGE}`); return 2; };
  let windowMin = WINDOW_DEFAULT_MIN;
  let json = false, line = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--line") line = true;
    else if (a === "--window") {
      const v = argv[++i];
      const n = Number(v);
      if (v == null || v === "" || !Number.isFinite(n) || n <= 0) return fail("--window needs a positive number");
      windowMin = n;
    } else return fail(`unknown flag: ${a}`);
  }
  const nowMs = process.env.ORCH_NOW_MS == null ? Date.now() : Number(process.env.ORCH_NOW_MS);
  if (!Number.isFinite(nowMs)) return fail("ORCH_NOW_MS is not a number");
  const dir = projectsDir();
  let collected;
  try {
    collected = await collectSessions(dir, nowMs - windowMin * 60 * 1000, nowMs);
  } catch (e) {
    // unreadable tree -> empty report, stderr line, exit 0
    console.error(`cc-burn: cannot read ${dir}: ${String(e).slice(0, 200)}`);
    collected = { sessions: new Map(), files: 0, lines: 0, skipped: 0, errors: 1 };
  }
  const report = buildReport(collected, windowMin, nowMs);
  if (line) {
    console.log(lineText(report, windowMin));
    return 0;
  }
  if (json) {
    console.log(JSON.stringify(report));
    return 0;
  }
  console.log(textTable(report));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    console.error(`cc-burn: ${e}`);
    process.exit(2);
  });
}
