import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCK = path.join(HERE, "..", "ops", "workstation", "suite-lock.sh");
const SUITE_RUN_SH = path.join(HERE, "..", "ops", "workstation", "suite-run.sh");
const REPO_ROOT = path.join(HERE, "..", "..");
const MAKEFILE = path.join(REPO_ROOT, "Makefile");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ws-lock-"));
  CLEAN.push(d);
  return d;
}

// Runs `timeout 60 bash <scriptFile>` from `cwd`, killing the whole promise if it exceeds 65 s.
function runHolder(cwd, scriptFile) {
  return new Promise((resolve) => {
    const child = spawn("timeout", ["60", "bash", scriptFile], { cwd, encoding: "utf8" });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    const t = setTimeout(() => { child.kill("SIGKILL"); resolve({ code: -1, out: "TIMEOUT\n" + out }); }, 65000);
    child.on("close", (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

// A holder: source the lock, record times around the critical section, print one line.
// `n` = holder name; `root` = shared SUITE_LOCK_ROOT.
function holderScript(n, root) {
  return [
    "set -u",
    `source "${LOCK}"`,
    `export SUITE_LOCK_ROOT="${root}"`,
    "export SUITE_LOCK_POLL=1 SUITE_LOCK_BEAT=1 SUITE_LOCK_STALE=6 SUITE_LOCK_WAITER_STALE=5",
    "start=$(date +%s.%N)",
    `suite_lock_acquire "holder ${n}"`,
    "hs=$(date +%s.%N)",
    "sleep 0.2",
    "he=$(date +%s.%N)",
    "suite_lock_release",
    "end=$(date +%s.%N)",
    `echo "${n} $start $hs $he $end"`,
  ].join("\n");
}

function parse(out) {
  const line = out.trim().split(/\n/).find((l) => /^[AB] \d+\.\d+/.test(l));
  assert.ok(line, "holder data line not found in: " + out);
  const [, start, hs, he, end] = line.split(/\s+/).map(Number);
  return { start, hs, he, end };
}

test("two holders from different repos serialize on one box-wide lock", async () => {
  const root = tmp();

  // repoA: a git repo; repoB: not a git repo. Both share SUITE_LOCK_ROOT.
  const repoA = tmp();
  fs.mkdirSync(repoA, { recursive: true });
  const ga = spawnSync("git", ["init"], { cwd: repoA, stdio: "ignore" });
  assert.equal(ga.status, 0, "repoA is a git repo");

  const repoB = tmp();
  fs.mkdirSync(repoB, { recursive: true });

  const fa = path.join(repoA, "holderA.sh");
  const fb = path.join(repoB, "holderB.sh");
  fs.writeFileSync(fa, holderScript("A", root));
  fs.writeFileSync(fb, holderScript("B", root));

  // Run both concurrently from different cwds.
  const [ra, rb] = await Promise.all([runHolder(repoA, fa), runHolder(repoB, fb)]);
  assert.equal(ra.code, 0, "holder A exited 0: " + ra.out);
  assert.equal(rb.code, 0, "holder B exited 0: " + rb.out);

  const pa = parse(ra.out);
  const pb = parse(rb.out);
  assert.ok(pa.hs < pa.he, "holder A actually held the lock");
  assert.ok(pb.hs < pb.he, "holder B actually held the lock");

  // The two critical sections must not overlap.
  assert.ok(
    pa.he <= pb.hs || pb.he <= pa.hs,
    `critical sections overlap: A[${pa.hs},${pa.he}] B[${pb.hs},${pb.he}]`
  );
});

test("make -n test recipe sources, acquires and releases the box-wide lock", () => {
  const makefile = fs.readFileSync(MAKEFILE, "utf8");
  assert.ok(makefile.includes("orchestrator/ops/workstation/suite-lock.sh"), "recipe sources suite-lock.sh");
  assert.ok(makefile.includes("suite_lock_acquire"), "recipe acquires the lock");
  assert.ok(makefile.includes("suite_lock_release"), "recipe releases the lock");

  // SUITE_LOCK=0 must not remove the recipe text (it only skips at run time).
  const r = spawnSync("make", ["-n", "test"], {
    cwd: REPO_ROOT,
    env: spawnEnv({ SUITE_LOCK: "0" }),
    encoding: "utf8",
  });
  assert.equal(r.status, 0, "make -n test succeeded: " + r.stderr);
  const out = r.stdout;
  assert.ok(out.includes("suite-lock.sh"), "SUITE_LOCK=0 make -n test prints the source line: " + out);
  assert.ok(out.includes("suite_lock_acquire"), "SUITE_LOCK=0 make -n test prints the acquire line: " + out);
  assert.ok(out.includes("suite_lock_release"), "SUITE_LOCK=0 make -n test prints the release line: " + out);
});

// ----------------------------------------------------------- (a) Makefile test trap (ws-guard-followups)

// Poll `fn` every 50 ms up to `capMs`; throw (failing the test) past the cap.
async function pollFor(fn, capMs, what) {
  const deadline = Date.now() + capMs;
  for (;;) {
    if (fn()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function writeFake(dir, name, body) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body);
  fs.chmodSync(p, 0o755);
  return p;
}

// Child-process env for spawning make: copy process.env but delete the
// suite-launch variables, so a nested `make` is hermetic however the suite
// itself was launched. A parent `make test ORCH_NODE=1` exports ORCH_NODE=1
// to every child through MAKEFLAGS (command-line variables are inherited by
// every child make), which would otherwise make the nested make run the
// node step recursively; FROOD_SUITE_LOCK_HELD=1 would silently switch the
// recipe to its short-circuit branch.
function spawnEnv(extra = {}) {
  const env = { ...process.env };
  delete env.MAKEFLAGS;
  delete env.MFLAGS;
  delete env.MAKELEVEL;
  delete env.ORCH_NODE;
  delete env.FROOD_SUITE_LOCK_HELD;
  return { ...env, ...extra };
}

test("make test: SIGTERM to the make pid kills the pytest child and releases the lock", { timeout: 30_000 }, async () => {
  const root = tmp();
  const bin = tmp();
  const pidfile = path.join(bin, "pytest.pid");
  // The pidfile path crosses into the pytest process through suite-run.sh's
  // explicit env allowlist, so it must be FROOD_*-prefixed — an unlisted
  // variable would never reach a pytest child running inside the transient
  // unit, by design (never the whole env).
  const fake = writeFake(bin, "fake-pytest", '#!/bin/sh\necho $$ > "$FROOD_TEST_PYTEST_PIDFILE"\nexec sleep 60\n');
  const child = spawn("make", ["-C", REPO_ROOT, "test", `PYTEST=${fake}`], {
    // Pin the locked branch (see spawnEnv): the ambient suite env would
    // otherwise switch the recipe to its short-circuit branch, which never
    // creates `held`, and the poll below would time out.
    env: spawnEnv({ SUITE_LOCK_ROOT: root, SUITE_LOCK_POLL: "0.2", FROOD_TEST_PYTEST_PIDFILE: pidfile }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let fakePid = null;
  try {
    await pollFor(() => fs.existsSync(pidfile) && fs.existsSync(path.join(root, "held")), 10000, "fake pytest start and lock held");
    fakePid = Number(fs.readFileSync(pidfile, "utf8").trim());
    assert.ok(Number.isInteger(fakePid) && fakePid > 0, "the pidfile holds the fake pytest pid");
    child.kill("SIGTERM"); // the make pid only, never the fake directly
    await pollFor(() => {
      let alive = true;
      try {
        process.kill(fakePid, 0);
      } catch {
        alive = false;
      }
      return !alive && !fs.existsSync(path.join(root, "held"));
    }, 5000, "fake pytest gone and lock released within 5 s of SIGTERM");
    await pollFor(() => child.exitCode !== null || child.signalCode !== null, 5000, "make exit");
    assert.ok(child.exitCode !== null || child.signalCode !== null, "make is gone after SIGTERM");
  } finally {
    try {
      if (child.exitCode === null && child.signalCode === null && child.pid) child.kill("SIGKILL");
    } catch {}
    if (fakePid) {
      try {
        process.kill(fakePid, "SIGKILL");
      } catch {}
    }
  }
});

test("make test: a pytest that exits 0 leaves make at 0 with the lock released", { timeout: 30_000 }, () => {
  const root = tmp();
  const bin = tmp();
  const fake = writeFake(bin, "ok-pytest", "#!/bin/sh\nexit 0\n");
  const r = spawnSync("make", ["-C", REPO_ROOT, "test", `PYTEST=${fake}`], {
    // Pin the locked branch (see spawnEnv): this case asserts the lock is
    // released, which is only exercised when the recipe acquires it.
    env: spawnEnv({ SUITE_LOCK_ROOT: root, SUITE_LOCK_POLL: "0.2" }),
    encoding: "utf8",
    timeout: 25000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(root, "held")), false, "the normal path releases the lock");
});

test("make test: SIGTERM with a TERM-ignoring pytest keeps the lock until the unit stops", { timeout: 30_000 }, async () => {
  // Regression: with $$pid now the suite-run.sh wrapper, make's TERM cleanup
  // must wait out the unit stop (TimeoutStopSec 10) before releasing the
  // lock — otherwise the lock is released while the suite still runs.
  const root = tmp();
  const bin = tmp();
  const pidfile = path.join(bin, "pytest.pid");
  const fake = writeFake(bin, "stubborn-pytest", '#!/bin/sh\necho $$ > "$FROOD_TEST_PYTEST_PIDFILE"\ntrap "" TERM\nexec sleep 60\n');
  const child = spawn("make", ["-C", REPO_ROOT, "test", `PYTEST=${fake}`], {
    // Pin the locked branch (see spawnEnv): same short-circuit hazard as above.
    env: spawnEnv({ SUITE_LOCK_ROOT: root, SUITE_LOCK_POLL: "0.2", FROOD_TEST_PYTEST_PIDFILE: pidfile }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let fakePid = null;
  try {
    await pollFor(() => fs.existsSync(pidfile) && fs.existsSync(path.join(root, "held")), 10000, "stubborn pytest start and lock held");
    fakePid = Number(fs.readFileSync(pidfile, "utf8").trim());
    assert.ok(Number.isInteger(fakePid) && fakePid > 0, "the pidfile holds the stubborn pytest pid");
    child.kill("SIGTERM"); // the make pid only
    await new Promise((r) => setTimeout(r, 3000));
    assert.ok(fs.existsSync(path.join(root, "held")), "lock still held at 3 s: the unit stop is still in flight");
    await pollFor(() => {
      let alive = true;
      try {
        process.kill(fakePid, 0);
      } catch {
        alive = false;
      }
      return !alive && !fs.existsSync(path.join(root, "held"));
    }, 15000, "stubborn pytest reaped by the unit stop and the lock released");
    await pollFor(() => child.exitCode !== null || child.signalCode !== null, 5000, "make exit");
    assert.ok(child.exitCode !== null || child.signalCode !== null, "make is gone after SIGTERM");
  } finally {
    try {
      if (child.exitCode === null && child.signalCode === null && child.pid) child.kill("SIGKILL");
    } catch {}
    if (fakePid) {
      try {
        process.kill(fakePid, "SIGKILL");
      } catch {}
    }
  }
});

test("make test trap with pytest not started (pid unset): SIGTERM still exits 143 and releases the lock", { timeout: 30_000 }, async () => {
  // The race senior review caught: a signal between trap installation and
  // `pid=$!` (pytest never started). The trap block is extracted from the
  // Makefile test recipe itself (`$$` unescaped the way make unescapes it),
  // so this runs the shipped code, not a copy: a recipe reshape breaks the
  // extraction loudly instead of silently testing a stale copy.
  const recipe = fs.readFileSync(MAKEFILE, "utf8").split("\n");
  const start = recipe.findIndex((l) => /^\s*pid=;/.test(l));
  const end = recipe.findIndex((l, i) => i > start && /trap cleanup_int INT/.test(l));
  assert.ok(start >= 0 && end > start, "the Makefile test recipe initialises pid and installs TERM/INT traps");
  const trapBlock = recipe
    .slice(start, end + 1)
    .map((l) => l.replace(/^\s+/, "").replace(/\s*\\$/, "").replace(/\$\$/g, "$"))
    .join("\n");
  assert.match(trapBlock, /if \[ -n "\$pid" \]/, "the trap guards the unset pid");

  const root = tmp();
  const bin = tmp();
  const sleeperFile = path.join(bin, "sleeper.pid");
  const harness = writeFake(bin, "trap-nopid.sh", [
    "#!/bin/bash",
    `source "${LOCK}"`,
    `export SUITE_LOCK_ROOT="${root}"`,
    "export SUITE_LOCK_POLL=0.2",
    'suite_lock_acquire "trap-nopid test" || exit 1',
    trapBlock,
    `sleep 60 & echo $! > "${sleeperFile}" # heartbeat stand-in: never exits on its own`,
    "wait # bare wait: hangs forever unless the trap skips the unset pid",
    "",
  ].join("\n"));
  const child = spawn("bash", [harness], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
  let sleeper = null;
  try {
    await pollFor(
      () => fs.existsSync(path.join(root, "held")) && fs.existsSync(sleeperFile),
      10000,
      "lock held with pytest never started",
    );
    sleeper = Number(fs.readFileSync(sleeperFile, "utf8").trim());
    assert.ok(Number.isInteger(sleeper) && sleeper > 0, "the sleeper pid was recorded");
    child.kill("SIGTERM"); // the harness shell only
    await pollFor(() => child.exitCode !== null || child.signalCode !== null, 5000, "trap exit within 5 s of SIGTERM");
    assert.equal(child.exitCode, 143, "the TERM trap exits 143 with pid unset");
    assert.equal(fs.existsSync(path.join(root, "held")), false, "the lock is released");
  } finally {
    try {
      if (child.exitCode === null && child.signalCode === null && child.pid) child.kill("SIGKILL");
    } catch {}
    if (sleeper) {
      try {
        process.kill(sleeper, "SIGKILL");
      } catch {}
    }
  }
});

// ----------------------------------------------------------- suite-lock-home-guard

// Runs `timeout <sec> bash <scriptFile>` with the given env; captures stdout+stderr.
// The external `timeout` bounds every run so a hung acquire cannot hang this suite.
function runBash(scriptFile, env, timeoutSec) {
  return spawnSync("timeout", [String(timeoutSec), "bash", scriptFile], { env, encoding: "utf8" });
}

function acquireScript(rootEnv, extra) {
  return [
    "set -u",
    `source "${LOCK}"`,
    "export SUITE_LOCK_POLL=0.2 SUITE_LOCK_BEAT=1 SUITE_LOCK_STALE=6 SUITE_LOCK_WAITER_STALE=5",
    ...(rootEnv ? [`export SUITE_LOCK_ROOT="${rootEnv}"`] : []),
    ...(extra || []),
    "suite_lock_acquire \"guard-test\" 2>&1",
    "code=$?",
    "echo ACQUIRE_CODE $code",
    "exit $code",
  ].join("\n");
}

test("HOME unset: getent passwd home becomes the lock root; lock acquired and released", () => {
  const home = tmp();
  const bin = tmp();
  writeFake(bin, "getent", `#!/bin/sh\necho "nobody:x:65534:65534:nobody:${home}:/bin/sh"\n`);

  const script = path.join(tmp(), "getent-home.sh");
  fs.writeFileSync(script, [
    "set -u",
    `source "${LOCK}"`,
    "export SUITE_LOCK_POLL=0.2 SUITE_LOCK_BEAT=1 SUITE_LOCK_STALE=6 SUITE_LOCK_WAITER_STALE=5",
    "suite_lock_acquire \"guard-test\" || { echo ACQUIRE_FAIL; exit 1; }",
    `echo "DIR ${home}/.local/state/frood-workstation/suite-lock"`,
    "[ -d \"$SUITE_LOCK_DIR/queue\" ] && echo QUEUE_OK || echo QUEUE_FAIL",
    "suite_lock_release",
    "echo RELEASED",
  ].join("\n"));
  fs.chmodSync(script, 0o755);

  const env = { ...process.env };
  delete env.HOME;
  env.PATH = `${bin}:${env.PATH ?? ""}`;

  const r = runBash(script, env, 15);
  assert.equal(r.status, 0, `expected acquire to succeed: ${r.stderr}`);
  assert.ok(
    r.stdout.includes(`DIR ${home}/.local/state/frood-workstation/suite-lock`),
    "lock root is the passwd home under /.local/state/frood-workstation/suite-lock: " + r.stdout,
  );
  assert.ok(r.stdout.includes("QUEUE_OK"), "queue dir exists while held: " + r.stdout);
  assert.ok(r.stdout.includes("RELEASED"), "release ran: " + r.stdout);
  assert.equal(
    fs.existsSync(path.join(home, ".local/state/frood-workstation/suite-lock/held")),
    false,
    "lock released: held removed",
  );
});

test("HOME unset with no passwd home: acquire fails fast with return 2 and ERROR line", () => {
  const bin = tmp();
  writeFake(bin, "getent", "#!/bin/sh\nexit 0\n"); // prints nothing -> no passwd home

  const script = path.join(tmp(), "nohome.sh");
  fs.writeFileSync(script, acquireScript(undefined));
  fs.chmodSync(script, 0o755);

  const env = { ...process.env };
  delete env.HOME;
  env.PATH = `${bin}:${env.PATH ?? ""}`;

  const start = Date.now();
  const r = runBash(script, env, 10);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 5000, `expected fail fast (<5 s), took ${elapsed} ms: ${r.stdout}`);
  assert.equal(r.status, 2, `expected status 2, got ${r.status}: ${r.stdout}`);
  assert.ok(
    r.stdout.includes("==> suite lock: ERROR: cannot place the box-wide lock"),
    "ERROR line present: " + r.stdout,
  );
  assert.ok(r.stdout.includes("ACQUIRE_CODE 2"), "propagated return 2: " + r.stdout);
});

test("unwritable SUITE_LOCK_ROOT: acquire returns 2 within 5 s, ERROR names the dir, no ticket left", () => {
  const parent = tmp();
  fs.chmodSync(parent, 0o500); // cannot create anything beneath it
  const root = path.join(parent, "lockedroot");

  const script = path.join(tmp(), "unwritable.sh");
  fs.writeFileSync(script, acquireScript(root));
  fs.chmodSync(script, 0o755);

  const env = { ...process.env };
  env.PATH = `${process.env.PATH ?? ""}`;

  const start = Date.now();
  const r = runBash(script, env, 6);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 5000, `expected fail fast (<5 s), took ${elapsed} ms: ${r.stdout}`);
  assert.equal(r.status, 2, `expected status 2, got ${r.status}: ${r.stdout}`);
  assert.ok(
    r.stdout.includes(`==> suite lock: ERROR: cannot create ${root}:`),
    "ERROR names the dir: " + r.stdout,
  );
  assert.ok(r.stdout.includes("ACQUIRE_CODE 2"), "propagated return 2: " + r.stdout);
  assert.equal(fs.existsSync(root), false, "no root dir created");
  assert.equal(fs.existsSync(path.join(root, "queue")), false, "no ticket/queue left behind");
  fs.chmodSync(parent, 0o755); // so the tmp() cleanup can remove the dir
});

// ----------------------------------------------------------- history logging

// Bash script: source the lock, acquire+release, then dump history.jsonl.
// `what` is passed through a single-quoted LABEL var so quotes/backslashes survive.
function historyScript(root, what, extraEnv = []) {
  const safeLabel = what.replace(/'/g, "'\\''");
  return [
    "set -u",
    `source "${LOCK}"`,
    `export SUITE_LOCK_ROOT="${root}"`,
    "export SUITE_LOCK_POLL=0.2 SUITE_LOCK_BEAT=1 SUITE_LOCK_STALE=6 SUITE_LOCK_WAITER_STALE=5",
    ...extraEnv,
    `LABEL='${safeLabel}'`,
    "suite_lock_acquire \"$LABEL\" || { echo ACQUIRE_FAIL; exit 1; }",
    "suite_lock_release",
    `HIST="\${SUITE_LOCK_DIR}/history.jsonl"`,
    "[ -f \"$HIST\" ] && cat \"$HIST\" || echo NO_HISTORY",
  ].join("\n");
}

function parseHistory(out) {
  const lines = out.trim().split(/\n/).filter((l) => l.startsWith("{"));
  assert.ok(lines.length > 0, "no history lines in: " + out);
  return lines.map((l) => JSON.parse(l));
}

test("suite lock history: acquire then release writes two lines (acquire/release)", () => {
  const root = tmp();
  const script = path.join(tmp(), "hist-acquire-release.sh");
  fs.writeFileSync(script, historyScript(root, "history test"));
  fs.chmodSync(script, 0o755);
  const r = runBash(script, { ...process.env }, 15);
  assert.equal(r.status, 0, r.stderr);
  const lines = parseHistory(r.stdout);
  assert.equal(lines.length, 2, "expected 2 history lines, got " + lines.length);
  assert.equal(lines[0].event, "acquire");
  assert.equal(lines[0].what, "history test");
  assert.ok(Number.isInteger(lines[0].pid) && lines[0].pid > 0);
  assert.ok(typeof lines[0].wait_s === "number" && lines[0].wait_s >= 0);
  assert.match(lines[0].at, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);
  assert.equal(lines[1].event, "release");
  assert.equal(lines[1].what, "history test");
  assert.ok(typeof lines[1].held_s === "number" && lines[1].held_s >= 0);
  assert.equal(lines[1].outcome, "released");
  assert.equal(lines[1].pid, lines[0].pid, "same pid for acquire and release");
});

test("suite lock history: label with quote and backslash produces valid JSON", () => {
  const root = tmp();
  const script = path.join(tmp(), "hist-quote.sh");
  fs.writeFileSync(script, historyScript(root, 'say "hi" \\done\\'));
  fs.chmodSync(script, 0o755);
  const r = runBash(script, { ...process.env }, 15);
  assert.equal(r.status, 0, r.stderr);
  const lines = parseHistory(r.stdout);
  assert.ok(lines.length === 2, "expected 2 history lines");
  assert.ok(
    lines.every((l) => typeof l.what === "string" && !l.what.includes('"') && !l.what.includes("\\")),
    "quote and backslash are escaped to space: " + JSON.stringify(lines),
  );
});

test("suite lock history: file over 1 MiB rotates to .1", () => {
  const root = tmp();
  const hist = path.join(root, "history.jsonl");
  fs.mkdirSync(path.join(root, "queue"), { recursive: true });
  fs.mkdirSync(path.join(root, "held"), { recursive: true });
  fs.writeFileSync(hist, "x".repeat(1048577)); // over 1 MiB
  const script = path.join(tmp(), "hist-rotate.sh");
  fs.writeFileSync(script, historyScript(root, "rotate test"));
  fs.chmodSync(script, 0o755);
  const r = runBash(script, { ...process.env }, 15);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(hist + ".1"), "rotated .1 should exist: " + r.stdout);
  const cur = fs.readFileSync(hist, "utf8").trim().split(/\n/).filter(Boolean);
  assert.ok(cur.length > 0, "current history should have the new line");
});

test("suite lock history: SUITE_LOCK=0 writes a skip line", () => {
  const root = tmp();
  const script = path.join(tmp(), "hist-skip.sh");
  fs.writeFileSync(
    script,
    [
      "set -u",
      `source "${LOCK}"`,
      `export SUITE_LOCK_ROOT="${root}"`,
      "export SUITE_LOCK_POLL=0.2 SUITE_LOCK_BEAT=1 SUITE_LOCK_STALE=6 SUITE_LOCK_WAITER_STALE=5",
      "export SUITE_LOCK=0",
      `suite_lock_acquire "skip test" || { echo ACQUIRE_FAIL; exit 1; }`,
      `HIST="\${SUITE_LOCK_DIR}/history.jsonl"`,
      "[ -f \"$HIST\" ] && cat \"$HIST\" || echo NO_HISTORY",
    ].join("\n"),
  );
  fs.chmodSync(script, 0o755);
  const r = runBash(script, { ...process.env }, 15);
  assert.equal(r.status, 0, r.stderr);
  const lines = parseHistory(r.stdout);
  assert.ok(lines.some((l) => l.event === "skip"), "expected a skip line: " + JSON.stringify(lines));
  const skip = lines.find((l) => l.event === "skip");
  assert.equal(skip.what, "skip test");
});

test("suite lock history: label with tab and newline still yields valid JSON lines", () => {
  const root = tmp();
  const script = path.join(tmp(), "hist-ctrl.sh");
  fs.writeFileSync(
    script,
    [
      "set -u",
      `source "${LOCK}"`,
      `export SUITE_LOCK_ROOT="${root}"`,
      "export SUITE_LOCK_POLL=0.2 SUITE_LOCK_BEAT=1 SUITE_LOCK_STALE=6 SUITE_LOCK_WAITER_STALE=5",
      "LABEL=$'label\\twith\\ttab\\nand newline'",
      "suite_lock_acquire \"$LABEL\" || { echo ACQUIRE_FAIL; exit 1; }",
      "suite_lock_release",
      `HIST="\${SUITE_LOCK_DIR}/history.jsonl"`,
      "[ -f \"$HIST\" ] && cat \"$HIST\" || echo NO_HISTORY",
    ].join("\n"),
  );
  fs.chmodSync(script, 0o755);
  const r = runBash(script, { ...process.env }, 15);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split(/\n/).filter((l) => l.startsWith("{"));
  assert.ok(lines.length === 2, "expected 2 JSON lines: " + r.stdout);
  for (const l of lines) {
    const parsed = JSON.parse(l);
    assert.ok(typeof parsed.what === "string", "what is a string");
    assert.ok(!parsed.what.includes("\t"), "tab escaped: " + JSON.stringify(parsed.what));
    assert.ok(!parsed.what.includes("\n"), "newline escaped: " + JSON.stringify(parsed.what));
  }
});

test("suite lock history: empty stderr when history.jsonl is a directory", () => {
  const root = tmp();
  // Make history.jsonl a directory so the append must fail silently
  fs.mkdirSync(path.join(root, "history.jsonl"), { recursive: true });
  fs.mkdirSync(path.join(root, "queue"), { recursive: true });
  fs.mkdirSync(path.join(root, "held"), { recursive: true });
  const script = path.join(tmp(), "hist-dir-stderr.sh");
  fs.writeFileSync(
    script,
    [
      "set -u",
      `source "${LOCK}"`,
      `export SUITE_LOCK_ROOT="${root}"`,
      "export SUITE_LOCK_POLL=0.2 SUITE_LOCK_BEAT=1 SUITE_LOCK_STALE=6 SUITE_LOCK_WAITER_STALE=5",
      `suite_lock_acquire "dir test" || { echo ACQUIRE_FAIL; exit 1; }`,
      "suite_lock_release",
      "echo DONE",
    ].join("\n"),
  );
  fs.chmodSync(script, 0o755);
  const r = runBash(script, { ...process.env }, 15);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("DONE"), "release completed");
  assert.equal(r.stderr.trim(), "", "stderr must be empty: " + r.stderr);
});

test("suite lock history: SUITE_LOCK=0 with missing root writes skip silently (empty stderr)", () => {
  const root = tmp(); // does not exist yet
  const script = path.join(tmp(), "hist-skip-stderr.sh");
  fs.writeFileSync(
    script,
    [
      "set -u",
      `source "${LOCK}"`,
      `export SUITE_LOCK_ROOT="${root}"`,
      "export SUITE_LOCK_POLL=0.2 SUITE_LOCK_BEAT=1 SUITE_LOCK_STALE=6 SUITE_LOCK_WAITER_STALE=5",
      "export SUITE_LOCK=0",
      `suite_lock_acquire "skip missing root" || { echo ACQUIRE_FAIL; exit 1; }`,
      `HIST="\${SUITE_LOCK_DIR}/history.jsonl"`,
      "[ -f \"$HIST\" ] && cat \"$HIST\" || echo NO_HISTORY",
      "echo DONE",
    ].join("\n"),
  );
  fs.chmodSync(script, 0o755);
  const r = runBash(script, { ...process.env }, 15);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr.trim(), "", "stderr must be empty on skip: " + r.stderr);
  const lines = r.stdout.trim().split(/\n/).filter((l) => l.startsWith("{"));
  assert.ok(lines.length >= 1, "expected at least a skip line");
  const parsed = JSON.parse(lines.find((l) => JSON.parse(l).event === "skip"));
  assert.equal(parsed.event, "skip");
});

test("suite lock release: held/ removed -> returns 0 under set -uo pipefail", () => {
  const root = tmp();
  const script = path.join(tmp(), "release-gone.sh");
  fs.writeFileSync(
    script,
    [
      "set -uo pipefail",
      `source "${LOCK}"`,
      `export SUITE_LOCK_ROOT="${root}"`,
      "export SUITE_LOCK_POLL=0.2 SUITE_LOCK_BEAT=1 SUITE_LOCK_STALE=6 SUITE_LOCK_WAITER_STALE=5",
      `suite_lock_acquire "gone test" || { echo ACQUIRE_FAIL; exit 1; }`,
      "rm -rf \"$SUITE_LOCK_DIR/held\"",
      "suite_lock_release",
      "echo RELEASE_CODE $?",
    ].join("\n"),
  );
  fs.chmodSync(script, 0o755);
  const r = runBash(script, { ...process.env }, 15);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("RELEASE_CODE 0"), "release returns 0: " + r.stdout);
});

// ----------------------------------------------------------- ORCH_NODE node-suite step (make check)

// A temp git repo whose Makefile includes the shipped one, so `make -C`
// runs the real `test` recipe with CURDIR = the temp repo (its git state
// drives the orchestrator/-changed check) while suite-lock.sh resolves via a
// symlinked copy of the shipped script.
function orchNodeRepo() {
  const d = tmp();
  const g = (args) => {
    const r = spawnSync("git", args, {
      cwd: d,
      encoding: "utf8",
      timeout: 25000,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r;
  };
  const orchOps = path.join(d, "orchestrator", "ops", "workstation");
  fs.mkdirSync(orchOps, { recursive: true });
  fs.symlinkSync(LOCK, path.join(orchOps, "suite-lock.sh"));
  fs.symlinkSync(SUITE_RUN_SH, path.join(orchOps, "suite-run.sh"));
  fs.writeFileSync(path.join(d, "orchestrator", "seed.txt"), "seed\n");
  fs.writeFileSync(path.join(d, "Makefile"), `include ${MAKEFILE}\n`);
  g(["init", "-q"]);
  g(["add", "-A"]);
  g(["commit", "-qm", "init"]);
  g(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return d;
}

function writeOrchFakes(bin) {
  // The exit code crosses into the pytest child through suite-run.sh's
  // explicit env allowlist, so it is FROOD_TEST_*-prefixed like the pidfile
  // fakes above; the node-step fakes stay AFF_* (that step is not wrapped).
  const fakePytest = writeFake(bin, "fake-pytest", '#!/bin/sh\nexit ${FROOD_TEST_PYTEST_EXIT:-0}\n');
  const fakeNode = writeFake(
    bin,
    "fake-node",
    '#!/bin/sh\necho ran >> "$AFF_MARKER"\nexit ${AFF_NODE_EXIT:-0}\n',
  );
  return { fakePytest, fakeNode };
}

function runMakeTest(dir, { pytestExit = "0", nodeExit = "0", held = false, cmdlineOrchNode = true } = {}) {
  const root = tmp();
  const bin = tmp();
  const marker = path.join(bin, "marker");
  const { fakePytest, fakeNode } = writeOrchFakes(bin);
  const args = ["-C", dir, "test", `PYTEST=${fakePytest}`, `ORCH_NODE_CMD=${fakeNode}`];
  // ORCH_NODE travels on the command line in the real gate (`make test
  // ORCH_NODE=1`); the regression case below omits it to prove a leaked env
  // alone cannot switch the node step on.
  if (cmdlineOrchNode) args.push("ORCH_NODE=1");
  const r = spawnSync("make", args, {
    env: spawnEnv({
      SUITE_LOCK_ROOT: root,
      SUITE_LOCK_POLL: "0.2",
      FROOD_TEST_PYTEST_EXIT: pytestExit,
      AFF_NODE_EXIT: nodeExit,
      AFF_MARKER: marker,
      // The held case exercises the short-circuit branch; the rest exercise
      // the locked branch. Absent means the locked branch (the recipe
      // defaults an unset FROOD_SUITE_LOCK_HELD to 0).
      ...(held ? { FROOD_SUITE_LOCK_HELD: "1" } : {}),
    }),
    encoding: "utf8",
    timeout: 55000,
  });
  return { r, root, marker };
}

test("make test ORCH_NODE=1 with orchestrator/ unchanged prints the node suite skipped", { timeout: 60_000 }, () => {
  const dir = orchNodeRepo();
  const { r, marker } = runMakeTest(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    r.stdout.includes("make check: orchestrator/ unchanged vs origin/main, node suite skipped"),
    "skipped line: " + r.stdout + r.stderr,
  );
  assert.equal(fs.existsSync(marker), false, "the node step did not run");
});

test("make test ORCH_NODE=1 with orchestrator/ changed runs ORCH_NODE_CMD and exits with its code", { timeout: 60_000 }, () => {
  const dir = orchNodeRepo();
  fs.writeFileSync(path.join(dir, "orchestrator", "changed.txt"), "new\n");
  const first = runMakeTest(dir);
  assert.equal(first.r.status, 0, first.r.stderr);
  assert.ok(
    first.r.stdout.includes("make check: orchestrator/ changed vs origin/main, running the orchestrator node suite"),
    "running line: " + first.r.stdout + first.r.stderr,
  );
  assert.ok(fs.existsSync(first.marker), "the node step ran");
  const second = runMakeTest(dir, { nodeExit: "3" });
  // make maps a failing recipe to exit 2 but quotes the recipe's own code:
  // `exit 3` in the recipe proves the node step's code propagates.
  assert.equal(second.r.status, 2, "make reports the failing recipe: " + second.r.stderr);
  assert.ok(second.r.stderr.includes("Error 3"), "the recipe exited 3: " + second.r.stderr);
  assert.ok(fs.existsSync(second.marker), "the node step ran");
});

test("make test ORCH_NODE=1 with a failing pytest skips the node step", { timeout: 60_000 }, () => {
  const dir = orchNodeRepo();
  fs.writeFileSync(path.join(dir, "orchestrator", "changed.txt"), "new\n");
  const { r, marker } = runMakeTest(dir, { pytestExit: "1" });
  // A failing recipe exits 1, which make reports as exit 2.
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes("Error 1"), "the recipe exited 1: " + r.stderr);
  assert.equal(fs.existsSync(marker), false, "a pytest failure skips the node step");
  assert.ok(!r.stdout.includes("running the orchestrator node suite"), "no running line: " + r.stdout);
});

test("make test ORCH_NODE=1 under FROOD_SUITE_LOCK_HELD=1 with orchestrator/ unchanged skips the node step", { timeout: 60_000 }, () => {
  const dir = orchNodeRepo();
  const { r, marker } = runMakeTest(dir, { held: true });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    r.stdout.includes("make check: orchestrator/ unchanged vs origin/main, node suite skipped"),
    "skipped line: " + r.stdout + r.stderr,
  );
  assert.equal(fs.existsSync(marker), false, "the node step did not run");
});

test("nested make test with ORCH_NODE=1 leaked via MAKEFLAGS does not run the node step", { timeout: 60_000 }, () => {
  // Mirrors the pre-fix `make check` suite env: a command-line variable
  // travels in MAKEFLAGS to every child make, and the suite ran under
  // FROOD_SUITE_LOCK_HELD=1, so the nested make used to run the full node
  // suite recursively. The child env is sanitised, so without ORCH_NODE on
  // the command line the nested make must behave as ORCH_NODE=0 even though
  // the repo is changed.
  const saved = {
    MAKEFLAGS: process.env.MAKEFLAGS,
    MAKELEVEL: process.env.MAKELEVEL,
    FROOD_SUITE_LOCK_HELD: process.env.FROOD_SUITE_LOCK_HELD,
  };
  process.env.MAKEFLAGS = "ORCH_NODE=1";
  process.env.MAKELEVEL = "1";
  process.env.FROOD_SUITE_LOCK_HELD = "1";
  try {
    const dir = orchNodeRepo();
    fs.writeFileSync(path.join(dir, "orchestrator", "changed.txt"), "new\n");
    const { r, marker } = runMakeTest(dir, { cmdlineOrchNode: false });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(marker), false, "the leaked ORCH_NODE=1 must not run the node step");
    assert.ok(!r.stdout.includes("running the orchestrator node suite"), "no running line: " + r.stdout);
    assert.ok(!r.stdout.includes("node suite skipped"), "no skipped line either (ORCH_NODE=0): " + r.stdout);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
