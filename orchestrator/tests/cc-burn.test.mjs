// cc-burn (orch-token-diet-d1): burn meter over Claude Code transcripts.
// Fixture transcripts in a temp ORCH_HOME; hermetic via ORCH_HOME + ORCH_NOW_MS.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  collectSessions, buildReport, lineText, weightedTokens, modelFamily, isAutomatic,
  AUTO_MARKERS, WEIGHTS, WINDOW_DEFAULT_MIN, mNum,
} from "../bin/cc-burn.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "cc-burn.mjs");
const HOUR = 3600 * 1000;

// Fixed clock so the window filter is deterministic.
const NOW = 1700000000000;
const inWin = () => new Date(NOW).toISOString();
const outWin = () => new Date(NOW - 120 * HOUR).toISOString();

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccb-"));
  const projects = path.join(home, ".claude", "projects");
  fs.mkdirSync(projects, { recursive: true });
  const write = (rel, lines) => {
    const p = path.join(projects, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, lines.join(""));
    // Fixture mtimes must lie inside the fixed test window (utimes takes seconds).
    fs.utimesSync(p, NOW / 1000, NOW / 1000);
    return p;
  };
  const run = (args = [], envExtra = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      env: { ...process.env, ORCH_HOME: home, ORCH_NOW_MS: String(NOW), ...envExtra },
      encoding: "utf8", timeout: 60000,
    });
  return { home, projects, write, run };
}

const aLine = ({ id = "m", model = "claude-opus-5-5", at = inWin(), inp = 0, out = 0, cc = 0, cr = 0, sub = false } = {}) =>
  JSON.stringify({
    type: "assistant", timestamp: at,
    message: { id, model, role: "assistant", usage: { input_tokens: inp, output_tokens: out, cache_creation_input_tokens: cc, cache_read_input_tokens: cr } },
  }) + "\n";

const uLine = ({ id = "u", at = inWin(), content = "hello" } = {}) =>
  JSON.stringify({ type: "user", timestamp: at, message: { id, role: "user", content } }) + "\n";

// A user line whose content is an array of tool_result blocks: not a user turn.
const toolResultLine = ({ id = "u", at = inWin() } = {}) =>
  JSON.stringify({
    type: "user", timestamp: at,
    message: { id, role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }] },
  }) + "\n";

test("weightTokens + family + automatic markers are exported and correct", () => {
  const u = { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 500, cache_read_input_tokens: 1000 };
  assert.equal(weightedTokens(u), 1000 + 500 + 5 * 100 + 0.1 * 1000);
  assert.deepEqual(WEIGHTS, { input: 1, cache_creation: 1, output: 5, cache_read: 0.1 });
  assert.equal(modelFamily("claude-opus-5-5"), "opus");
  assert.equal(modelFamily("claude-sonnet-5-5"), "sonnet");
  assert.equal(modelFamily("weird-model"), "other");
  assert.ok(isAutomatic("<side-sessions-event> something"));
  assert.ok(isAutomatic("x peer-mail y"));
  assert.ok(isAutomatic("ScheduleWakeup: run now"));
  assert.equal(isAutomatic("<task-notifier>"), false); // not a marker
  assert.equal(isAutomatic("<task-notification> done"), true);
  assert.equal(isAutomatic("normal chat"), false);
  assert.equal(AUTO_MARKERS.length, 5);
  assert.equal(WINDOW_DEFAULT_MIN, 60);
});

test("two sessions, subagent attribution, out-of-window line, unparsable line", async () => {
  const s = sandbox();
  // Session A: two calls, one normal user turn.
  s.write("hash-a/sess-a.jsonl", [
    aLine({ model: "claude-opus-5-5", inp: 1000, out: 100 }),
    aLine({ model: "claude-sonnet-5-5", inp: 2000, out: 200, cc: 500, cr: 1000 }),
    aLine({ at: outWin(), inp: 999999 }), // outside window -> not counted
    "not json at all\n",                 // unparsable -> skipped
    uLine({ content: "normal question" }),
    toolResultLine(),                                              // tool results: not a user turn
  ]);
  // Session B: subagent file, wake-up user turns, 200k context -> woken-to-wait.
  s.write("hash-b/sess-b.jsonl", [
    aLine({ model: "claude-opus-5-5", inp: 200000, out: 100 }),      // ctx 200k
    aLine({ model: "claude-sonnet-5-5", inp: 50000, out: 200 }),
    uLine({ content: "<side-sessions-event> wake" }),
    uLine({ content: "peer-mail arrived" }),
    uLine({ content: "ScheduleWakeup: run" }),
    uLine({ content: "a real user question" }),
  ]);
  s.write("hash-b/sess-b/subagents/agent.jsonl", [
    aLine({ model: "claude-opus-5-5", inp: 30000, out: 50 }),        // attributed to sess-b
  ]);

  const collected = await collectSessions(s.projects, NOW - WINDOW_DEFAULT_MIN * HOUR, NOW);
  const report = buildReport(collected, WINDOW_DEFAULT_MIN, NOW);
  assert.equal(collected.skipped, 1, "one unparsable line");
  assert.equal(report.totalCalls, 5, "2 + 3 calls (subagent counted)");
  assert.equal(report.totalWeighted, 5100 + 281750);
  assert.equal(report.byModel.opus.weighted, 1500 + 200500 + 30250);
  assert.equal(report.byModel.sonnet.weighted, 3600 + 51000);

  const b = report.sessions.find((x) => x.session === "sess-b");
  const a = report.sessions.find((x) => x.session === "sess-a");
  assert.equal(b.calls, 3);
  assert.equal(b.maxCtx, 200000);
  assert.equal(b.userTurns, 4);
  assert.equal(b.autoTurns, 3);
  assert.equal(b.subagentWeighted, 30250);
  assert.ok(b.wokenToWait, "sess-b: auto share 75% > 50% and maxCtx 200k > 150k");
  assert.equal(a.calls, 2);
  assert.equal(a.maxCtx, 3500);
  assert.equal(a.autoTurns, 0);
  assert.equal(a.wokenToWait, false);
});

test("window filter via ORCH_NOW_MS excludes out-of-window lines", async () => {
  const s = sandbox();
  s.write("hash-a/sess-a.jsonl", [aLine({ inp: 1000 }), aLine({ at: outWin(), inp: 1000 })]);
  const collected = await collectSessions(s.projects, NOW - WINDOW_DEFAULT_MIN * HOUR, NOW);
  const report = buildReport(collected, WINDOW_DEFAULT_MIN, NOW);
  assert.equal(report.totalCalls, 1);
  assert.equal(report.totalWeighted, 1000 + 5 * 0); // in=1000,out=0
});

test("empty tree -> exit 0 and empty report (CLI)", () => {
  const s = sandbox();
  const r = s.run(["--json"]);
  assert.equal(r.status, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.totalWeighted, 0);
  assert.equal(rep.totalCalls, 0);
  assert.deepEqual(rep.sessions, []);
  const rt = s.run([]);
  assert.equal(rt.status, 0, rt.stderr);
});

test("unreadable tree -> exit 0, empty report, stderr line", () => {
  const missing = path.join(os.tmpdir(), "ccb-missing-" + Date.now());
  const r = spawnSync(process.execPath, [BIN, "--json"], {
    env: { ...process.env, ORCH_HOME: missing, ORCH_NOW_MS: String(NOW) },
    encoding: "utf8", timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.length > 0, `expected a stderr line, got: ${JSON.stringify(r.stderr)}`);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.totalWeighted, 0);
  assert.equal(rep.totalCalls, 0);
  assert.deepEqual(rep.sessions, []);
});

test("--json shape", () => {
  const s = sandbox();
  s.write("hash-a/sess-a.jsonl", [aLine({ model: "claude-opus-5-5", inp: 1000, out: 100 }), uLine({ content: "hi" })]);
  const r = s.run(["--json"]);
  assert.equal(r.status, 0);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.windowMin, 60);
  assert.equal(rep.nowMs, NOW);
  assert.ok(Number.isFinite(rep.totalWeighted));
  assert.equal(mNum(rep.totalWeighted), (rep.totalWeighted / 1e6).toFixed(1));
  assert.ok(typeof rep.opusPct === "number");
  assert.ok(Array.isArray(rep.sessions));
  const sess = rep.sessions[0];
  assert.ok(["session", "project", "calls", "weighted", "byModel", "byModelCalls", "subagentShare", "maxCtx", "userTurns", "autoTurns", "wokenToWait", "label", "files"].every((k) => k in sess));
});

test("--line text and <= 200 chars", () => {
  const s = sandbox();
  s.write("hash-a/sess-a.jsonl", [aLine({ model: "claude-opus-5-5", inp: 1000, out: 100 }), uLine({ content: "hi" })]);
  s.write("hash-b/sess-b.jsonl", [aLine({ model: "claude-sonnet-5-5", inp: 50000, out: 200 }), uLine({ content: "yo" })]);
  const r = s.run(["--line"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.startsWith("burn 60m:"), r.stdout);
  assert.ok(r.stdout.length <= 200, `line too long (${r.stdout.length}): ${r.stdout}`);
  // top entry is the highest-weighted session (sess-b, 51000 -> 0.1M), label is its first user string "yo"
  assert.ok(r.stdout.includes("0.1M") && r.stdout.includes("yo"), r.stdout);
});

test("--line appends wait:<n> for a woken-to-wait session", () => {
  const s = sandbox();
  s.write("hash-b/sess-b.jsonl", [
    aLine({ model: "claude-opus-5-5", inp: 200000, out: 100 }),
    uLine({ content: "<side-sessions-event> wake" }),
    uLine({ content: "peer-mail" }),
    uLine({ content: "ScheduleWakeup" }),
    uLine({ content: "real" }),
  ]);
  const r = s.run(["--line"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(" wait:1"), `expected wait:1 in ${r.stdout}`);
});

test("no message content beyond the label is printed", () => {
  const s = sandbox();
  const long = "label-start-" + "z".repeat(200); // label = first 60 chars; the rest must not print
  s.write("hash-a/sess-a.jsonl", [aLine({ inp: 100, out: 10 }), uLine({ content: long })]);
  const r = s.run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("label-start"), r.stdout);          // the 60-char label is printed
  assert.ok(!r.stdout.includes("z".repeat(100)), r.stdout);      // content beyond the label is not
});
