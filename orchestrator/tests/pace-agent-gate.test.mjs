import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, "..", "hooks", "pace-agent-gate.js");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  CLEAN.push(d);
  return d;
}

const SESSION = "ses_pacegate000000000000000001";
const OVER_LINE = "OVER wk 90%→95% @Thu08 rsv 13% 5h 36% fable 59%";

// A tiny fake cc-pace.mjs `status --json` that prints one fixed JSON line and exits 0.
function makeHome(withPace) {
  const home = tmpDir("pacegate-");
  fs.mkdirSync(path.join(home, ".config", "orchestrator"), { recursive: true });
  if (withPace !== false) {
    const fake = path.join(home, "fake-pace.mjs");
    fs.writeFileSync(
      fake,
      `console.log(${JSON.stringify({ state: "over", line: OVER_LINE, reason: "projected >= 95" })});\nprocess.exit(0);\n`,
    );
    return { home, pace: fake };
  }
  return { home, pace: null };
}

function runHook(home, pace, input, envOver = {}) {
  const env = { ...process.env, ORCH_HOME: home, OPENCODE_DB: path.join(home, "oc.db") };
  if (pace) env.ORCH_PACE_BIN = pace;
  if (envOver.timeoutMs) env.PACE_GATE_TIMEOUT_MS = String(envOver.timeoutMs);
  if (envOver.offSwitch) fs.writeFileSync(path.join(home, ".config", "orchestrator", "pace-gate.off"), "");
  const stdin = typeof input === "string" ? input : JSON.stringify(input);
  return spawnSync(process.execPath, [HOOK], { input: stdin, env, encoding: "utf8", timeout: 10000 });
}

function agentInput({ subagent_type, model, prompt, session_id = SESSION } = {}) {
  return { tool_name: "Agent", session_id, tool_input: { subagent_type, model, prompt } };
}

function assertAllow(r, msg) {
  assert.equal(r.status, 0, `${msg}: expected exit 0, got ${r.status} (${r.signal})`);
  assert.equal(r.stdout.trim(), "", `${msg}: expected empty stdout, got ${JSON.stringify(r.stdout)}`);
}

function assertDeny(r, msg, mustInclude) {
  console.error(`DEBUG ${msg}: status=${r.status} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)} error=${JSON.stringify(r.error)}`);
  assert.equal(r.status, 0, `${msg}: expected exit 0 (hook never throws), got ${r.status}`);
  let j;
  try { j = JSON.parse(r.stdout.trim()); } catch { assert.fail(`${msg}: deny output not JSON: ${JSON.stringify(r.stdout)}`); }
  assert.equal(j.hookSpecificOutput.permissionDecision, "deny", `${msg}: not a deny: ${JSON.stringify(r.stdout)}`);
  const reason = j.hookSpecificOutput.permissionDecisionReason || "";
  assert.ok(reason, `${msg}: deny reason is empty`);
  if (mustInclude) {
    for (const needle of mustInclude) {
      assert.ok(reason.includes(needle), `${msg}: reason missing ${JSON.stringify(needle)}: ${reason}`);
    }
  }
  return reason;
}

function logPath(home) { return path.join(home, ".config", "orchestrator", "pace-gate.log"); }
function logContains(home, ...needles) {
  const log = fs.existsSync(logPath(home)) ? fs.readFileSync(logPath(home), "utf8") : "";
  for (const n of needles) assert.ok(log.includes(n), `log missing ${JSON.stringify(n)}:\n${log}`);
  return log;
}

// ---------------------------------------------------------------- deny cases

test("over + worker -> deny naming --role worker", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "worker" }));
  const reason = assertDeny(r, "worker", ["--role worker", OVER_LINE, "oc-worker.mjs"]);
  assert.ok(reason.includes("PACE_GATE: guarded"), reason);
  logContains(home, `${SESSION} worker - deny`);
});

test("over + critic -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "critic" }));
  assertDeny(r, "critic", [OVER_LINE, "oc-worker.mjs", "--role critic"]);
  logContains(home, `${SESSION} critic - deny`);
});

test("over + senior -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "senior" }));
  assertDeny(r, "senior", [OVER_LINE, "--role senior"]);
  logContains(home, `${SESSION} senior - deny`);
});

test("over + worker-strong -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "worker-strong" }));
  assertDeny(r, "worker-strong", [OVER_LINE, "--role worker-strong"]);
  logContains(home, `${SESSION} worker-strong - deny`);
});

// ---------------------------------------------------------------- override cases

test("over + critic with PACE_GATE: guarded -> allow + override log line", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "critic", prompt: "PACE_GATE: guarded auth.py\nplease review" }));
  assertAllow(r, "critic override");
  logContains(home, `${SESSION} critic - override`);
});

test("over + senior with PACE_GATE: guarded -> allow + override log line", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "senior", prompt: "PACE_GATE: guarded dashboard auth change" }));
  assertAllow(r, "senior override");
  logContains(home, `${SESSION} senior - override`);
});

test("over + worker with PACE_GATE: guarded -> still deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "worker", prompt: "PACE_GATE: guarded anything" }));
  assertDeny(r, "worker override ignored", ["--role worker", OVER_LINE]);
  logContains(home, `${SESSION} worker - deny`);
});

test("over + worker-strong with PACE_GATE: guarded -> still deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "worker-strong", prompt: "PACE_GATE: guarded x" }));
  assertDeny(r, "worker-strong override ignored", ["--role worker-strong", OVER_LINE]);
});

// ---------------------------------------------------------------- built-in / unpinned cases

test("over + general-purpose no model -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "general-purpose" }));
  assertDeny(r, "general-purpose no model", [OVER_LINE, `pass model: "haiku", or use scout`]);
  logContains(home, `${SESSION} general-purpose - deny`);
});

test("over + absent subagent_type no model -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({}));
  assertDeny(r, "absent subagent_type no model", [OVER_LINE, `pass model: "haiku", or use scout`]);
});

test("over + Explore model opus -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "Explore", model: "opus" }));
  assertDeny(r, "Explore opus", [OVER_LINE]);
  logContains(home, `${SESSION} Explore - deny`);
});

test("over + Explore model haiku -> allow", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "Explore", model: "haiku" }));
  assertAllow(r, "Explore haiku");
});

test("over + Plan model sonnet -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "Plan", model: "sonnet" }));
  assertDeny(r, "Plan sonnet", [OVER_LINE]);
});

test("over + claude tool no model -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, { tool_name: "Task", session_id: SESSION, tool_input: { prompt: "x" } });
  assertDeny(r, "Task no model", [OVER_LINE, `pass model: "haiku", or use scout`]);
});

// ---------------------------------------------------------------- allowed roles / states

test("over + scout -> allow", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "scout" }));
  assertAllow(r, "scout");
});

test("over + haiku-pinned worker-like learn agent -> allow", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "learn-atlas-reviewer", model: "haiku" }));
  assertAllow(r, "learn haiku");
});

test("over + claude-code-guide -> allow", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "claude-code-guide" }));
  assertAllow(r, "claude-code-guide");
});

test("on + worker -> allow", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `console.log(${JSON.stringify({ state: "on", line: "ON wk 10%→12%" })});\nprocess.exit(0);\n`);
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "worker" }));
  assertAllow(r, "on worker");
});

test("under + worker -> allow", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `console.log(${JSON.stringify({ state: "under", line: "UNDER ..." })});\nprocess.exit(0);\n`);
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "worker" }));
  assertAllow(r, "under worker");
});

test("unknown + worker -> allow", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `console.log(${JSON.stringify({ state: "unknown", reason: "no snapshots" })});\nprocess.exit(0);\n`);
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "worker" }));
  assertAllow(r, "unknown worker");
});

// ---------------------------------------------------------------- fails open

test("fake exits 1 -> allow", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `process.exit(1);\n`);
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "critic" }));
  assertAllow(r, "exit 1");
});

test("fake prints garbage -> allow", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `console.log("not json at all");\nprocess.exit(0);\n`);
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "critic" }));
  assertAllow(r, "garbage");
});

test("fake sleeps past the (overridden 1 s) timeout -> allow", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(
    path.join(home, "fake-pace.mjs"),
    `setTimeout(() => { console.log(${JSON.stringify({ state: "over", line: OVER_LINE })}); process.exit(0); }, 5000);\n`,
  );
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "critic" }), { timeoutMs: 1000 });
  assertAllow(r, "slow fake");
});

test("missing cc-pace (no ORCH_PACE_BIN) -> allow", () => {
  const { home } = makeHome(false);
  // no pace binary at all; hook must not crash
  const r = runHook(home, null, agentInput({ subagent_type: "worker" }));
  assertAllow(r, "missing pace");
});

// ---------------------------------------------------------------- off switch / non-agent / empty

test("pace-gate.off present -> allow everything", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "worker" }), { offSwitch: true });
  assertAllow(r, "off switch");
  assert.equal(fs.existsSync(logPath(home)), false, "off switch must not log");
});

test("non-Agent tool -> allow", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, { tool_name: "Bash", tool_input: { command: "echo hi" } });
  assertAllow(r, "non-agent tool");
});

test("empty stdin -> allow", () => {
  const { home, pace } = makeHome();
  const r = spawnSync(process.execPath, [HOOK], { input: "", env: { ...process.env, ORCH_HOME: home, ORCH_PACE_BIN: pace }, encoding: "utf8", timeout: 10000 });
  assertAllow(r, "empty stdin");
});

test("deny and override are logged, plain allows are not", () => {
  const { home, pace } = makeHome();
  runHook(home, pace, agentInput({ subagent_type: "scout" })); // plain allow, must not log
  runHook(home, pace, agentInput({ subagent_type: "critic" })); // deny, must log
  const log = fs.readFileSync(logPath(home), "utf8");
  const lines = log.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1, `expected exactly 1 log line, got ${lines.length}`);
  assert.ok(lines[0].includes(`${SESSION} critic - deny`), lines[0]);
  // iso time prefix
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /, lines[0]);
});
