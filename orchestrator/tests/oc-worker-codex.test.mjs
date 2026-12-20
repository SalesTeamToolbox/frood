import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
function run(t, flags, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, ".config", "orchestrator");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, "usage-limits.json"), JSON.stringify({ codex: { models: { "codex-worker-strong": "custom" } } }));
  const prompt = path.join(home, "prompt.md"), out = path.join(home, "out.md");
  fs.writeFileSync(prompt, "Test work");
  const env = { ...process.env, HOME: home, ORCH_HOME: home, ORCH_NO_PROCTREE: "1", ORCH_NO_KAGGLE: "1",
    ORCH_CODEX_BIN: path.join(here, "fixtures/fake-codex.mjs"), FAKE_CODEX_ARGS: path.join(home, "args.json"),
    ORCH_CLAUDE_BIN: path.join(here, "fixtures/fake-claude.mjs"), OPENCODE_BIN: path.join(here, "fixtures/fake-opencode.mjs"), ...extra };
  const r = spawnSync(process.execPath, [path.join(here, "../bin/oc-worker.mjs"), ...flags, "--no-detach", "--dir", home, "--prompt", prompt, "--out", out],
    { env, timeout: 30000, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return { receipt: JSON.parse(r.stdout), args: JSON.parse(fs.readFileSync(env.FAKE_CODEX_ARGS)), home, config, out };
}

test("Codex workspace, default model, final message, usage and thread", t => {
  const { args, receipt, home, config, out } = run(t, ["--agent", "codex-worker"]);
  assert.deepEqual(args.slice(0, -1), ["exec", "--json", "--skip-git-repo-check", "-C", home, "-s", "workspace-write"]);
  assert.equal(fs.readFileSync(out, "utf8"), "RESULT: DONE\n");
  assert.equal(receipt.harness, "codex");
  assert.equal(receipt.model, "codex-default");
  assert.equal(receipt.session, "thread-1");
  assert.deepEqual(receipt.tokens, { input: 10, output: 2, reasoning: 0, cache_read: 4 });
  const usage = JSON.parse(fs.readFileSync(path.join(config, "codex-usage.jsonl")));
  assert.equal(usage.rate_limits.primary.used_percent, 35);
  assert.equal(usage.token_count.count, 12);
});
test("Codex resumes its thread and honors a model pin", t => {
  const { args, receipt } = run(t, ["--agent", "codex-worker-strong", "--session", "my-thread"]);
  assert.deepEqual(args.slice(0, 3), ["exec", "resume", "my-thread"]);
  assert.equal(args[args.indexOf("-m") + 1], "custom");
  assert.equal(receipt.model, "custom");
});
test("Codex critic is read-only, paid and records the actual model", t => {
  const { args, receipt } = run(t, ["--agent", "codex-critic"], {
    FAKE_CODEX_MODEL: "actual", FAKE_CODEX_TEXT: "VERDICT: APPROVED\nBLAST RADIUS:\n- intended change\nTOKEN SURFACE:\n- ok — no token surface" });
  assert.equal(args[args.indexOf("-s") + 1], "read-only");
  assert.equal(receipt.model, "actual");
  assert.equal(receipt.gate.effective, "APPROVED", JSON.stringify(receipt.gate));
});
for (const failure of [{ FAKE_CODEX_ERROR: "You've hit your usage limit" }, { FAKE_CODEX_ERROR: "401 Unauthorized" }, { FAKE_CODEX_EXIT: "173" }]) {
  test("Codex hops to Claude before output on " + JSON.stringify(failure), t => {
    const { receipt } = run(t, ["--agent", "codex-worker", "--fallback", "cc-worker"], failure);
    assert.equal(receipt.agent, "cc-worker");
    assert.equal(receipt.repooled_from[0].agent, "codex-worker");
  });
}

test("the critic CLI accepts a Claude writer hint and selects Codex", t => {
  const { receipt } = run(t, ["--role", "critic", "--writer", "cc-worker"]);
  assert.equal(receipt.agent, "codex-critic");
});
