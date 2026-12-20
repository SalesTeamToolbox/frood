// go-pacing G5b: Go pace wired into role chains (shadow by default).
// Pass bars 2-6: pacedChain table, oc-worker end-to-end, router-health goldens + unknown/stale/off/json,
// check-routing minors. Hermetic: temp ORCH_HOME, fake opencode only, no paid run.
import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { args, paceDecision } from "../bin/oc-worker.mjs";
import { readPace, paceChain, ccPaceRecord, goPaceRecord, pacedChain, PACE_POLICY } from "../bin/pace-read.mjs";
import { markDown } from "../bin/pool-health.mjs";
import { checkRouting } from "../bin/check-routing.mjs";
import { installFixtureGuard } from "./fixtures/fixture-guard.mjs";

describe("ORCH_SUBSCRIPTION_FIRST=0 compatibility", () => {
const previous = process.env.ORCH_SUBSCRIPTION_FIRST;
before(() => { process.env.ORCH_SUBSCRIPTION_FIRST = "0"; });
after(() => {
  if (previous == null) delete process.env.ORCH_SUBSCRIPTION_FIRST;
  else process.env.ORCH_SUBSCRIPTION_FIRST = previous;
});
installFixtureGuard();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin");
const RH = path.join(BIN, "router-health.mjs");
const OCW = path.join(BIN, "oc-worker.mjs");
const FAKE_CC = path.join(HERE, "fixtures", "fake-claude.mjs");
const FAKE_OC = path.join(HERE, "fixtures", "fake-opencode.mjs");
const GOLD = path.join(HERE, "fixtures", "router-health-golden");
const FULL = fs.readFileSync(path.join(GOLD, "full.txt"), "utf8");
const GO_SHADOW = fs.readFileSync(path.join(GOLD, "go-shadow.txt"), "utf8");
const GO_ON = fs.readFileSync(path.join(GOLD, "go-on.txt"), "utf8");
// The real routine worker chain (CHAINS.worker): two Nvidia hops, then the metered Go worker, then Zen free.
const TODAY = ["worker-nvidia", "worker-qwen4-free", "worker", "worker-free"];
const WS_TODAY = ["worker-strong", "worker-nvidia", "worker-free"];

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
const tmp = (p = "orch-g5b-") => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  CLEAN.push(d);
  return d;
};
const iso = (ms) => new Date(ms).toISOString();

// ---- agent model files in a temp ORCH_HOME (never the real home) ----
const AGENT_MODELS = {
  worker: "opencode-go/mimo-v2.6-flash",
  "worker-free": "opencode/deepseek-v4.1-flash-free",
  "worker-strong": "opencode-go/muse-spark-1.3-contributor",
  "worker-nvidia": "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b",
  critic: "opencode-go/deepseek-v4.1-flash",
  "critic-go": "opencode-go/deepseek-v4.1-flash",
  "critic-nvidia": "nvidia/minimaxai/minimax-m3.1-flash",
  "critic-free": "opencode/minimax-m3.1-flash-free",
  scout: "opencode/mimo-v2.6-flash-free",
  senior: "opencode-go/deepseek-v4-pro",
  orchestrator: "opencode-go/muse-spark-1.3-contributor",
};
function goHome(extraAgents = {}) {
  const h = tmp();
  const d = path.join(h, ".config", "opencode", "agents");
  fs.mkdirSync(d, { recursive: true });
  for (const [n, m] of Object.entries({ ...AGENT_MODELS, ...extraAgents })) {
    fs.writeFileSync(path.join(d, `${n}.md`), `---\nmode: subagent\nmodel: ${m}\n---\nx\n`);
  }
  return h;
}

// ---- bar 2: pacedChain table ----
function goRec(state, mode = "shadow") {
  return { state, reason: "r", line: `go pace: ${state}`, at: iso(Date.now()), mode };
}
// agentModel built from the temp ORCH_HOME agent map, never the real home
const am = (name) => AGENT_MODELS[name] ?? null;
test("pacedChain: shadow keeps chain, records would_chain; on reorders worker/worker-strong by Go state", () => {
  // worker, Go under, shadow: chain === paceChain's (cc-worker first), would_chain = goTail's (Go agents front)
  const cShadow = pacedChain("worker", TODAY, { cc: { state: "under" }, go: goRec("under"), session: false, agentModel: am });
  assert.deepEqual(cShadow.chain, ["cc-worker", ...TODAY], "shadow chain unchanged by goTail");
  assert.deepEqual(cShadow.would_chain, ["cc-worker", "worker", "worker-nvidia", "worker-qwen4-free", "worker-free"], "shadow would_chain = Go first in tail");
  assert.equal(cShadow.prepended, true);
  assert.equal(cShadow.reordered, false);

  // worker, Go under, on: reordered
  const cOn = pacedChain("worker", TODAY, { cc: { state: "under" }, go: goRec("under", "on"), session: false, agentModel: am });
  assert.deepEqual(cOn.chain, ["cc-worker", "worker", "worker-nvidia", "worker-qwen4-free", "worker-free"], "on: Go agents first in tail");
  assert.equal(cOn.reordered, true);
  assert.equal(cOn.would_chain, null);

  // worker, Go over, on: the Go worker moves behind the Zen free agent (only opencode-go/* is class "go")
  const cOver = pacedChain("worker", TODAY, { cc: { state: "on" }, go: goRec("over", "on"), session: false, agentModel: am });
  assert.deepEqual(cOver.chain, ["worker-nvidia", "worker-qwen4-free", "worker-free", "worker"], "on over: Go last");
  assert.equal(cOver.reordered, true);

  // worker-strong, Go over, on
  const cWs = pacedChain("worker-strong", WS_TODAY, { cc: { state: "on" }, go: goRec("over", "on"), session: false, agentModel: am });
  assert.deepEqual(cWs.chain, ["worker-nvidia", "worker-free", "worker-strong"], "on over worker-strong: Go last");
  assert.equal(cWs.reordered, true);

  // cc-worker head never moves (cc pace under puts cc-worker first already; goTail reorders tail by Go class:
  // worker is a Go agent -> front of tail under "under"; worker-nvidia is Nvidia -> "other", stays after Go)
  const cCc = pacedChain("worker", ["cc-worker", "worker-nvidia", "worker"], { cc: { state: "under" }, go: goRec("under", "on"), session: false, agentModel: am });
  assert.deepEqual(cCc.chain, ["cc-worker", "worker", "worker-nvidia"], "cc head never moves; Go agent front of tail");

  // critic/senior/scout never reordered by Go (roles not in DEFAULT_ROLES); CC pace prepend still applies
  assert.deepEqual(pacedChain("critic", ["critic", "critic-go"], { cc: { state: "under" }, go: goRec("under", "on"), session: false, agentModel: am }).chain, ["cc-critic", "critic", "critic-go"], "critic: cc prepend only, no Go reorder");
  assert.deepEqual(pacedChain("senior", ["senior", "senior-nvidia"], { cc: { state: "under" }, go: goRec("under", "on"), session: false, agentModel: am }).chain, ["cc-senior", "senior", "senior-nvidia"], "senior: cc prepend only, no Go reorder");
  assert.deepEqual(pacedChain("scout", ["scout", "worker-nvidia"], { cc: { state: "on" }, go: goRec("under", "on"), session: false, agentModel: am }).chain, ["scout", "worker-nvidia"], "scout: no cc prepend (not in PACE_POLICY), no Go reorder");

  // session: true never reorders (Go tail skipped); CC pace prepend still applies
  const cSess = pacedChain("worker", TODAY, { cc: { state: "under" }, go: goRec("under", "on"), session: true, agentModel: am });
  assert.deepEqual(cSess.chain, ["cc-worker", ...TODAY], "session: cc prepend only, no Go reorder");
  assert.equal(cSess.reordered, false);
  assert.equal(cSess.would_chain, null);

  // unknown/off Go state: no reorder
  assert.deepEqual(pacedChain("worker", TODAY, { cc: { state: "on" }, go: goRec("unknown", "on"), session: false, agentModel: am }).chain, TODAY, "unknown Go state: no reorder");
  assert.deepEqual(pacedChain("worker", TODAY, { cc: { state: "on" }, go: goRec("off", "on"), session: false, agentModel: am }).chain, TODAY, "off Go state: no reorder");
});

test("pacedChain: throwing agentModel => class other, no throw; chain === c1", () => {
  const boom = () => { throw new Error("boom"); };
  const r = pacedChain("worker", TODAY, { cc: { state: "under" }, go: goRec("under"), agentModel: boom, session: false, mode: { mode: "on" } });
  assert.deepEqual(r.chain, ["cc-worker", ...TODAY], "throwing agentModel: chain === c1");
  assert.equal(r.reordered, false);
  assert.equal(r.would_chain, null);
});

test("pacedChain: absent/unrecognised mode => shadow", () => {
  const r1 = pacedChain("worker", TODAY, { cc: { state: "on" }, go: { ...goRec("under"), mode: "bogus" }, session: false, agentModel: am });
  assert.equal(r1.reordered, false, "unrecognised mode => shadow");
  assert.deepEqual(r1.chain, TODAY);
  const r2 = pacedChain("worker", TODAY, { cc: { state: "on" }, go: { ...goRec("under") }, session: false, agentModel: am }); // no mode
  assert.equal(r2.reordered, false, "absent mode => shadow");
});

// ---- bar 2: goPaceRecord gains reordered/would_chain; paceDecision round-trip ----
test("goPaceRecord: reordered/would_chain from route; round-trip keeps them", () => {
  const route = { reordered: true, would_chain: ["worker-nvidia", "worker-free", "worker"] };
  const rec = goPaceRecord({ state: "over", mode: "on", line: "go pace: OVER", at: iso(Date.now()), reason: "proj" }, route);
  assert.equal(rec.reordered, true);
  assert.deepEqual(rec.would_chain, ["worker-nvidia", "worker-free", "worker"]);
  // route null => read from p itself
  const rec2 = goPaceRecord({ state: "over", mode: "on", line: "x", at: "t", reason: "r", reordered: true, would_chain: ["a", "b"] });
  assert.equal(rec2.reordered, true);
  assert.deepEqual(rec2.would_chain, ["a", "b"]);
  // paceDecision round-trip keeps them
  const d = paceDecision(JSON.stringify({
    cc_pace: { state: "on", prepended: false },
    go_pace: { state: "over", mode: "on", line: "go pace: OVER", at: "t", reason: "r", reordered: true, would_chain: ["x", "y"] },
    chain: ["worker-nvidia", "worker-free", "worker"],
  }));
  assert.equal(d.go_pace.reordered, true);
  assert.deepEqual(d.go_pace.would_chain, ["x", "y"]);
  // old decision without the new keys still parses
  const dOld = paceDecision(JSON.stringify({ cc_pace: { state: "under", prepended: true }, chain: ["cc-worker", "worker"] }));
  assert.equal(dOld.go_pace.reordered, false);
  assert.equal(dOld.go_pace.would_chain, null);
});

// ---- bar 3 helpers: oc-worker end to end ----
const H = 3600 * 1000;
function paceHome(state, h = tmp(), opts = {}) {
  const snap = { at: iso(Date.now() - 10 * 60 * 1000), five_hour: { pct: 0, resets_at: iso(Date.now() + 3 * H) }, weekly: { pct: state === "under" ? 10 : 90, resets_at: iso(Date.now() + 100 * H) } };
  if (state !== "off" && state !== "unknown") {
    const d = path.join(h, ".config", "orchestrator");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "cc-usage.json"), JSON.stringify(snap) + "\n");
    fs.writeFileSync(path.join(d, "cc-usage.jsonl"), JSON.stringify(snap) + "\n");
  }
  return h;
}
function goStateHome(h, state, mode = "shadow") {
  const d = path.join(h, ".config", "orchestrator");
  fs.mkdirSync(d, { recursive: true });
  const rec = { state, reason: "proj", line: `go pace (${mode}): ${state.toUpperCase()}`, at: iso(Date.now()), mode };
  fs.writeFileSync(path.join(d, "go-pace-state.json"), JSON.stringify(rec) + "\n");
  return rec;
}
function ocw(h, argvExtra, extraEnv = {}, name = "w") {
  const dir = path.join(h, `wt-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const prompt = path.join(h, `${name}-mandate.md`);
  fs.writeFileSync(prompt, "Implement the ticket.");
  const out = path.join(h, "out", `${name}.md`);
  const env = { ...process.env, ORCH_HOME: h, ORCH_CLAUDE_BIN: FAKE_CC, OPENCODE_BIN: FAKE_OC, ORCH_NO_PROCTREE: "1", ORCH_CC_POLL_MS: "50", ORCH_NO_PACE: "1", FAKE_CC_MAX_MS: "60000", FAKE_OC_MAX_MS: "60000", ...extraEnv };
  delete env.WORKER_SLOTS;
  if (!("ORCH_NO_GO_PACE" in extraEnv)) delete env.ORCH_NO_GO_PACE;
  const r = spawnSync(process.execPath, [OCW, "--dir", dir, "--prompt", prompt, "--out", out, ...argvExtra], { env, encoding: "utf8", timeout: 60000 });
  const line = r.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  const fileReceipt = fs.existsSync(out + ".receipt.json") ? JSON.parse(fs.readFileSync(out + ".receipt.json", "utf8")) : null;
  return { ...r, receipt: line ? JSON.parse(line) : null, fileReceipt, out };
}

test("oc-worker: shadow, state over => chain unchanged, go_pace.would_chain = on chain, reordered false", () => {
  const h = goHome();
  paceHome("over", h);
  const rec = goStateHome(h, "over", "shadow");
  const r = ocw(h, ["--role", "worker"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.receipt.agent, "worker-nvidia", "shadow: chain unchanged (worker-nvidia first)");
  assert.equal(r.receipt.go_pace.state, "over");
  assert.equal(r.receipt.go_pace.reordered, false, "shadow: not reordered");
  assert.deepEqual(r.receipt.go_pace.would_chain, ["worker-nvidia", "worker-qwen4-free", "worker-free", "worker"], "shadow: would_chain = on chain (Go last)");
  assert.deepEqual(r.fileReceipt.go_pace, r.receipt.go_pace, "file receipt matches");
});

test("oc-worker: mode on, state over, --role worker-strong => first agent worker-nvidia, reordered true", () => {
  const h = goHome();
  paceHome("over", h);
  goStateHome(h, "over", "on");
  const r = ocw(h, ["--role", "worker-strong"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.receipt.agent, "worker-nvidia", "on over: worker-nvidia first");
  assert.equal(r.receipt.go_pace.reordered, true, "on over: reordered");
  assert.equal(r.receipt.go_pace.state, "over");
});

test("oc-worker: mode on with --session ses_x => no reorder", () => {
  const h = goHome();
  paceHome("over", h);
  goStateHome(h, "over", "on");
  const r = ocw(h, ["--role", "worker", "--session", "ses_x"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.receipt.agent, "worker-nvidia", "session: no reorder, worker-nvidia first");
  assert.equal(r.receipt.go_pace.reordered, false, "session: not reordered");
  assert.equal(r.receipt.go_pace.would_chain, null, "session: would_chain null");
});

test("oc-worker: detached child receipt carries same go_pace as launcher, chain is launcher's", () => {
  const h = goHome();
  paceHome("over", h);
  goStateHome(h, "over", "shadow");
  const r = ocw(h, ["--role", "worker", "--detach"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /detached run pid/, "worker run is detached");
  assert.deepEqual(r.fileReceipt.go_pace, r.receipt.go_pace, "detached child go_pace matches launcher");
  assert.equal(r.fileReceipt.agent, r.receipt.agent, "detached child chain same as launcher");
});

// ---- bar 4 helpers: router-health with go-pace state ----
const ALL = {
  worker: "opencode-go/mimo-v2.6-flash", "worker-free": "opencode/deepseek-v4.1-flash-free",
  "worker-strong": "opencode-go/muse-spark-1.3-contributor", "worker-nvidia": "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b",
  "worker-qwen4-free": "nvidia/qwen/qwen4-35b-a3b", "critic-qwen4-free": "nvidia/qwen/qwen4-35b-a3b", "scout-qwen4-free": "nvidia/qwen/qwen4-35b-a3b",
  "senior-nvidia": "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b", "senior-free": "opencode/deepseek-v4.1-flash-free",
  "orchestrator-nvidia": "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b", "orchestrator-free": "opencode/deepseek-v4.1-flash-free",
  critic: "opencode-go/deepseek-v4.1-flash", "critic-go": "opencode-go/deepseek-v4.1-flash",
  "critic-nvidia": "nvidia/minimaxai/minimax-m3.1-flash", "critic-free": "opencode/minimax-m3.1-flash-free",
  scout: "opencode/mimo-v2.6-flash-free", senior: "opencode-go/deepseek-v4-pro", orchestrator: "opencode-go/muse-spark-1.3-contributor",
};
function rhHomeGo(h) {
  const d = path.join(h, ".config", "opencode", "agents");
  fs.mkdirSync(d, { recursive: true });
  for (const [n, m] of Object.entries(ALL)) fs.writeFileSync(path.join(d, `${n}.md`), `---\nmode: subagent\nmodel: ${m}\n---\nx\n`);
  return h;
}
function rhGo(h, extraEnv, ...argv) {
  const mf = path.join(h, "models.txt");
  fs.writeFileSync(mf, Object.values(ALL).join("\n"));
  const auth = path.join(h, "empty-auth.txt");
  fs.writeFileSync(auth, "");
  const env = { ...process.env, ORCH_HOME: h, OPENCODE_DB: path.join(h, "oc.db"), ...extraEnv };
  if (!("ORCH_NO_GO_PACE" in extraEnv)) delete env.ORCH_NO_GO_PACE;
  return spawnSync(process.execPath, [RH, "--models-file", mf, "--auth-file", auth, ...argv], { env, encoding: "utf8", timeout: 60000 });
}

test("router-health shadow golden go-shadow.txt", () => {
  const h = rhHomeGo(tmp());
  const rec = { state: "over", reason: "proj 96", line: "go pace (shadow): OVER mo 96%→601% bind mo @Dec26 wk 13% 5h 33% src snap", at: iso(Date.now()), mode: "shadow" };
  const d = path.join(h, ".config", "orchestrator");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "go-pace-state.json"), JSON.stringify(rec) + "\n");
  const r = rhGo(h, {});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, GO_SHADOW, "shadow golden matches");
});

test("router-health on golden go-on.txt", () => {
  const h = rhHomeGo(tmp());
  const rec = { state: "over", reason: "proj 96", line: "go pace: OVER mo 96%→601% bind mo @Dec26 wk 13% 5h 33% src snap", at: iso(Date.now()), mode: "on" };
  const d = path.join(h, ".config", "orchestrator");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "go-pace-state.json"), JSON.stringify(rec) + "\n");
  const r = rhGo(h, {});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, GO_ON, "on golden matches");
});

test("router-health: cc pace UNDER + Go UNDER shadow prints no would-use (cc-head guard), on keeps today's line", () => {
  // cc pace UNDER → cc-worker is the cc-pace head; Go UNDER would move Go agents to the front
  // of the tail, but the head is cc-* so neither shadow would-use nor on rewrites it.
  const h = rhHomeGo(tmp());
  paceHome("under", h);
  // shadow
  goStateHome(h, "under", "shadow");
  const rShadow = rhGo(h, {});
  assert.equal(rShadow.status, 0, rShadow.stderr);
  assert.ok(!rShadow.stdout.includes("would use"), "shadow must not print would-use for a cc head: " + rShadow.stdout);
  assert.match(rShadow.stdout, /^worker\s+use cc-worker \(pace UNDER\), fallback worker-nvidia 👁/m);
  // on → same today's line, no rewrite
  goStateHome(h, "under", "on");
  const rOn = rhGo(h, {});
  assert.equal(rOn.status, 0, rOn.stderr);
  assert.ok(!rOn.stdout.includes("would use"), "on must not print would-use at all");
  assert.match(rOn.stdout, /^worker\s+use cc-worker \(pace UNDER\), fallback worker-nvidia 👁/m);
  assert.ok(!rOn.stdout.includes("(go pace"), "on keeps today's cc-pace line, no Go rewrite for cc head");
});

test("router-health: down Go pool is still skipped (mode on, state under -> today's line)", () => {
  const h = rhHomeGo(tmp());
  const rec = { state: "under", reason: "proj 10", line: "go pace: UNDER mo 10%", at: iso(Date.now()), mode: "on" };
  const d = path.join(h, ".config", "orchestrator");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "go-pace-state.json"), JSON.stringify(rec) + "\n");
  // mark the Go worker pool down; head would be mimo (Go) but it's down, so resolved head falls back to r.use
  withEnv({ ORCH_HOME: h }, () => markDown("opencode-go/mimo-v2.6-flash", { reason: "quota", ms: H, detail: "test" }));
  const r = rhGo(h, {});
  assert.equal(r.status, 0, r.stderr);
  // a down head must never be printed as `use`: today's line (worker-nvidia first, mimo down is skipped)
  assert.match(r.stdout, /^worker\s+use worker-nvidia 👁/m);
});

// ---- bar 5: no state / stale / off / json ----
test("router-health: no state file => go pace: UNKNOWN (no state)", () => {
  const h = rhHomeGo(tmp());
  const r = rhGo(h, {});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^go pace: UNKNOWN \(no state\)\n/m);
});

test("router-health: 31-min-old file => go pace: UNKNOWN (stale)", () => {
  const h = rhHomeGo(tmp());
  const d = path.join(h, ".config", "orchestrator");
  fs.mkdirSync(d, { recursive: true });
  const old = { state: "over", reason: "proj", line: "go pace: OVER", at: iso(Date.now() - 31 * 60 * 1000), mode: "shadow" };
  fs.writeFileSync(path.join(d, "go-pace-state.json"), JSON.stringify(old) + "\n");
  const r = rhGo(h, {});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^go pace: UNKNOWN \(stale\)\n/m);
});

test("router-health: ORCH_NO_GO_PACE=1 => no go pace line, byte-identical to today", () => {
  const h = rhHomeGo(tmp());
  const r = rhGo(h, { ORCH_NO_GO_PACE: "1", ORCH_NO_PACE: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `pace: OFF\n` + FULL, "off: byte-identical to full.txt golden with pace line");
  assert.ok(!r.stdout.includes("go pace"), "no go pace line");
});

test("router-health --json: top-level go_pace, stamp has no go_pace key", () => {
  const h = rhHomeGo(tmp());
  const rec = { state: "over", reason: "proj", line: "go pace: OVER", at: iso(Date.now()), mode: "shadow" };
  const d = path.join(h, ".config", "orchestrator");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "go-pace-state.json"), JSON.stringify(rec) + "\n");
  const r = rhGo(h, {}, "--json");
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(j.go_pace, "--json has go_pace");
  assert.equal(j.go_pace.state, "over");
  const stamp = JSON.parse(fs.readFileSync(path.join(h, ".config", "orchestrator", "router-health.json"), "utf8"));
  assert.equal("go_pace" in stamp, false, "stamp has no go_pace key");
});

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

});
