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
      `console.log(JSON.stringify(${JSON.stringify({ state: "over", line: OVER_LINE, reason: "projected >= 95" })}));\nprocess.exit(0);\n`,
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

test("over + general-purpose model full claude-opus id with PACE_GATE: guarded -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "general-purpose", model: "claude-opus-4-6-20260514", prompt: "PACE_GATE: guarded review this file" }));
  assertDeny(r, "general-purpose full id override", ["Only senior"]);
  logContains(home, `${SESSION} general-purpose claude-opus-4-6-20260514 deny`);
});

// ---------------------------------------------------------------- built-in / unpinned cases

test("over + general-purpose no model -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "general-purpose" }));
  assertDeny(r, "general-purpose no model", ["Only senior", `pass model: "haiku", or use scout`]);
  logContains(home, `${SESSION} general-purpose - deny`);
});

test("over + absent subagent_type no model -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({}));
  assertDeny(r, "absent subagent_type no model", ["Only senior", `pass model: "haiku", or use scout`]);
});

test("over + Explore model opus -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "Explore", model: "opus" }));
  assertDeny(r, "Explore opus", ["Only senior"]);
  logContains(home, `${SESSION} Explore opus deny`);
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
  assertDeny(r, "Task no model", ["Only senior", `pass model: "haiku", or use scout`]);
});

test("over + Explore unset model -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "Explore" }));
  assertDeny(r, "Explore unset model", ["Only senior", `pass model: "haiku", or use scout`]);
  logContains(home, `${SESSION} Explore - deny`);
});

test("over + general-purpose model inherit -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "general-purpose", model: "inherit" }));
  assertDeny(r, "general-purpose inherit", ["Only senior", `pass model: "haiku", or use scout`]);
  logContains(home, `${SESSION} general-purpose inherit deny`);
});

test("over + Explore model full claude-opus id -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "Explore", model: "claude-opus-4-6-20260514" }));
  assertDeny(r, "Explore full model id", ["Only senior"]);
  logContains(home, `${SESSION} Explore claude-opus-4-6-20260514 deny`);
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
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `console.log(JSON.stringify(${JSON.stringify({ state: "on", line: "ON wk 10%→12%" })}));\nprocess.exit(0);\n`);
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "worker" }));
  assertAllow(r, "on worker");
});

test("under + worker -> allow", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `console.log(JSON.stringify(${JSON.stringify({ state: "under", line: "UNDER ..." })}));\nprocess.exit(0);\n`);
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "worker" }));
  assertAllow(r, "under worker");
});

test("unknown + worker -> allow", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `console.log(JSON.stringify(${JSON.stringify({ state: "unknown", reason: "no snapshots" })}));\nprocess.exit(0);\n`);
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "worker" }));
  assertAllow(r, "unknown worker");
});

// ---------------------------------------------------------------- pool_profile respect

// Write a stream pointer whose held_session is SESSION with the given pool_profile.
function streamHome(home, poolProfile, heldBy = "oc") {
  const dir = path.join(home, ".config", "orchestrator", "streams");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s-pool.json"), JSON.stringify({
    name: "s-pool", status: "active", next: "", done: "", waiting: "",
    written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null,
    held_by: heldBy, held_session: SESSION, held_at: new Date().toISOString(), pool_profile: poolProfile,
  }) + "\n");
  return home;
}

test("over + opencode stream + worker -> deny pointing at oc-worker", () => {
  const { home, pace } = makeHome();
  streamHome(home, "opencode");
  const r = runHook(home, pace, agentInput({ subagent_type: "worker" }));
  const reason = assertDeny(r, "opencode stream worker", ["oc-worker.mjs", "--role worker"]);
  assert.ok(reason.includes("pool_profile opencode") || reason.includes("pinned to the opencode pool"), reason);
  logContains(home, `${SESSION} worker - deny`);
});

test("over + opencode stream + critic -> deny pointing at oc-worker", () => {
  const { home, pace } = makeHome();
  streamHome(home, "opencode");
  const r = runHook(home, pace, agentInput({ subagent_type: "critic" }));
  assertDeny(r, "opencode stream critic", ["oc-worker.mjs", "--role critic"]);
});

test("over + opencode stream + scout -> allow (scout is not a deny role)", () => {
  const { home, pace } = makeHome();
  streamHome(home, "opencode");
  const r = runHook(home, pace, agentInput({ subagent_type: "scout" }));
  assertAllow(r, "opencode stream scout");
});

test("over + claude stream + worker -> deny (OVER still denies on a claude stream)", () => {
  const { home, pace } = makeHome();
  streamHome(home, "claude");
  const r = runHook(home, pace, agentInput({ subagent_type: "worker" }));
  assertDeny(r, "claude stream worker OVER", ["--role worker", OVER_LINE]);
});

test("under + claude stream + critic -> allow (claude stream may spawn cc agents)", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `console.log(JSON.stringify(${JSON.stringify({ state: "under", line: "UNDER ..." })}));\nprocess.exit(0);\n`);
  streamHome(home, "claude");
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "critic" }));
  assertAllow(r, "claude stream critic under");
});

test("under + opencode stream + worker -> deny without reading pace (slow pace binary)", () => {
  const { home } = makeHome(false);
  // pace binary that would never respond; opencode short-circuits before readPace, so no hang
  const slow = path.join(home, "slow-pace.mjs");
  fs.writeFileSync(slow, `setTimeout(() => {}, 60000);\n`);
  streamHome(home, "opencode");
  const r = runHook(home, slow, agentInput({ subagent_type: "worker" }), { timeoutMs: 1000 });
  const reason = assertDeny(r, "opencode stream worker under (no pace read)", ["oc-worker.mjs", "--role worker"]);
  assert.ok(reason.includes("pool_profile opencode") || reason.includes("pinned to the opencode pool"), reason);
});

test("unknown + opencode stream + critic -> deny without reading pace (slow pace binary)", () => {
  const { home } = makeHome(false);
  const slow = path.join(home, "slow-pace.mjs");
  fs.writeFileSync(slow, `setTimeout(() => {}, 60000);\n`);
  streamHome(home, "opencode");
  const r = runHook(home, slow, agentInput({ subagent_type: "critic" }), { timeoutMs: 1000 });
  assertDeny(r, "opencode stream critic unknown (no pace read)", ["oc-worker.mjs", "--role critic"]);
});

test("missing stream file + over + deny role -> normal pace logic (deny), no crash", () => {
  const { home, pace } = makeHome();
  // no stream files at all: held is null, falls through to pace gate; over + worker => deny
  const r = runHook(home, pace, agentInput({ subagent_type: "worker" }));
  assertDeny(r, "no claim stream, normal pace deny", ["--role worker", OVER_LINE]);
});

test("corrupt stream file + over + deny role -> normal pace logic (deny), no crash", () => {
  const { home, pace } = makeHome();
  const dir = path.join(home, ".config", "orchestrator", "streams");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s-corrupt.json"), "{ not valid json");
  streamHome(home, "opencode"); // valid stream with held_session=SESSION, but pool is opencode → short-circuits before pace
  // Use a stream that does NOT match our session so held is null → falls through to pace gate
  const r = runHook(home, pace, agentInput({ subagent_type: "worker", session_id: "other-session" }));
  assertDeny(r, "corrupt stream file, normal pace deny", ["--role worker", OVER_LINE]);
});

test("no-claim stream (exists but held_session differs) + over + deny role -> normal pace logic (deny)", () => {
  const { home, pace } = makeHome();
  // stream exists but held_session is a different session → held is null for our session
  const dir = path.join(home, ".config", "orchestrator", "streams");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s-other.json"), JSON.stringify({
    name: "s-other", status: "active", next: "", done: "", waiting: "",
    written_at: new Date().toISOString(), written_by: "", consumed_at: null, done_at: null,
    held_by: "oc", held_session: "other-session", held_at: new Date().toISOString(), pool_profile: "opencode",
  }) + "\n");
  const r = runHook(home, pace, agentInput({ subagent_type: "worker" }));
  assertDeny(r, "no claim for our session, normal pace deny", ["--role worker", OVER_LINE]);
});

test("opencode stream + over + general-purpose opus -> deny (falls through to pace gate)", () => {
  const { home, pace } = makeHome();
  streamHome(home, "opencode");
  const r = runHook(home, pace, agentInput({ subagent_type: "general-purpose", model: "opus" }));
  assertDeny(r, "opencode built-in opus over", ["Only senior", `pass model: "haiku", or use scout`]);
});

test("opencode stream + over + general-purpose haiku -> allow (falls through to pace gate)", () => {
  const { home, pace } = makeHome();
  streamHome(home, "opencode");
  const r = runHook(home, pace, agentInput({ subagent_type: "general-purpose", model: "haiku" }));
  assertAllow(r, "opencode built-in haiku over");
});

test("opencode stream + over + critic (deny role) still denies without reading pace", () => {
  const { home } = makeHome(false);
  // pace binary that would never respond; opencode deny-role short-circuits before readPace
  const slow = path.join(home, "slow-pace.mjs");
  fs.writeFileSync(slow, `setTimeout(() => {}, 60000);\n`);
  streamHome(home, "opencode");
  const r = runHook(home, slow, agentInput({ subagent_type: "critic" }), { timeoutMs: 1000 });
  assertDeny(r, "opencode stream critic deny (no pace read)", ["oc-worker.mjs", "--role critic"]);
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

test("missing cc-pace (ORCH_PACE_BIN points nowhere) -> allow", () => {
  const { home } = makeHome(false);
  // a pace binary that does not exist; hook must fail open, not crash
  const r = runHook(home, path.join(home, "no-such-pace.mjs"), agentInput({ subagent_type: "worker" }));
  assertAllow(r, "missing pace");
});

// ---------------------------------------------------------------- log cap

test("log rotates at the 1 MiB cap: pre-seeded MiB -> .1, new decision -> fresh log with one line", () => {
  const home = tmpDir("pacegate-rotate-");
  fs.mkdirSync(path.join(home, ".config", "orchestrator"), { recursive: true });
  const fake = path.join(home, "fake-pace.mjs");
  fs.writeFileSync(
    fake,
    `console.log(JSON.stringify(${JSON.stringify({ state: "over", line: OVER_LINE, reason: "projected >= 95" })}));\nprocess.exit(0);\n`,
  );
  const log = logPath(home);
  fs.writeFileSync(log, "x".repeat(1024 * 1024)); // exactly 1 MiB -> already at the cap
  const r = runHook(home, fake, agentInput({ subagent_type: "critic" }));
  assertDeny(r, "rotate deny");
  const rotated = log + ".1";
  assert.ok(fs.existsSync(rotated), `rotated ${rotated} must exist`);
  assert.equal(
    fs.readFileSync(rotated, "utf8").length,
    1024 * 1024,
    "rotated file must hold the pre-seeded MiB",
  );
  const lines = fs.readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1, `new log must have exactly 1 line, got ${lines.length}`);
  assert.ok(lines[0].includes(`${SESSION} critic - deny`), lines[0]);
});

test("read-only log dir: decision unchanged (fail open), no crash", () => {
  const home = tmpDir("pacegate-ro-");
  const configDir = path.join(home, ".config", "orchestrator");
  fs.mkdirSync(configDir, { recursive: true });
  fs.chmodSync(configDir, 0o555);
  const fake = path.join(home, "fake-pace.mjs");
  fs.writeFileSync(
    fake,
    `console.log(JSON.stringify(${JSON.stringify({ state: "over", line: OVER_LINE, reason: "projected >= 95" })}));\nprocess.exit(0);\n`,
  );
  const r = runHook(home, fake, agentInput({ subagent_type: "critic" }));
  assertDeny(r, "read-only log dir: deny still applies");
  // restore permissions so the `after` hook can remove the temp dir
  fs.chmodSync(configDir, 0o755);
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

// ---------------------------------------------------------------- hard Fable policy

test("over + general-purpose model fable -> deny (Fable denied by default)", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "general-purpose", model: "fable" }));
  assertDeny(r, "general-purpose fable", ["Only senior"]);
  logContains(home, `${SESSION} general-purpose fable deny`);
});

test("over + senior model fable no marker -> deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "senior", model: "fable" }));
  assertDeny(r, "senior fable no marker", ["Fable is denied by default"]);
});

test("over + senior model fable + PACE_GATE: guarded -> allow + override log", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "senior", model: "fable", prompt: "PACE_GATE: guarded billing.py\nreview the diff" }));
  assertAllow(r, "senior fable guarded");
  logContains(home, `${SESSION} senior fable override`);
});

test("over + worker model fable + FABLE: user-requested -> deny for non-senior", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "worker", model: "fable", prompt: "FABLE: user-requested deep dive on billing.py" }));
  assertDeny(r, "worker fable user-requested", ["Only senior"]);
  logContains(home, `${SESSION} worker fable deny`);
});

test("over + critic model fable + FABLE: user-requested -> deny for non-senior", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "critic", model: "fable", prompt: "FABLE: user-requested review" }));
  assertDeny(r, "critic fable user-requested", ["Only senior"]);
});

test("over + senior model fable + PACE_GATE: guarded logs without the prompt", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "senior", model: "fable", prompt: "PACE_GATE: guarded secret\nmy secret prompt content" }));
  assertAllow(r, "senior fable guarded no prompt log");
  const log = fs.readFileSync(logPath(home), "utf8");
  assert.ok(!log.includes("secret"), "prompt must not be logged:\n" + log);
  assert.ok(log.includes(`${SESSION} senior fable override`), log);
});

test("pace-gate.off does not bypass Fable deny", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "senior", model: "fable" }), { offSwitch: true });
  assertDeny(r, "off switch fable", ["Fable is denied by default"]);
  logContains(home, `${SESSION} senior fable deny`);
});

test("pace-gate.off + FABLE: user-requested -> deny for non-senior", () => {
  const { home, pace } = makeHome();
  const r = runHook(home, pace, agentInput({ subagent_type: "worker", model: "fable", prompt: "FABLE: user-requested explicit" }), { offSwitch: true });
  assertDeny(r, "off switch fable user-requested", ["Only senior"]);
});

test("unknown pace state + fable -> deny (Fable check precedes pace read)", () => {
  const { home } = makeHome(false);
  fs.writeFileSync(path.join(home, "fake-pace.mjs"), `console.log(JSON.stringify(${JSON.stringify({ state: "unknown", reason: "no snapshots" })}));\nprocess.exit(0);\n`);
  const r = runHook(home, path.join(home, "fake-pace.mjs"), agentInput({ subagent_type: "senior", model: "fable" }));
  assertDeny(r, "unknown pace fable", ["Fable is denied by default"]);
});

test("budget checks still apply with the pace gate off", () => {
  const { home, pace } = makeHome();
  for (const [subagent_type, model] of [["general-purpose", "opus"], ["Explore", undefined], ["egm:design_critic", "sonnet"]]) {
    assertDeny(runHook(home, pace, agentInput({ subagent_type, model }), { offSwitch: true }), subagent_type, ["haiku"]);
  }
  assertAllow(runHook(home, pace, agentInput({ subagent_type: "egm:design_critic", model: "haiku" }), { offSwitch: true }), "pinned EGM");
});
