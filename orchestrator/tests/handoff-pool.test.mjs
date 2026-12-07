// handoff.mjs `pool` verb: switch a stream's pool_profile (auto | claude | opencode),
// write gains --pool, missing field reads as auto, change logged as a pool-change event.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readStream, unhandled } from "../bin/handoff.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const BIN = path.join(REPO, "bin", "handoff.mjs");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

// ORCH_HOME in a temp dir; cwd a git repo so repo scope sees the streams (empty repo + plan inside repo).
function env() {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-hp-")));
  const plan = path.join(h, "plan.md");
  fs.writeFileSync(plan, "# plan\n## Handoff\nnext: M5\n");
  spawnSync("git", ["init", "-q"], { cwd: h, stdio: "ignore" });
  CLEAN.push(h);
  return { h, plan };
}
// Run handoff.mjs with ORCH_HOME = h and cwd = h (repo scope).
const run = (h, ...a) => spawnSync(process.execPath, [BIN, ...a], {
  env: { ...process.env, ORCH_HOME: h, HOME: h },
  cwd: h, encoding: "utf8", timeout: 10000,
});
const pointer = (h, name) => path.join(h, ".config", "orchestrator", "streams", `${name}.json`);
const stream = (h, name) => JSON.parse(fs.readFileSync(pointer(h, name), "utf8"));
const events = (h, name) => {
  const f = path.join(h, ".config", "orchestrator", "streams", `${name}.events.jsonl`);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
};
// readStream resolves the stream dir from ORCH_HOME, so set it in-process for the call.
function readStreamHome(h, name) {
  const before = process.env.ORCH_HOME;
  process.env.ORCH_HOME = h;
  try { return readStream(name); } finally {
    if (before === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = before;
  }
}

test("pool verb: --stream X claude writes pool_profile and appends a pool-change event", () => {
  const { h, plan } = env();
  assert.equal(run(h, "write", "--stream", "s1", "--plan", plan, "--next", "N").status, 0);
  assert.equal(run(h, "pool", "--stream", "s1", "claude").status, 0);
  const s = stream(h, "s1");
  assert.equal(s.pool_profile, "claude");
  const evs = events(h, "s1");
  const poolChange = evs.find((e) => e.kind === "pool-change");
  assert.ok(poolChange, `no pool-change event: ${JSON.stringify(evs)}`);
  assert.equal(poolChange.pool_profile, "claude");
  assert.equal(poolChange.stream, "s1");
});

test("pool verb cycles through opencode and auto", () => {
  const { h, plan } = env();
  run(h, "write", "--stream", "s2", "--plan", plan, "--next", "N");
  assert.equal(run(h, "pool", "--stream", "s2", "opencode").status, 0);
  assert.equal(stream(h, "s2").pool_profile, "opencode");
  assert.equal(run(h, "pool", "--stream", "s2", "auto").status, 0);
  assert.equal(stream(h, "s2").pool_profile, "auto");
  assert.equal(run(h, "pool", "--stream", "s2", "bogus").status, 2);
});

test("show --stream X displays pool_profile", () => {
  const { h, plan } = env();
  run(h, "write", "--stream", "s3", "--plan", plan, "--next", "N");
  run(h, "pool", "--stream", "s3", "claude");
  const out = run(h, "show", "--stream", "s3");
  assert.equal(out.status, 0);
  assert.equal(JSON.parse(out.stdout).pool_profile, "claude");
});

test("write --pool sets pool_profile on the pointer and preserves it on update", () => {
  const { h, plan } = env();
  const r = run(h, "write", "--stream", "s4", "--plan", plan, "--next", "N", "--pool", "opencode");
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(stream(h, "s4").pool_profile, "opencode");
  assert.equal(run(h, "write", "--stream", "s4", "--plan", plan, "--next", "N2").status, 0);
  assert.equal(stream(h, "s4").pool_profile, "opencode", "omitting --pool preserves the existing profile");
});

test("missing pool_profile field reads as auto", () => {
  const { h, plan } = env();
  run(h, "write", "--stream", "s5", "--plan", plan, "--next", "N");
  const s = stream(h, "s5");
  assert.equal(s.pool_profile, undefined, "pointer has no pool_profile field written");
  assert.equal(readStreamHome(h, "s5").pool_profile, undefined, "missing field reads as undefined (caller treats as auto)");
  const out = run(h, "show", "--stream", "s5");
  assert.equal(out.status, 0);
  assert.equal(JSON.parse(out.stdout).pool_profile, undefined);
});

test("pool verb refuses a missing stream and bad values", () => {
  const { h, plan } = env();
  assert.equal(run(h, "pool", "--stream", "nope", "claude").status, 1);
  assert.equal(run(h, "pool", "--stream", "s1").status, 2, "--pool required");
  run(h, "write", "--stream", "s6", "--plan", plan, "--next", "N");
  assert.equal(run(h, "pool", "--stream", "s6", "not-a-profile").status, 2);
});

test("pool-change event is bookkeeping: unhandled() is empty after pool", () => {
  const { h, plan } = env();
  run(h, "write", "--stream", "s7", "--plan", plan, "--next", "N");
  assert.equal(run(h, "pool", "--stream", "s7", "claude").status, 0);
  const uh = unhandled("s7");
  assert.deepEqual(uh, [], `pool-change should be bookkeeping, got unhandled: ${JSON.stringify(uh)}`);
});

test("write --pool logs a pool-change event when the value changes", () => {
  const { h, plan } = env();
  // First write without --pool: pool_profile stays undefined, no change event
  run(h, "write", "--stream", "s8", "--plan", plan, "--next", "N");
  // Second write sets opencode: undefined → opencode, logs one change event
  assert.equal(run(h, "write", "--stream", "s8", "--plan", plan, "--next", "N2", "--pool", "opencode").status, 0);
  const evs = events(h, "s8");
  const changes = evs.filter((e) => e.kind === "pool-change");
  assert.equal(changes.length, 1, `expected 1 pool-change event, got ${changes.length}`);
  assert.equal(changes[0].pool_profile, "opencode");
  // omitting --pool does not log another event
  assert.equal(run(h, "write", "--stream", "s8", "--plan", plan, "--next", "N3").status, 0);
  const evs2 = events(h, "s8");
  assert.equal(evs2.filter((e) => e.kind === "pool-change").length, 1, "no new pool-change when value unchanged");
});

test("write --claude and --opencode are aliases for --pool", () => {
  const { h, plan } = env();
  assert.equal(run(h, "write", "--stream", "s9", "--plan", plan, "--next", "N", "--claude").status, 0);
  assert.equal(stream(h, "s9").pool_profile, "claude");
  assert.equal(run(h, "write", "--stream", "s9", "--plan", plan, "--next", "N2", "--opencode").status, 0);
  assert.equal(stream(h, "s9").pool_profile, "opencode");
});

test("write --claude --opencode is a usage error", () => {
  const { h, plan } = env();
  run(h, "write", "--stream", "s10", "--plan", plan, "--next", "N");
  assert.equal(run(h, "write", "--stream", "s10", "--plan", plan, "--next", "N2", "--claude", "--opencode").status, 2);
  assert.equal(stream(h, "s10").pool_profile, undefined);
});

test("write --claude with conflicting --pool is a usage error", () => {
  const { h, plan } = env();
  run(h, "write", "--stream", "s11", "--plan", plan, "--next", "N");
  assert.equal(run(h, "write", "--stream", "s11", "--plan", plan, "--next", "N2", "--claude", "--pool", "opencode").status, 2);
  assert.equal(run(h, "write", "--stream", "s11", "--plan", plan, "--next", "N3", "--opencode", "--pool", "claude").status, 2);
  assert.equal(stream(h, "s11").pool_profile, undefined);
});

test("write --pool auto on a pointer with no pool_profile logs no change event", () => {
  const { h, plan } = env();
  run(h, "write", "--stream", "s12", "--plan", plan, "--next", "N");
  // --pool auto explicitly writes pool_profile: "auto", but it is not a change from the implicit default
  assert.equal(run(h, "write", "--stream", "s12", "--plan", plan, "--next", "N2", "--pool", "auto").status, 0);
  assert.equal(stream(h, "s12").pool_profile, "auto", "--pool auto writes the auto profile");
  const evs = events(h, "s12");
  const changes = evs.filter((e) => e.kind === "pool-change");
  assert.equal(changes.length, 0, `auto on an unset pointer is no change, got ${changes.length}`);
});
