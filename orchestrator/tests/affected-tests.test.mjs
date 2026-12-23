// Tests for orchestrator/bin/affected-tests.mjs.
//
// Every case builds a temp git repo (`git init` in `fs.mkdtempSync`, a fake
// `orchestrator/` tree, a fake `origin/main` via `git update-ref
// refs/remotes/origin/main`) and runs the real CLI against it. Every spawn
// has a timeout; no test leaves a process behind. Every CLI spawn sets
// SUITE_LOCK_ROOT to a temp dir.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import osp from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "bin", "affected-tests.mjs");
const REAL_LOCK = path.join(HERE, "..", "ops", "workstation", "suite-lock.sh");
const REAL_NOWINDOW = path.join(HERE, "..", "bin", "no-window.mjs");
const REAL_RUNTMP = path.join(HERE, "..", "tests", "support", "run-tmp.mjs");
const REAL_GUARD = path.join(HERE, "support", "real-home-guard.mjs");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function tmp() {
  const d = fs.mkdtempSync(path.join(osp.tmpdir(), "aff-"));
  CLEAN.push(d);
  return d;
}

function sh(cwd, args, { timeout = 25000, env } = {}) {
  const r = spawnSync(args[0], args.slice(1), {
    cwd,
    encoding: "utf8",
    timeout,
    env: env ?? process.env,
  });
  assert.equal(r.error, undefined, `spawn ${args.join(" ")} failed: ${r.error}`);
  return r;
}

function git(cwd, args, opts) {
  const r = sh(cwd, ["git", ...args], opts);
  assert.equal(r.status, 0, `git ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r;
}

// Build a temp git repo from { relPath: content }, commit it, point
// refs/remotes/origin/main at HEAD. Returns the dir. Pass { originMain: false }
// to leave origin/main missing.
function mkrepo(files, { originMain = true } = {}) {
  const d = tmp();
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(d, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  git(d, ["init", "-q"]);
  git(d, ["add", "-A"]);
  git(d, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
  if (originMain) git(d, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return d;
}

function lockRoot() {
  return tmp();
}

// Child-process env: copy process.env but delete the suite-launch variables,
// so the CLI (and anything it spawns under --run) is hermetic however the
// suite itself was launched (see spawnEnv in workstation-suite-lock.test.mjs:
// a parent `make test ORCH_NODE=1` leaks ORCH_NODE=1 through MAKEFLAGS).
function spawnEnv(extra = {}) {
  const env = { ...process.env };
  delete env.MAKEFLAGS;
  delete env.MFLAGS;
  delete env.MAKELEVEL;
  delete env.ORCH_NODE;
  delete env.FROOD_SUITE_LOCK_HELD;
  return { ...env, ...extra };
}

// Run the CLI. Returns the spawnSync result (status/stdout/stderr).
function cli(dir, args, { cwd, timeout = 25000, extraEnv } = {}) {
  return spawnSync(process.execPath, [CLI, "--dir", dir, ...args], {
    cwd: cwd ?? dir,
    encoding: "utf8",
    timeout,
    env: spawnEnv({ SUITE_LOCK_ROOT: lockRoot(), ...(extraEnv ?? {}) }),
  });
}

function cliJson(dir, args, opts) {
  const r = cli(dir, ["--json", ...args], opts);
  assert.equal(r.status, 0, `CLI exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

function append(d, rel, text) {
  fs.appendFileSync(path.join(d, rel), text);
}

test("a bin change selects its own test plus importers' tests and no others", () => {
  const d = mkrepo({
    "orchestrator/bin/a.mjs": "export const a = 1;\n",
    "orchestrator/bin/b.mjs": 'import { a } from "./a.mjs";\nexport const b = a;\n',
    "orchestrator/bin/c.mjs": "export const c = 1;\n",
    "orchestrator/tests/t-a.test.mjs": '// exercises a.mjs\n',
    "orchestrator/tests/t-b.test.mjs": '// exercises b.mjs\n',
    "orchestrator/tests/t-c.test.mjs": '// exercises c.mjs\n',
    "orchestrator/tests/t-d.test.mjs": "// unrelated d\n",
    "orchestrator/tests/t-e.test.mjs": "// unrelated e\n",
  });
  append(d, "orchestrator/bin/a.mjs", "// touch\n");
  const o = cliJson(d, []);
  assert.equal(o.mode, "selected");
  assert.deepEqual(o.files, ["tests/t-a.test.mjs", "tests/t-b.test.mjs"]);
});

test("a test-only change selects that file", () => {
  const d = mkrepo({
    "orchestrator/bin/a.mjs": "export const a = 1;\n",
    "orchestrator/tests/t-a.test.mjs": '// exercises a.mjs\n',
    "orchestrator/tests/t-c.test.mjs": "// lonely\n",
  });
  append(d, "orchestrator/tests/t-c.test.mjs", "// touch\n");
  const o = cliJson(d, []);
  assert.equal(o.mode, "selected");
  assert.deepEqual(o.files, ["tests/t-c.test.mjs"]);
});

test("package.json / no-window.mjs / unmapped helper fall back to full", () => {
  const base = {
    "orchestrator/package.json": '{ "name": "x" }\n',
    "orchestrator/bin/no-window.mjs": "// shim\n",
    "orchestrator/bin/a.mjs": "export const a = 1;\n",
    "orchestrator/tests/t-a.test.mjs": '// exercises a.mjs\n',
  };
  const d1 = mkrepo(base);
  append(d1, "orchestrator/package.json", " ");
  const o1 = cliJson(d1, []);
  assert.equal(o1.mode, "full");
  assert.deepEqual(o1.files, ["tests/**/*.test.mjs"]);
  assert.ok(o1.reasons.includes("orchestrator/package.json affects every test"), JSON.stringify(o1.reasons));

  const d2 = mkrepo(base);
  append(d2, "orchestrator/bin/no-window.mjs", "// touch\n");
  const o2 = cliJson(d2, []);
  assert.equal(o2.mode, "full");
  assert.ok(
    o2.reasons.includes("orchestrator/bin/no-window.mjs affects every test"),
    JSON.stringify(o2.reasons),
  );

  const d3 = mkrepo({ ...base, "orchestrator/tests/t-a.test.mjs": "// unrelated\n" });
  fs.mkdirSync(path.join(d3, "orchestrator", "tests", "helpers"), { recursive: true });
  fs.writeFileSync(path.join(d3, "orchestrator", "tests", "helpers", "xyz.mjs"), "export const x = 1;\n");
  const o3 = cliJson(d3, []);
  assert.equal(o3.mode, "full");
  assert.ok(
    o3.reasons.includes("unmapped test helper orchestrator/tests/helpers/xyz.mjs"),
    JSON.stringify(o3.reasons),
  );
});

test("no orchestrator change selects nothing (mode none, empty stdout)", () => {
  const d = mkrepo({
    "README.md": "# hi\n",
    "orchestrator/bin/a.mjs": "export const a = 1;\n",
    "orchestrator/tests/s.test.mjs": "// unrelated\n",
  });
  append(d, "README.md", "more\n");
  const o = cliJson(d, []);
  assert.equal(o.mode, "none");
  assert.deepEqual(o.files, []);
  const plain = cli(d, []);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, "");
  // --dir defaults to the git toplevel of the cwd.
  const nodded = spawnSync(process.execPath, [CLI, "--json"], {
    cwd: d,
    encoding: "utf8",
    timeout: 25000,
    env: spawnEnv({ SUITE_LOCK_ROOT: lockRoot() }),
  });
  assert.equal(nodded.status, 0, nodded.stderr);
  assert.equal(JSON.parse(nodded.stdout).mode, "none");
});

test("transitive imports: changing b selects tests of a (which imports b)", () => {
  const d = mkrepo({
    "orchestrator/bin/base.mjs": "export const base = 1;\n",
    "orchestrator/bin/mid.mjs": 'import { base } from "./base.mjs";\nexport const mid = base;\n',
    "orchestrator/bin/top.mjs": 'import { mid } from "./mid.mjs";\nexport const top = mid;\n',
    "orchestrator/tests/t-base.test.mjs": '// exercises base.mjs\n',
    "orchestrator/tests/t-mid.test.mjs": '// exercises mid.mjs\n',
    "orchestrator/tests/t-top.test.mjs": '// exercises top.mjs\n',
    "orchestrator/tests/t-other.test.mjs": "// unrelated\n",
    "orchestrator/tests/t-other2.test.mjs": "// unrelated 2\n",
    "orchestrator/tests/t-other3.test.mjs": "// unrelated 3\n",
  });
  append(d, "orchestrator/bin/base.mjs", "// touch\n");
  const o = cliJson(d, []);
  assert.equal(o.mode, "selected");
  assert.deepEqual(o.files, ["tests/t-base.test.mjs", "tests/t-mid.test.mjs", "tests/t-top.test.mjs"]);
});

test("--json has exactly the keys and types", () => {
  const d = mkrepo({
    "orchestrator/bin/a.mjs": "export const a = 1;\n",
    "orchestrator/tests/t-a.test.mjs": '// exercises a.mjs\n',
  });
  append(d, "orchestrator/bin/a.mjs", "// touch\n");
  const o = cliJson(d, []);
  assert.deepEqual(Object.keys(o).sort(), ["base", "changed", "files", "head", "mode", "reasons", "total"]);
  assert.equal(typeof o.base, "string");
  assert.ok(Array.isArray(o.changed));
  assert.ok(Array.isArray(o.files));
  assert.equal(o.head, "WORKTREE");
  assert.equal(typeof o.mode, "string");
  assert.ok(Array.isArray(o.reasons));
  assert.equal(typeof o.total, "number");
  assert.equal(o.total, 1);
});

test("the 60% threshold: >= flips to full, one below does not", () => {
  const mk = () => mkrepo({
    "orchestrator/bin/alpha.mjs": "export const a = 1;\n",
    "orchestrator/bin/beta.mjs": "export const b = 1;\n",
    "orchestrator/tests/t1.test.mjs": "// alpha.mjs one\n",
    "orchestrator/tests/t2.test.mjs": "// alpha.mjs two\n",
    "orchestrator/tests/t3.test.mjs": "// alpha.mjs three\n",
    "orchestrator/tests/t4.test.mjs": "// beta.mjs one\n",
    "orchestrator/tests/t5.test.mjs": "// beta.mjs two\n",
  });
  const d1 = mk();
  append(d1, "orchestrator/bin/alpha.mjs", "// touch\n");
  const o1 = cliJson(d1, []);
  assert.equal(o1.mode, "full");
  assert.deepEqual(o1.files, ["tests/**/*.test.mjs"]);
  assert.ok(o1.reasons.includes("3 of 5 test files (>= 60%)"), JSON.stringify(o1.reasons));

  const d2 = mk();
  append(d2, "orchestrator/bin/beta.mjs", "// touch\n");
  const o2 = cliJson(d2, []);
  assert.equal(o2.mode, "selected");
  assert.deepEqual(o2.files, ["tests/t4.test.mjs", "tests/t5.test.mjs"]);
});

test("token boundaries: usage vs cc-usage, desk.mjs?tag=, fixtures dir prefix", () => {
  const d = mkrepo({
    "orchestrator/bin/board.mjs": "export const board = 1;\n",
    "orchestrator/bin/usage.mjs": "export const usage = 1;\n",
    "orchestrator/bin/cc-usage.mjs": "export const cc = 1;\n",
    "orchestrator/bin/desk.mjs": "export const desk = 1;\n",
    "orchestrator/tests/t1.test.mjs": "// exercises cc-usage.mjs\n",
    "orchestrator/tests/t2.test.mjs": "// exercises usage.mjs\n",
    "orchestrator/tests/t3.test.mjs": 'import x from "../bin/desk.mjs?tag=5";\n',
    "orchestrator/tests/t4.test.mjs": "// copy at fixtures/x/board.mjs\n",
  });
  append(d, "orchestrator/bin/board.mjs", "// touch\n");
  append(d, "orchestrator/bin/usage.mjs", "// touch\n");
  append(d, "orchestrator/bin/desk.mjs", "// touch\n");
  const o = cliJson(d, []);
  assert.equal(o.mode, "selected");
  assert.deepEqual(o.files, ["tests/t2.test.mjs", "tests/t3.test.mjs"]);
});

test("uncommitted and untracked changes are seen without --head; renames count both paths", () => {
  const d = mkrepo({
    "orchestrator/bin/old.mjs": "export const old = 1;\n",
    "orchestrator/tests/t.test.mjs": '// exercises old.mjs\n',
    "orchestrator/tests/u1.test.mjs": "// unrelated 1\n",
    "orchestrator/tests/u2.test.mjs": "// unrelated 2\n",
    "orchestrator/tests/u3.test.mjs": "// unrelated 3\n",
    "orchestrator/tests/u4.test.mjs": "// unrelated 4\n",
  });
  git(d, ["mv", "orchestrator/bin/old.mjs", "orchestrator/bin/new.mjs"]);
  fs.writeFileSync(path.join(d, "orchestrator", "tests", "t-new.test.mjs"), "// exercises new.mjs\n");
  const o = cliJson(d, []);
  assert.ok(o.changed.includes("orchestrator/bin/new.mjs"), JSON.stringify(o.changed));
  assert.ok(o.changed.includes("orchestrator/bin/old.mjs"), JSON.stringify(o.changed));
  assert.ok(o.changed.includes("orchestrator/tests/t-new.test.mjs"), JSON.stringify(o.changed));
  assert.ok(o.files.includes("tests/t-new.test.mjs"), JSON.stringify(o.files));
  // --head given: committed part only, so the worktree changes are invisible.
  const headSha = git(d, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  const o2 = cliJson(d, ["--head", headSha]);
  assert.deepEqual(o2.changed, []);
  assert.equal(o2.mode, "none");
  assert.equal(o2.head, headSha);
});

test("--head reads the test list from the head tree, excluding disk-only tests", () => {
  const d = mkrepo({
    "orchestrator/bin/a.mjs": "export const a = 1;\n",
    "orchestrator/tests/t-a.test.mjs": '// exercises a.mjs\n',
    "orchestrator/tests/t-b.test.mjs": "// unrelated b\n",
    "orchestrator/tests/fixture.md": "# a committed non-test file\n",
  });
  git(d, ["update-ref", "refs/remotes/origin/main", "HEAD"]); // base = C1
  // commit C2 on top with a bin change
  append(d, "orchestrator/bin/a.mjs", "// touch\n");
  git(d, ["add", "-A"]);
  git(d, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "c2"]);
  const headSha = git(d, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  // disk-only test file, never committed, so it is not in the head tree
  fs.writeFileSync(path.join(d, "orchestrator", "tests", "t-extra.test.mjs"), "// disk only\n");

  const oHead = cliJson(d, ["--head", headSha]);
  assert.equal(oHead.mode, "selected");
  assert.deepEqual(oHead.files, ["tests/t-a.test.mjs"]);
  // head tree counts only committed *.test.mjs: the committed fixture.md and the disk-only
  // t-extra.test.mjs are both excluded from total and from selection.
  assert.equal(oHead.total, 2, "head tree counts only committed test.mjs files");
  assert.ok(!oHead.files.includes("tests/fixture.md"), "committed non-test file must not be selected");
  assert.ok(oHead.changed.includes("orchestrator/bin/a.mjs"), JSON.stringify(oHead.changed));

  // without --head the on-disk walk counts the disk-only test too (3 committed + disk-only)
  const oDisk = cliJson(d, []);
  assert.equal(oDisk.total, 3, "on-disk walk must count the disk-only test");
});

test("missing origin/main falls back to full with the reason", () => {
  const d = mkrepo(
    {
      "orchestrator/bin/a.mjs": "export const a = 1;\n",
      "orchestrator/tests/t-a.test.mjs": '// exercises a.mjs\n',
    },
    { originMain: false },
  );
  const o = cliJson(d, []);
  assert.equal(o.mode, "full");
  assert.deepEqual(o.files, ["tests/**/*.test.mjs"]);
  assert.ok(o.reasons.includes("base ref origin/main not found"), JSON.stringify(o.reasons));
});

test("--run executes the selection under the lock and returns its exit code", { timeout: 120_000 }, () => {
  const d = mkrepo({
    "orchestrator/bin/moda.mjs": "export const moda = 1;\n",
    "orchestrator/bin/no-window.mjs": fs.readFileSync(REAL_NOWINDOW, "utf8"),
    "orchestrator/ops/workstation/suite-lock.sh": fs.readFileSync(REAL_LOCK, "utf8"),
    "orchestrator/tests/support/run-tmp.mjs": fs.readFileSync(REAL_RUNTMP, "utf8"),
    "orchestrator/tests/support/real-home-guard.mjs": fs.readFileSync(REAL_GUARD, "utf8"),
    "orchestrator/tests/smoke.test.mjs":
      'import test from "node:test";\nimport assert from "node:assert/strict";\n' +
      'import "../bin/moda.mjs";\ntest("smoke", () => assert.equal(1, 2));\n',
  });
  append(d, "orchestrator/bin/moda.mjs", "// touch\n");

  const root = lockRoot();
  const fail = cli(d, ["--run", "--timeout", "60"], {
    timeout: 110_000,
    extraEnv: { SUITE_LOCK_ROOT: root },
  });
  assert.notEqual(fail.status, 0, `expected the failing smoke test to fail: ${fail.stderr}`);
  assert.equal(fs.existsSync(path.join(root, "held")), false, "the lock is released after --run");

  // A passing test exits 0 through the same path.
  fs.writeFileSync(
    path.join(d, "orchestrator", "tests", "smoke.test.mjs"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\n' +
      'import "../bin/moda.mjs";\nimport os from "node:os";\n' +
      'console.log("child-tmp=" + os.tmpdir());\ntest("smoke", () => assert.equal(1, 1));\n',
  );
  const pass = cli(d, ["--run", "--timeout", "60"], {
    timeout: 110_000,
    extraEnv: { SUITE_LOCK_ROOT: root, TMPDIR: d },
  });
  assert.equal(pass.status, 0, `expected exit 0: ${pass.stderr}`);
  assert.equal(fs.existsSync(path.join(root, "held")), false, "the lock is released after --run");

  // FROOD_SUITE_LOCK_HELD=1: the lock is not touched at all.
  const root2 = path.join(tmp(), "lockroot");
  const held = cli(d, ["--run", "--timeout", "60"], {
    timeout: 110_000,
    extraEnv: { SUITE_LOCK_ROOT: root2, FROOD_SUITE_LOCK_HELD: "1", TMPDIR: d },
  });
  assert.equal(held.status, 0, `expected exit 0: ${held.stderr}`);
  assert.equal(fs.existsSync(path.join(root2, "held")), false, "no lock dir created");
  assert.equal(fs.existsSync(path.join(root2, "history.jsonl")), false, "no lock history written");
  for (const { stdout } of [pass, held]) {
    const childTmp = stdout.match(/child-tmp=([^\r\n]+)/)?.[1];
    assert.ok(childTmp, stdout);
    assert.equal(path.dirname(childTmp), d);
    assert.match(path.basename(childTmp), /^orch-test-run-[a-zA-Z0-9]{6}$/);
    assert.ok(!fs.existsSync(childTmp), "private run root removed at exit");
  }
});

test("--run uses the full timeout from half the files without expanding the selection", () => {
  const d = mkrepo({
    "orchestrator/bin/no-window.mjs": fs.readFileSync(REAL_NOWINDOW, "utf8"),
    "orchestrator/tests/support/run-tmp.mjs": fs.readFileSync(REAL_RUNTMP, "utf8"),
    "orchestrator/tests/support/real-home-guard.mjs": fs.readFileSync(REAL_GUARD, "utf8"),
    "orchestrator/tests/a.test.mjs": "",
    "orchestrator/tests/b.test.mjs": "",
    "orchestrator/tests/c.test.mjs": "",
    "orchestrator/tests/d.test.mjs": "",
  });
  const run = (...args) => {
    const r = cli(d, ["--run", ...args], { extraEnv: { FROOD_SUITE_LOCK_HELD: "1" } });
    assert.equal(r.status, 0, r.stderr);
    return r.stderr;
  };

  append(d, "orchestrator/tests/a.test.mjs", "// touch\n");
  assert.match(run(), /timeout 600s \(selected mode\)/);
  append(d, "orchestrator/tests/b.test.mjs", "// touch\n");
  assert.match(run(), /timeout 1200s \(selected mode\)/);
  assert.match(run("--timeout", "45"), /timeout 45s \(selected mode\)/);
  assert.doesNotMatch(run("--json"), /affected-tests: timeout/);
  append(d, "orchestrator/tests/c.test.mjs", "// touch\n");
  assert.match(run(), /timeout 1200s \(full mode\)/);
});

test("--run reports a possible timeout, returns 124 and releases the lock", () => {
  const d = mkrepo({
    "orchestrator/bin/no-window.mjs": fs.readFileSync(REAL_NOWINDOW, "utf8"),
    "orchestrator/ops/workstation/suite-lock.sh": fs.readFileSync(REAL_LOCK, "utf8"),
    "orchestrator/tests/support/run-tmp.mjs": fs.readFileSync(REAL_RUNTMP, "utf8"),
    "orchestrator/tests/support/real-home-guard.mjs": fs.readFileSync(REAL_GUARD, "utf8"),
    "orchestrator/tests/slow.test.mjs":
      'import test from "node:test";\ntest("slow", () => new Promise(resolve => setTimeout(resolve, 5000)));\n',
  });
  append(d, "orchestrator/tests/slow.test.mjs", "// touch\n");
  const root = lockRoot();
  const bin = tmp();
  fs.writeFileSync(path.join(bin, "timeout"), `#!/bin/sh
[ "$1" = "1" ] && [ "$2" = "node" ] || exit 125
PATH="$ORIGINAL_PATH" exec timeout "$@"
`, { mode: 0o755 });
  const extraEnv = {
    SUITE_LOCK_ROOT: root,
    ORIGINAL_PATH: process.env.PATH,
    PATH: `${bin}:${process.env.PATH}`,
  };
  const args = ["--run", "--timeout", "1"];
  const r = cli(d, args, { extraEnv });
  assert.equal(r.status, 124, r.stderr);
  assert.match(r.stderr, /timeout 1s \(full mode\)/);
  const diagnostic = /affected-tests: exit 124 .*possible timeout after 1s or child exit 124/;
  assert.match(r.stderr, diagnostic);
  assert.equal(fs.existsSync(path.join(root, "held")), false);

  const held = { extraEnv: { ...extraEnv, FROOD_SUITE_LOCK_HELD: "1" } };
  const direct = cli(d, args, held);
  assert.equal(direct.status, 124, direct.stderr);
  assert.match(direct.stderr, diagnostic);

  const json = cli(d, [...args, "--json"], held);
  assert.equal(json.status, 124, json.stderr);
  assert.doesNotMatch(json.stderr, /affected-tests: exit 124/);
});

test("--json --run: JSON goes to stderr, stdout carries only the run's own output", () => {
  const d = mkrepo({
    "orchestrator/bin/no-window.mjs": fs.readFileSync(REAL_NOWINDOW, "utf8"),
    "orchestrator/ops/workstation/suite-lock.sh": fs.readFileSync(REAL_LOCK, "utf8"),
    "orchestrator/tests/support/run-tmp.mjs": fs.readFileSync(REAL_RUNTMP, "utf8"),
    "orchestrator/tests/support/real-home-guard.mjs": fs.readFileSync(REAL_GUARD, "utf8"),
    "orchestrator/bin/moda.mjs": "export const moda = 1;\n",
    "orchestrator/tests/smoke.test.mjs":
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport "../bin/moda.mjs";\ntest("smoke", () => assert.equal(1, 1));\n',
    "orchestrator/tests/other.test.mjs": "// unrelated\n",
  });
  append(d, "orchestrator/bin/moda.mjs", "// touch\n");
  const root = lockRoot();
  const r = cli(d, ["--run", "--json", "--timeout", "60"], {
    timeout: 110_000,
    extraEnv: { SUITE_LOCK_ROOT: root },
  });
  assert.equal(r.status, 0, `expected exit 0: ${r.stderr}`);
  assert.equal(fs.existsSync(path.join(root, "held")), false, "the lock is released after --run");
  const jsonLines = r.stderr.split("\n").filter((l) => l.trim().startsWith("{"));
  assert.equal(jsonLines.length, 1, `stderr must carry exactly one JSON object, got: ${jsonLines.length}`);
  const json = JSON.parse(jsonLines[0]);
  assert.equal(json.mode, "selected");
  assert.ok(Array.isArray(json.files));
  assert.ok(!r.stdout.includes(`"base"`), "stdout must not carry the JSON object");
  assert.ok(r.stdout.includes("smoke"), `stdout must carry the test run's own output, got: ${r.stdout}`);
});
