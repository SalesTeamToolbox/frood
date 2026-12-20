import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkRouting, KNOWN_NON_CHAIN_AGENTS } from "../bin/check-routing.mjs";

const MODELS = new Set([
  "opencode/mimo-v2.6-flash-free",
  "opencode-go/mimo-v2.6-flash",
  "commandcode/claude-haiku-5-5",
  "commandcode/deepseek/deepseek-v4.1-flash",
  "commandcode/deepseek/deepseek-v4.1-flash-fast",
]);
const RULE = [
  "# routing",
  "Worker `opencode-go/mimo-v2.6-flash`. Critic `commandcode/claude-haiku-5-5`.",
  "- **Dropped (do not route to):** `commandcode/deepseek/deepseek-v4.1-flash-fast` (4.5x worse), `commandcode/Qwen/*`, `claude-sonnet-4-5`.",
  'Never write bare "CC".',
].join("\n");

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-route-"));
  for (const [rel, text] of Object.entries({ "rules/01-orchestrator-models.md": RULE, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}
const run = (files) => checkRouting({ root: fixture(files), extra: [], models: MODELS });

test("clean config passes; dropped IDs may be documented in rules", () => {
  const r = run({ "commands/x.md": 'use `subagent({ agent: "worker" })` or `opencode-go/mimo-v2.6-flash`' });
  assert.deepEqual(r.problems, []);
});

test("dropped model in a dispatch file fails with file:line", () => {
  const r = run({ "commands/egm.md": "a\nspawn `subagent({ model: \"commandcode/deepseek/deepseek-v4.1-flash-fast\" })`" });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /^commands\/egm\.md:2 .*dropped model/);
});

test("dropped wildcard family matches", () => {
  const r = checkRouting({
    root: fixture({ "agents/q.md": "model: commandcode/Qwen/Qwen3.8-Max  # oc-only" }),
    extra: [],
    models: new Set([...MODELS, "commandcode/Qwen/Qwen3.8-Max"]),
  });
  assert.ok(r.problems.some((p) => /dropped model `commandcode\/Qwen\/Qwen3.8-Max`/.test(p)));
});

test("unknown model ID fails", () => {
  const r = run({ "commands/x.md": "use commandcode/google/gemini-3.8-flash here" });
  assert.ok(r.problems.some((p) => /unknown model ID `commandcode\/google\/gemini-3.8-flash`/.test(p)));
});

test("Claude Code full model IDs fail; aliases pass", () => {
  const bad = run({ "commands/x.md": 'Task({ model: "claude-sonnet-4-5" })' });
  assert.ok(bad.problems.some((p) => /must be an alias.*claude-sonnet-4-5/.test(p)));
  const agentBad = run({ "agents/w.md": "model: claude-haiku-5-5  # cc-only" });
  assert.ok(agentBad.problems.some((p) => /agent model must be an alias/.test(p)));
  assert.deepEqual(run({ "commands/x.md": 'Agent({ subagent_type: "critic", model: "haiku" })', "agents/w.md": "model: sonnet  # cc-only" }).problems, []);
});

test("bare CC in rules fails, quoted mention passes", () => {
  const r = run({ "rules/02-x.md": 'Critic via CC Haiku.\nWe never say "CC".' });
  assert.equal(r.problems.filter((p) => /bare "CC"/.test(p)).length, 1);
});

test("missing live model list is a warning, not a crash", () => {
  const r = checkRouting({ root: fixture({}), extra: [], models: null });
  assert.equal(r.problems.length, 0);
  assert.equal(r.warn.length, 1);
});

test("worker --agent/--fallback chain that disagrees with CHAINS is flagged with --role", () => {
  const r = run({ "commands/w.md": "run node bin/oc-worker.mjs --agent worker --fallback worker-free" });
  assert.ok(r.problems.some((p) => /disagrees with CHAINS/.test(p) && /--role worker/.test(p)));
});

test("worker-strong --agent/--fallback chain matching CHAINS still suggests --role", () => {
  const r = run({ "commands/w.md": "run node bin/oc-worker.mjs --agent worker-strong --fallback worker-free,worker-nvidia" });
  assert.ok(r.problems.some((p) => /should use `--role worker-strong`/.test(p)));
});

test("critic --agent/--fallback chain that disagrees with CHAINS is flagged with --role critic", () => {
  const r = run({ "commands/w.md": "run node bin/oc-worker.mjs --agent critic --fallback critic-nvidia,critic-free" });
  assert.ok(r.problems.some((p) => /disagrees with CHAINS/.test(p) && /CHAINS\.critic/.test(p) && /--role critic/.test(p)));
});

test("--role critic is not flagged by the chain rule", () => {
  const r = run({ "commands/w.md": "run node bin/oc-worker.mjs --role critic --dir wt --prompt p --out o" });
  assert.deepEqual(r.problems, []);
});

test("worker-nvidia as --agent is flagged by the worker-chain rule", () => {
  const r = run({ "commands/w.md": "run node bin/oc-worker.mjs --agent worker-nvidia --fallback worker,worker-free" });
  assert.ok(r.problems.some((p) => /worker-nvidia/.test(p) && /CHAINS/.test(p)));
});

test("worker-free as --agent is flagged by the worker-chain rule", () => {
  const r = run({ "commands/w.md": "run node bin/oc-worker.mjs --agent worker-free --fallback worker" });
  assert.ok(r.problems.some((p) => /worker-free/.test(p) && /CHAINS/.test(p)));
});

test("trailing backtick in --fallback value is stripped", () => {
  const r = run({ "commands/w.md": "run node bin/oc-worker.mjs --agent worker --fallback worker-nvidia,worker-free`" });
  assert.ok(r.problems.some((p) => /disagrees with CHAINS/.test(p)));
});

// OC_ID only recognises the known provider prefixes, so `commandcode` stands in for the removed provider.
test("an ID under a provider with no model at all in opencode models is a warning, not a problem", () => {
  const root = fixture({ "rules/01-orchestrator-models.md": "# routing\n", "commands/x.md": "use commandcode/x here\nand commandcode/y too\nand opencode-go/real" });
  const r = checkRouting({ root, extra: [], models: new Set(["opencode-go/real"]) });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.warn.filter((w) => /not configured/.test(w)), ["provider commandcode not configured — 2 reference(s)"]);
});

test("an unknown ID under a provider that is still configured stays a problem", () => {
  const root = fixture({ "rules/01-orchestrator-models.md": "# routing\n", "commands/x.md": "use opencode-go/typo here" });
  const r = checkRouting({ root, extra: [], models: new Set(["opencode-go/real"]) });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /unknown model ID `opencode-go\/typo`/);
});

test("Claude through Go is rejected in an agent, a rule and a command fixture even when the model is live", () => {
  const live = new Set([...MODELS, "opencode-go/claude-haiku-5-5", "opencode-go/Anthropic-x"]);
  const r = checkRouting({
    root: fixture({
      "agents/w.md": "model: opencode-go/claude-haiku-5-5  # oc-only",
      "rules/02-x.md": "use `opencode-go/claude-haiku-5-5` here",
      "commands/w.md": "run opencode-go/Anthropic-x now",
    }),
    extra: [],
    models: live,
  });
  const claude = r.problems.filter((p) => /Claude model through OpenCode Go/.test(p));
  assert.equal(claude.length, 3, r.problems.join("\n"));
  assert.ok(claude.some((p) => /^agents\/w\.md:1 /.test(p) && p.includes("`opencode-go/claude-haiku-5-5`")), claude.join("\n"));
  assert.ok(claude.some((p) => /^rules\/02-x\.md:1 /.test(p)), claude.join("\n"));
  assert.ok(claude.some((p) => /^commands\/w\.md:1 /.test(p) && p.includes("`opencode-go/Anthropic-x`")), claude.join("\n"));
  assert.ok(claude.every((p) => /owner rule: Claude runs on the Claude Code subscription/.test(p)));
});

test("Claude through Go is rejected whether or not the model is in opencode models", () => {
  const root = fixture({ "commands/x.md": "use opencode-go/claude-haiku-5-5 here" });
  const live = checkRouting({ root, extra: [], models: new Set([...MODELS, "opencode-go/claude-haiku-5-5"]) });
  assert.ok(live.problems.some((p) => /Claude model through OpenCode Go `opencode-go\/claude-haiku-5-5`/.test(p)));
  const gone = checkRouting({ root, extra: [], models: new Set(["opencode-go/real"]) });
  assert.ok(gone.problems.some((p) => /Claude model through OpenCode Go `opencode-go\/claude-haiku-5-5`/.test(p)), gone.problems.join("\n"));
});

test("other Claude references pass: commandcode Claude, aliases, non-Claude Go", () => {
  const r = run({ "commands/x.md": "use `commandcode/claude-haiku-5-5` and `opencode-go/mimo-v2.6-flash`" });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(run({ "commands/x.md": 'Task({ model: "haiku" })', "agents/w.md": "model: opus  # cc-only" }).problems, []);
});

test("tests/fixtures paths are never scanned, even as extra files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-route-fx-"));
  const f = path.join(dir, "tests", "fixtures", "x.md");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "use opencode-go/claude-haiku-5-5 here");
  const r = checkRouting({ root: fixture({}), extra: [f], models: new Set([...MODELS, "opencode-go/claude-haiku-5-5"]) });
  assert.deepEqual(r.problems, []);
});

// ---- carry-over 5(1): wildcard `opencode-go/claude-*` passes the Claude-via-Go ban ----
test("check-routing: wildcard `opencode-go/claude-*` yields no Claude-via-Go problem", () => {
  const r = run({ "rules/01-orchestrator-models.md": "# routing\nNever route `opencode-go/claude-*` through Go." });
  assert.ok(!r.problems.some((p) => /Claude model through OpenCode Go/.test(p)), r.problems.join("\n"));
});

// ---- carry-over 5(2): non-wildcard `opencode-go/claude-haiku-5-5` still fails ----
test("check-routing: non-wildcard `opencode-go/claude-haiku-5-5` still yields a Claude-via-Go problem", () => {
  const live = new Set([...MODELS, "opencode-go/claude-haiku-5-5"]);
  const r = checkRouting({
    root: fixture({ "commands/w.md": "use opencode-go/claude-haiku-5-5 here" }),
    extra: [],
    models: live,
  });
  assert.ok(r.problems.some((p) => /Claude model through OpenCode Go `opencode-go\/claude-haiku-5-5`/.test(p)), r.problems.join("\n"));
});

// ---- carry-over 5(2): installed agent pinned to Claude-via-Go yields exactly one problem ----
test("check-routing: installed agent pinned to Claude-via-Go yields exactly one problem (skip modelAllowed)", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orch-route-agent-"));
  const agentsDir = path.join(home, ".config", "opencode", "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, "critic.md"), "---\nmode: subagent\nmodel: opencode-go/claude-haiku-5-5  # oc-only\n---\nx\n");
  const live = new Set([...MODELS, "opencode-go/claude-haiku-5-5"]);
  const savedHome = process.env.ORCH_HOME;
  process.env.ORCH_HOME = home;
  try {
    const r = checkRouting({ root: fixture({}), extra: [], models: live });
    const claude = r.problems.filter((p) => /Claude model through OpenCode Go/.test(p));
    assert.equal(claude.length, 1, `expected exactly 1 Claude-via-Go problem, got ${claude.length}: ${r.problems.join("\n")}`);
    assert.ok(!r.problems.some((p) => /provider policy does not allow/.test(p)), "modelAllowed line must be skipped for Claude-via-Go: " + r.problems.join("\n"));
  } finally {
    if (savedHome === undefined) delete process.env.ORCH_HOME;
    else process.env.ORCH_HOME = savedHome;
  }
});

// ---- pool profiles (chains.mjs PROFILES): agent IDs unchanged so check-routing stays green ----

test("check-routing: cc-* agents are known non-chain agents, never flagged", () => {
  const r = run({
    "commands/w.md": 'run node bin/oc-worker.mjs --agent cc-worker\nrun node bin/oc-worker.mjs --agent cc-critic --fallback cc-senior\n',
  });
  assert.deepEqual(r.problems, []);
});

test("check-routing: documenting the three pool profiles does not flag bare CC or unknown models", () => {
  const rule = `# routing

The three pool profiles are auto (today's cross-harness hopping, the default),
claude (headless Claude Code agents only) and opencode (OpenCode-connected
providers, cc agents never prepended). Worker uses --role worker; critic uses
--role critic; never write bare "CC".
`;
  const r = run({ "rules/01-orchestrator-models.md": rule, "commands/w.md": "use --role worker or --role opencode" });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.warn.filter((w) => /unknown model/.test(w)), []);
});

test("check-routing: --role worker/critic chains are not flagged", () => {
  for (const role of ["worker", "worker-strong", "critic", "senior", "scout", "orchestrator"]) {
    const r = run({ "commands/w.md": `run node bin/oc-worker.mjs --role ${role} --dir wt --prompt p --out o` });
    assert.deepEqual(r.problems, [], `role ${role}`);
  }
});

test("subscription agents are known outside the OpenCode catalog", () => {
  for (const agent of ["codex-worker", "codex-worker-strong", "codex-critic", "cc-critic"]) {
    assert.ok(KNOWN_NON_CHAIN_AGENTS.has(agent));
    assert.deepEqual(run({ "commands/w.md": `node bin/oc-worker.mjs --agent ${agent}` }).problems, []);
  }
});
