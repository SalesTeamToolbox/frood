import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { workerOutcome } from "../bin/outcome.mjs";
import { capReader, resumeMessage } from "../bin/oc-worker.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
function run(t, flags, extra = {}, { repo = false, refuse = false, status = 0, prepare } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, ".config", "orchestrator");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, "usage-limits.json"), JSON.stringify({ codex: { models: { "codex-worker-strong": "custom" } } }));
  const prompt = path.join(home, "prompt.md"), out = path.join(home, "worker-r2.md");
  fs.writeFileSync(prompt, "Test work");
  const env = { ...process.env, HOME: home, ORCH_HOME: home, ORCH_NO_PROCTREE: "1", ORCH_NO_KAGGLE: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test",
    ORCH_CODEX_BIN: path.join(here, "fixtures/fake-codex.mjs"), FAKE_CODEX_ARGS: path.join(home, "args.json"),
    ORCH_CLAUDE_BIN: path.join(here, "fixtures/fake-claude.mjs"), OPENCODE_BIN: path.join(here, "fixtures/fake-opencode.mjs"), ...extra };
  const dir = repo ? path.join(home, "wt") : home;
  const git = (...args) => execFileSync("git", args, { env, cwd: home, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const wt = (...args) => git("-C", dir, ...args);
  let before;
  if (repo) {
    git("init", "-q", "-b", "main", "base");
    fs.writeFileSync(path.join(home, "base/tracked.txt"), "original\n");
    git("-C", "base", "add", "tracked.txt");
    git("-C", "base", "commit", "-m", "initial");
    git("-C", "base", "worktree", "add", "-b", "ticket", dir);
    before = wt("rev-parse", "HEAD");
    fs.writeFileSync(path.join(home, "ticket.json"), JSON.stringify({ ticket: "sample" }));
    if (refuse) fs.writeFileSync(path.join(home, "base/.git/hooks/pre-commit"), "#!/bin/sh\necho 'fixture refused' >&2\nexit 1\n", { mode: 0o755 });
  }
  const more = prepare?.({ home, dir, config, before, wt, git, env }) ?? [];
  const r = spawnSync(process.execPath, [path.join(here, "../bin/oc-worker.mjs"), ...flags, ...more, "--no-detach", "--dir", dir, "--prompt", prompt, "--out", out],
    { env, timeout: 30000, encoding: "utf8" });
  assert.equal(r.status, status, r.stderr + r.stdout);
  if (status === 10) return { stderr: r.stderr, env };
  const argsFile = env.FAKE_CODEX_ARGS;
  const args = fs.existsSync(argsFile) ? JSON.parse(fs.readFileSync(argsFile)) : null;
  return { before, wt, receipt: JSON.parse(r.stdout), args, argsFile, home, config, out };
}

test("Codex writer first and resume prompts hand commits and locked tests to the supervisor", t => {
  const { args } = run(t, ["--agent", "codex-worker"]);
  for (const message of [args.at(-1), resumeMessage({ agent: "codex-worker-strong" })]) {
    assert.match(message, /override the Mandate's Commit rule/);
    assert.match(message, /Do not run git add or git commit: this sandbox cannot write git metadata\. oc-worker commits your changes when you finish\. When the work is complete, end with RESULT: DONE\./);
    assert.match(message, /You cannot take the shared suite lock: do not run .*affected-tests\.mjs --run.*make test.*make check.*do not set SUITE_LOCK=0/);
    assert.match(message, /nice -n 10 timeout 600 node --test <files>/);
    assert.match(message, /EPERM on pipes or loopback, EROFS.*is not a block/);
    assert.doesNotMatch(message, /Commit each coherent piece/);
  }
  assert.match(resumeMessage({ agent: "cc-worker" }), /Commit each coherent piece/);
});

test("only Codex readers get the scratch sandbox instructions", t => {
  for (const agent of ["codex-critic", "codex-senior", "codex-scout"]) {
    const { args } = run(t, ["--agent", agent]);
    assert.equal(args[args.indexOf("-s") + 1], "read-only");
    for (const message of [args.at(-1), resumeMessage({ agent, readOnly: true })]) {
      assert.ok(message.includes("This sandbox cannot write outside $ORCH_SCRATCH, take the suite lock, or run git commands that write. Review by reading and by tests that run inside $ORCH_SCRATCH. The orchestrator owns the locked test run."));
      assert.doesNotMatch(message, /Do not run git add|Commit each coherent piece|SUITE_LOCK=0/);
    }
  }
  const { home } = run(t, ["--agent", "cc-critic"], {}, {
    prepare({ home, env }) {
      fs.mkdirSync(path.join(home, ".claude/agents"), { recursive: true });
      fs.writeFileSync(path.join(home, ".claude/agents/critic.md"), "Review the changes.");
      env.FAKE_CC_ARGV_OUT = path.join(home, "cc.json");
    },
  });
  const argv = JSON.parse(fs.readFileSync(path.join(home, "cc.json")));
  assert.doesNotMatch(argv[argv.indexOf("-p") + 1], /This sandbox cannot write|Do not run git add|SUITE_LOCK=0/);
});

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
test("Codex writer may write a report dir outside the worktree; a critic may not", t => {
  const reports = fs.mkdtempSync(path.join(os.tmpdir(), "codex-reports-"));
  t.after(() => fs.rmSync(reports, { recursive: true, force: true }));
  const report = path.join(reports, "worker-r1.md");
  const w = run(t, ["--agent", "codex-worker", "--report", report], { FAKE_CODEX_WRITE: "edit.txt" }, { repo: true });
  const i = w.args.indexOf("--add-dir");
  assert.ok(i > 0 && w.args[i + 1] === reports, JSON.stringify(w.args));
  assert.ok(!w.args.some(arg => /\.git(\/|$)/.test(arg)), "never adds .git");
  const c = run(t, ["--agent", "codex-critic", "--report", report]);
  assert.equal(c.args.includes("--add-dir"), false);
});
test("Codex resumes its thread and honors a model pin", t => {
  const { args, receipt } = run(t, ["--agent", "codex-worker-strong", "--session", "my-thread"]);
  assert.deepEqual(args.slice(0, 8), ["exec", "-C", path.dirname(receipt.out), "-s", "workspace-write", "resume", "--json", "--skip-git-repo-check"]);
  assert.equal(args.at(-2), "my-thread");
  assert.equal(receipt.session, "my-thread");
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

for (const timeout of [false, true]) {
  test(`Codex writer commits scratch worktree on ${timeout ? "timeout" : "DONE"}`, t => {
    const flags = timeout ? ["--agent", "codex-worker-strong", "--timeout-min", "0.03", "--grace-min", "0", "--resume", "0"] : ["--agent", "codex-worker"];
    const { before, wt, receipt, out } = run(t, flags, { FAKE_CODEX_WRITE: "edit.txt", FAKE_CODEX_HANG: timeout ? "1" : "" },
      { repo: true, status: timeout ? 4 : 0 });
    const head = wt("rev-parse", "HEAD");
    assert.notEqual(head, before);
    assert.equal(wt("diff", "--name-only", before, head), "edit.txt");
    assert.equal(wt("log", "-1", "--format=%s"), "sample: codex-worker r2");
    assert.equal(wt("show", "HEAD:edit.txt"), "fake edit");
    assert.equal(wt("status", "--porcelain"), "");
    assert.equal(receipt.committed_by, "oc-worker");
    assert.equal(receipt.commit_sha, head);
    assert.equal(JSON.parse(fs.readFileSync(out + ".receipt.json")).commit_sha, head);
    assert.equal(workerOutcome(receipt), timeout ? "timeout" : "done");
  });
}

test("Codex critic leaves the scratch worktree and HEAD unchanged", t => {
  const { before, wt, receipt } = run(t, ["--agent", "codex-critic"], { FAKE_CODEX_TEXT: "VERDICT: CHANGES_REQUESTED" }, { repo: true });
  assert.equal(wt("rev-parse", "HEAD"), before);
  assert.equal(wt("status", "--porcelain"), "");
  assert.equal(receipt.committed_by, undefined);
});

test("normal hook refusal blocks a Codex commit", t => {
  const { before, wt, receipt } = run(t, ["--agent", "codex-worker"], { FAKE_CODEX_WRITE: "edit.txt" }, { repo: true, refuse: true, status: 5 });
  assert.equal(wt("rev-parse", "HEAD"), before);
  assert.equal(receipt.committed_by, undefined);
  assert.match(receipt.errors.join(" "), /fixture refused/);
  assert.equal(workerOutcome(receipt), "blocked");
});

test("Codex slot caps use independent defaults and live settings", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-slots-"));
  const previous = process.env.ORCH_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.ORCH_HOME; else process.env.ORCH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.ORCH_HOME = home;
  const config = path.join(home, ".config/orchestrator");
  fs.mkdirSync(config, { recursive: true });
  const write = codex => fs.writeFileSync(path.join(config, "usage-limits.json"), JSON.stringify({ cc: { max_workers: 7, max_readers: 8 }, codex }));
  const workers = capReader("max_workers", 1, "codex"), readers = capReader("max_readers", 1, "codex");
  write({});
  assert.deepEqual([workers(), readers()], [1, 1]);
  write({ max_workers: 3, max_readers: 2 });
  assert.deepEqual([workers(), readers()], [3, 2]);
});

test("a Codex DONE without edits still trips done-no-commit", t => {
  const { before, wt, receipt } = run(t, ["--agent", "codex-worker"], {}, { repo: true, status: 5 });
  assert.equal(receipt.exit, "done-no-commit");
  assert.equal(wt("rev-parse", "HEAD"), before);
  assert.equal(receipt.commit_sha, undefined);
});

for (const reason of ["index.lock is read-only", "suite lock is read-only", "suite-lock unavailable",
  "EPERM on loopback", "EROFS", "git commit failed", "cannot git add",
  "Git worktree metadata is read-only and escalation failed.",
  "fatal: Unable to create '/repo/.git/worktrees/ticket/index.lock': Read-only file system",
  "error: Unable to open '.git/index.lock': Read-only file system",
  "cannot acquire the shared suite lock", "git commit failed: unable to create '.git/index.lock': Read-only file system"]) {
  test("Codex sandbox fallback commits tracked edits for " + reason, t => {
    const { before, wt, receipt, out } = run(t, ["--agent", "codex-worker"], {
      FAKE_CODEX_WRITE: "tracked.txt", FAKE_CODEX_TEXT: "RESULT: BLOCKED: " + reason,
    }, { repo: true });
    const head = wt("rev-parse", "HEAD");
    assert.notEqual(head, before);
    assert.equal(wt("show", "HEAD:tracked.txt"), "fake edit");
    for (const r of [receipt, JSON.parse(fs.readFileSync(out + ".receipt.json"))]) {
      assert.equal(r.commit_sha, head);
      assert.equal(r.committed_by, "oc-worker");
      assert.ok(r.notes.some(note => note.includes("fallback") && note.includes(reason)));
      assert.equal(workerOutcome(r), "done");
    }
  });
}

for (const reason of ["git commit refused by public-guard", "git commit failed: pre-commit hook returned EPERM",
  "fatal: commit refused by public-guard",
  "git add blocked by policy: read-only filesystem"]) {
  test("Codex never retries a rejection: " + reason, t => {
    const { home, before, wt, receipt } = run(t, ["--agent", "codex-worker"], {
      FAKE_CODEX_WRITE: "tracked.txt", FAKE_CODEX_TEXT: "RESULT: BLOCKED: " + reason,
    }, {
      repo: true,
      prepare({ env, home }) { env.GIT_TRACE2_EVENT = path.join(home, "trace.jsonl"); },
    });
    const commands = fs.readFileSync(path.join(home, "trace.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(event => event.event === "cmd_name").map(event => event.name);
    assert.ok(commands.includes("status"));
    assert.ok(!commands.includes("add") && !commands.includes("commit"));
    assert.equal(wt("rev-parse", "HEAD"), before);
    assert.equal(receipt.verdict, "RESULT: BLOCKED: " + reason);
    assert.equal(workerOutcome(receipt), "blocked");
  });
}

for (const [reason, file] of [
  ["error: Read-only file system; missing input", "tracked.txt"],
  ["tests failed for read-only users", "tracked.txt"],
  ["missing input and EPERM on loopback", "tracked.txt"],
  ["EPERM on loopback and tests failed", "tracked.txt"],
  ["git commit failed: unresolved conflicts", "tracked.txt"],
  ["suite lock unavailable; missing input", "tracked.txt"],
  ["question — why is index.lock read-only?", "tracked.txt"],
  ["missing input\nTests also hit EPERM", "tracked.txt"],
  ["index.lock is read-only", ""],
  ["suite lock unavailable", "new.txt"],
]) {
  test("Codex stays blocked for " + reason.split("\n")[0], t => {
    const { before, wt, receipt } = run(t, ["--agent", "codex-worker"], {
      FAKE_CODEX_WRITE: file, FAKE_CODEX_TEXT: "RESULT: BLOCKED: " + reason,
    }, { repo: true });
    assert.equal(wt("rev-parse", "HEAD"), before);
    assert.equal(receipt.commit_sha, undefined);
    assert.equal(receipt.verdict, "RESULT: BLOCKED: " + reason.split("\n")[0]);
    assert.equal(workerOutcome(receipt), reason.startsWith("question") ? "blocked_question" : "blocked");
    if (file) assert.ok(wt("status", "--porcelain").includes(file));
  });
}

test("a blocked Codex writer leaves its edits uncommitted", t => {
  const { before, wt, receipt } = run(t, ["--agent", "codex-worker"],
    { FAKE_CODEX_WRITE: "edit.txt", FAKE_CODEX_TEXT: "RESULT: BLOCKED: missing input" }, { repo: true });
  assert.equal(workerOutcome(receipt), "blocked");
  assert.equal(wt("rev-parse", "HEAD"), before);
  assert.equal(wt("status", "--porcelain"), "?? edit.txt");
});

function blockedWriter(t, prepare, reason) {
  const result = run(t, ["--agent", "codex-worker", "--fallback", "cc-worker"], {},
    { repo: true, status: 5, prepare });
  const { argsFile, receipt, out, wt, before } = result;
  assert.equal(fs.existsSync(argsFile), false);
  assert.equal(receipt.agent, "codex-worker");
  assert.equal(receipt.exit, "blocked");
  assert.equal(receipt.verdict, "RESULT: BLOCKED: " + reason);
  assert.equal(workerOutcome(receipt), "blocked");
  const saved = JSON.parse(fs.readFileSync(out + ".receipt.json"));
  assert.equal(saved.exit, "blocked");
  assert.equal(saved.verdict, receipt.verdict);
  assert.equal(wt("rev-parse", "HEAD"), before);
  return result;
}

test("standalone Codex writer refuses untracked work without a fallback", t => {
  const { wt } = blockedWriter(t, ({ dir }) => {
    fs.writeFileSync(path.join(dir, "local work"), "mine");
  }, "worktree not clean before codex run: local work");
  assert.equal(wt("status", "--porcelain"), '?? "local work"');
});

test("resumed Codex writer leaves staged work intact", t => {
  const { wt } = blockedWriter(t, ({ dir, wt }) => {
    fs.writeFileSync(path.join(dir, "staged.txt"), "mine");
    wt("add", "staged.txt");
    return ["--session", "my-thread"];
  }, "worktree not clean before codex run: staged.txt");
  assert.equal(wt("show", ":staged.txt"), "mine");
});

function prepareStream({ home, config, before }) {
  fs.mkdirSync(path.join(config, "streams"), { recursive: true });
  fs.writeFileSync(path.join(config, "streams/sample.json"), JSON.stringify({ name: "sample", status: "active" }));
  fs.writeFileSync(path.join(home, "ticket.json"), JSON.stringify({ ticket: "sample", base: before }));
}

test("dirty fresh stream refuses the fallback writer when the Codex pool is down", t => {
  const { stderr, env } = run(t, ["--agent", "codex-worker", "--fallback", "cc-worker", "--stream", "sample"], {}, {
    repo: true, status: 10,
    prepare(ctx) {
      prepareStream(ctx);
      ctx.env.FAKE_CC_ARGS_FILE = path.join(ctx.home, "claude-args.json");
      fs.writeFileSync(path.join(ctx.config, "pool-health.json"), JSON.stringify({
        "codex-worker": { reason: "quota", since: new Date().toISOString(), until: new Date(Date.now() + 3600e3).toISOString() },
      }));
      fs.writeFileSync(path.join(ctx.dir, "pending"), "mine");
    },
  });
  assert.match(stderr, /dirty tree: .*pending/);
  assert.equal(fs.existsSync(env.FAKE_CODEX_ARGS), false);
  assert.equal(fs.existsSync(env.FAKE_CC_ARGS_FILE), false);
});

test("fresh stream Codex writer refuses untracked symlinks", t => {
  blockedWriter(t, ctx => {
    prepareStream(ctx);
    const { home, dir } = ctx;
    fs.symlinkSync(home, path.join(dir, "link"), "dir");
    return ["--stream", "sample"];
  }, "worktree not clean before codex run: link");
});

for (const [name, target] of [
  ["inside the main checkout's git directory", "base/.git/missing"],
  ["containing the common git directory", "base"],
  ["with a .git segment outside the checkout", "other/.git/reports"],
  ["symlinked to git metadata", "alias"],
]) {
  test("Codex writer refuses a report directory " + name, t => {
    blockedWriter(t, ({ home }) => {
      if (target === "alias") fs.symlinkSync(path.join(home, "base/.git"), path.join(home, target), "dir");
      return ["--report", path.join(home, target, "worker.md")];
    }, "report dir overlaps git metadata");
  });
}

test("Codex grants the canonical external report directory with missing descendants", t => {
  const { args, home } = run(t, ["--agent", "codex-worker"], { FAKE_CODEX_WRITE: "edit.txt" }, {
    repo: true,
    prepare({ home }) {
      fs.mkdirSync(path.join(home, "reports"));
      fs.symlinkSync(path.join(home, "reports"), path.join(home, "alias"), "dir");
      return ["--report", path.join(home, "alias/missing/sub/worker.md")];
    },
  });
  const i = args.indexOf("--add-dir");
  assert.ok(i > 0);
  assert.equal(args[i + 1], path.join(fs.realpathSync(home), "reports/missing/sub"));
});

test("Codex critic still runs on a dirty tree and leaves it alone", t => {
  const { args, wt, before, receipt } = run(t, ["--agent", "codex-critic"], { FAKE_CODEX_TEXT: "VERDICT: CHANGES_REQUESTED" }, {
    repo: true,
    prepare({ dir }) { fs.writeFileSync(path.join(dir, "pending"), "mine"); },
  });
  assert.equal(args[args.indexOf("-s") + 1], "read-only");
  assert.equal(wt("rev-parse", "HEAD"), before);
  assert.equal(wt("status", "--porcelain"), "?? pending");
  assert.equal(receipt.committed_by, undefined);
});

for (const [name, repo, report] of [
  ["another checkout root", "other", "other"],
  ["inside another checkout", "other", "other/reports"],
  ["missing inside another checkout", "other", "other/missing"],
  ["containing a nested checkout", "reports/a/b", "reports"],
]) {
  test("Codex refuses a report grant " + name, t => {
    blockedWriter(t, ({ home, git }) => {
      git("init", "-q", "-b", "main", repo);
      if (report === "other/reports") fs.mkdirSync(path.join(home, report));
      return ["--report", path.join(home, report, "worker.md")];
    }, "report dir overlaps git metadata");
  });
}

test("Codex refuses a report subtree at the inspection limit", t => {
  blockedWriter(t, ({ home }) => {
    const reports = path.join(home, "reports");
    fs.mkdirSync(reports);
    for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(reports, String(i)), "");
    return ["--report", path.join(reports, "worker.md")];
  }, "report dir overlaps git metadata");
});

test("Codex allows a report under this repo's main checkout", t => {
  const { args, home } = run(t, ["--agent", "codex-worker"], { FAKE_CODEX_WRITE: "edit.txt" }, {
    repo: true,
    prepare({ home }) { return ["--report", path.join(home, "base/.opencode/reports/sample/worker.md")]; },
  });
  assert.ok(args.includes("--add-dir"));
  assert.equal(args[args.indexOf("--add-dir") + 1], path.join(fs.realpathSync(home), "base/.opencode/reports/sample"));
});

test("Codex excludes a report symlinked back into the worktree from the commit", t => {
  const { args, wt, before, receipt } = run(t, ["--agent", "codex-worker"], { FAKE_CODEX_WRITE: "edit.txt" }, {
    repo: true,
    prepare({ home, dir, env }) {
      fs.symlinkSync(dir, path.join(home, "alias"), "dir");
      env.FAKE_CODEX_REPORT = path.join(home, "alias/worker.md");
      return ["--report", env.FAKE_CODEX_REPORT];
    },
  });
  assert.equal(args.includes("--add-dir"), false);
  assert.equal(receipt.commit_sha, wt("rev-parse", "HEAD"));
  assert.equal(wt("diff", "--name-only", before, "HEAD"), "edit.txt");
  assert.equal(wt("status", "--porcelain"), "?? worker.md");
});

test("Codex refuses reports in a sibling linked worktree of the same repository", t => {
  blockedWriter(t, ({ home, wt }) => {
    const sibling = path.join(home, "sibling");
    wt("worktree", "add", "--detach", sibling);
    return ["--report", path.join(sibling, "reports/worker.md")];
  }, "report dir overlaps git metadata");
});
