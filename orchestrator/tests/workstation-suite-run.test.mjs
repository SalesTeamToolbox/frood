import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUITE_RUN = path.join(HERE, "..", "ops", "workstation", "suite-run.sh");
const REPO_ROOT = path.join(HERE, "..", "..");

// Units this file started, by exact name: the after hook stops each one.
// (Only processes and units this run started are ever touched: no pkill,
// no pattern kills.)
const CLEAN_UNITS = new Set();
const CLEAN_DIRS = [];
after(() => {
  for (const d of CLEAN_DIRS) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
  for (const u of CLEAN_UNITS) {
    // Stop first in case the unit is still running, then reset-failed: a
    // failed transient unit is only unloaded once its failed state clears
    // (CollectMode=inactive does not sweep it promptly on its own).
    spawnSync("/usr/bin/timeout", ["10", "systemctl", "--user", "stop", u], { timeout: 15000 });
    spawnSync("/usr/bin/timeout", ["10", "systemctl", "--user", "reset-failed", u], { timeout: 15000 });
  }
});

function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  CLEAN_DIRS.push(d);
  return d;
}

function trackUnitFromStderr(stderr) {
  // Newer systemd prints "Running as unit: <name>; invocation ID: …".
  const m = String(stderr).match(/Running as unit: ([A-Za-z0-9:_.-]+\.service)/);
  if (m) CLEAN_UNITS.add(m[1]);
  return m ? m[1] : null;
}

// Same probe as the script: a systemd-run binary plus a reachable user bus,
// each bounded. Tests that need a live unit skip with a reason otherwise.
function probeSystemd() {
  try {
    const a = spawnSync("/bin/bash", ["-c", "command -v systemd-run >/dev/null"], { timeout: 10000 });
    if (a.status !== 0) return false;
    const b = spawnSync("/usr/bin/timeout", ["5", "systemctl", "--user", "show-environment"], {
      timeout: 10000,
      stdio: "ignore",
    });
    return b.status === 0;
  } catch {
    return false;
  }
}
const HAS_SYSTEMD = probeSystemd();
const NEED_SYSTEMD = HAS_SYSTEMD ? {} : { skip: "no working systemd-run --user on this box (same probe as suite-run.sh)" };

// Run the script, capturing stdout/stderr with a bounded watchdog. The child
// is this run's own process: on timeout it alone is SIGKILLed.
function runSuiteRun(args, { env = {}, cwd = os.tmpdir(), timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", [SUITE_RUN, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const t = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      resolve({ code: -1, signal: "SIGKILL", stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(t);
      resolve({ code, signal, stdout, stderr, timedOut: false });
    });
  });
}

function unitGone(name, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = spawnSync("/usr/bin/timeout", ["5", "systemctl", "--user", "list-units", "--all", `${name}*`], {
      encoding: "utf8",
      timeout: 10000,
    });
    if (r.status === 0 && (r.stdout || "").includes("0 loaded units listed")) return true;
    if (Date.now() > deadline) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

test("exit code, stdout and stderr reach the caller; the unit is gone after", NEED_SYSTEMD, async () => {
  const r = await runSuiteRun(["--name", "test-exit", "--", "bash", "-c", "echo out; echo err >&2; exit 3"]);
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 3);
  assert.equal(r.stdout, "out\n");
  assert.ok(r.stdout.includes("out"), "stdout reaches the caller");
  assert.ok(r.stderr.includes("err\n"), "stderr reaches the caller");
  const unit = trackUnitFromStderr(r.stderr);
  assert.ok(unit && unit.startsWith("frood-suite-test-"), `unit uses the frood-suite-test- prefix: ${unit}`);
  assert.ok(unitGone(unit), `unit is gone afterwards: ${unit}`);
});

test("env allowlist: TMPDIR and FROOD_*/SUITE_LOCK* cross, nothing else does", NEED_SYSTEMD, () => {
  return (async () => {
    const markerDir = tmp("ws-sr-env-");
    const r = await runSuiteRun(["--name", "test-env", "--", "/usr/bin/env"], {
      env: {
        FROOD_SUITE_LOCK_HELD: "1",
        FROOD_SR_MARKER: "marker-1",
        SUITE_LOCK_ROOT: "/tmp/sr-marker",
        TMPDIR: markerDir,
        SUITE_RUN_SR_SECRET: "must-not-pass",
      },
    });
    assert.equal(r.timedOut, false);
    assert.equal(r.code, 0);
    trackUnitFromStderr(r.stderr);
    assert.match(r.stdout, /^TMPDIR=/m);
    assert.ok(r.stdout.includes(`TMPDIR=${markerDir}\n`), "the caller's TMPDIR crosses");
    assert.ok(r.stdout.includes("FROOD_SUITE_LOCK_HELD=1\n"), "FROOD_* crosses");
    assert.ok(r.stdout.includes("FROOD_SR_MARKER=marker-1\n"), "FROOD_* crosses");
    assert.ok(r.stdout.includes("SUITE_LOCK_ROOT=/tmp/sr-marker\n"), "SUITE_LOCK* crosses");
    assert.ok(!r.stdout.includes("SUITE_RUN_SR_SECRET"), "unlisted variables never cross");
  })();
});

test("relative argv[0] resolves before launch (.venv python from the repo root)", NEED_SYSTEMD, async () => {
  // aiofiles proves the venv context survived: resolving the .venv symlink
  // itself (realpath without -s) would run the bare system interpreter and
  // fail this import.
  const r = await runSuiteRun(["--name", "test-rel", "--", ".venv/bin/python", "-c", "import aiofiles; print('rel-ok')"], {
    cwd: REPO_ROOT,
  });
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("rel-ok"), "relative interpreter resolved with its venv and ran");
  trackUnitFromStderr(r.stderr);
});

test("MemoryHigh is 5/6 of --memory-max on the live unit", NEED_SYSTEMD, async () => {
  const child = spawn("/bin/bash", [SUITE_RUN, "--name", "test-mem", "--memory-max", "256M", "--", "sleep", "30"], {
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stdout.resume();
  child.stderr.on("data", (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  try {
    let unit = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      unit = trackUnitFromStderr(stderr);
      if (unit) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(unit, "saw the Running as unit line");
    const max = 256 * 1024 * 1024;
    const high = Math.floor((max * 5) / 6);
    let props = "";
    const pdeadline = Date.now() + 15000;
    for (;;) {
      const r = spawnSync("/usr/bin/timeout", ["5", "systemctl", "--user", "show", "-p", "MemoryMax,MemoryHigh", unit], {
        encoding: "utf8",
        timeout: 10000,
      });
      props = r.stdout || "";
      if (props.includes(`MemoryMax=${max}`)) break;
      if (Date.now() > pdeadline) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(props.includes(`MemoryMax=${max}`), `MemoryMax=${max}: ${props}`);
    assert.ok(props.includes(`MemoryHigh=${high}`), `MemoryHigh=${high} (5/6 of max): ${props}`);
    child.kill("SIGTERM"); // our own child: TERM must stop the unit, caller exits 143
    const code = await exited;
    assert.equal(code, 143, `TERM to the caller exits 143, got ${code}`);
    assert.ok(unitGone(unit), "the unit is gone after TERM");
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    await exited;
  }
});

test("a stop that fails while the unit registers is retried until the unit dies", NEED_SYSTEMD, async () => {
  // Senior note 2: the first `systemctl stop` calls fail (unit not yet
  // registered); the trap must retry instead of releasing the caller while
  // the suite runs. With the old single-stop code the script would block in
  // `wait` until the sleep ended.
  const fakebin = tmp("ws-sr-flaky-");
  fs.writeFileSync(path.join(fakebin, "count"), "0");
  fs.writeFileSync(path.join(fakebin, "systemctl"), [
    "#!/bin/bash",
    'if [ "$2" = "stop" ]; then',
    '  n=$(cat "$FAKEBIN/count" 2>/dev/null || echo 0)',
    '  echo $((n + 1)) > "$FAKEBIN/count"',
    '  if [ "$n" -lt 2 ]; then echo "fake: unit not loaded" >&2; exit 1; fi',
    "fi",
    'exec /usr/bin/systemctl "$@"',
    "",
  ].join("\n"), { mode: 0o755 });
  const child = spawn("/bin/bash", [SUITE_RUN, "--name", "test-retry", "--", "sleep", "30"], {
    env: { ...process.env, PATH: `${fakebin}:/usr/bin:/bin`, FAKEBIN: fakebin },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stdout.resume();
  child.stderr.on("data", (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  try {
    let unit = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      unit = trackUnitFromStderr(stderr);
      if (unit) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(unit, "saw the Running as unit line");
    child.kill("SIGTERM"); // our own child
    const code = await exited;
    assert.equal(code, 143, `caller exits 143, got ${code}`);
    assert.ok(unitGone(unit), "the unit is gone after the retried stop");
    const stops = Number(fs.readFileSync(path.join(fakebin, "count"), "utf8").trim());
    assert.ok(stops >= 3, `stop was retried (count=${stops})`);
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    await exited;
  }
});

test("TERM stops a stubborn (TERM-ignoring) unit and the caller exits 143", NEED_SYSTEMD, async () => {
  const t0 = Date.now();
  const child = spawn("/bin/bash", [SUITE_RUN, "--name", "test-stub", "--", "bash", "-c", 'trap "" TERM; sleep 60'], {
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stdout.resume();
  child.stderr.on("data", (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  try {
    let unit = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      unit = trackUnitFromStderr(stderr);
      if (unit) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(unit, "saw the Running as unit line");
    child.kill("SIGTERM"); // our own child
    const code = await exited;
    const elapsed = Date.now() - t0;
    assert.equal(code, 143, `caller exits 143, got ${code}`);
    assert.ok(unitGone(unit, 5000), "the unit is gone (TimeoutStopSec SIGKILL backstop)");
    assert.ok(elapsed < 30000, `bounded stop, took ${elapsed} ms`);
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    await exited;
  }
});

// The script's oom-kill branch (ERROR line + exit 137) against a reproduced
// systemd-run result. A REAL memcg oom-kill is unreachable in test time WITH
// the mandated MemoryHigh=5/6 throttle: on this 62G-swap box a page-table
// allocation that oom-kills in 0.5 s without High grinds for 5+ minutes with
// High and then completes (throttle equilibrium keeps usage under max), while
// a plain bytearray just swaps. So the fake replays byte-for-byte the stderr
// a real oom-killed unit produces (captured from a live run), and the next
// test proves the kernel half of the fixture is real.
test("oom-kill result maps to ERROR + exit 137 (reproduced systemd-run result)", async () => {
  const fakebin = tmp("ws-sr-fake-");
  const fakesr = path.join(fakebin, "systemd-run");
  fs.writeFileSync(
    fakesr,
    [
      "#!/bin/bash",
      "# Fake systemd-run: replays the exact stderr of a real oom-killed unit.",
      'unit=""',
      'for a in "$@"; do case "$a" in --unit=*) unit="${a#--unit=}";; esac; done',
      'echo "Running as unit: $unit" >&2',
      'echo "          Finished with result: oom-kill" >&2',
      'echo "Main processes terminated with: code=killed, status=9/KILL" >&2',
      'echo "               Service runtime: 541ms" >&2',
      'echo "             CPU time consumed: 521ms" >&2',
      'echo "                   Memory peak: 64M (swap: 57.9M)" >&2',
      "exit 1",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(fakebin, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const r = await runSuiteRun(
    ["--name", "test-oom", "--memory-max", "64M", "--", "python3", "-c", "import mmap"],
    { env: { PATH: `${fakebin}:/usr/bin:/bin` }, timeoutMs: 30000 },
  );
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 137);
  assert.match(r.stderr, /ERROR: suite unit hit MemoryMax=64M/);
});

// Sanity for the fixture above: without the High throttle the same allocation
// pattern really does oom-kill (Result=oom-kill) in about a second.
test("real memcg oom-kill without the High throttle reports Result=oom-kill", NEED_SYSTEMD, async () => {
  const alloc = "import mmap; m=mmap.mmap(-1,64*1024**3); [m.__setitem__(o,1) for o in range(0,64*1024**3,2*1024**2)]";
  const unit = `frood-suite-test-realoom-${process.pid}`;
  CLEAN_UNITS.add(`${unit}.service`);
  const r = spawnSync("/usr/bin/timeout", [
    "60", "systemd-run", "--user", `--unit=${unit}`, "--wait", "--pipe", "--quiet",
    "-p", "MemoryMax=64M", "--working-directory=" + os.tmpdir(),
    "/usr/bin/env", "python3", "-c", alloc,
  ], { encoding: "utf8", timeout: 90000 });
  const show = spawnSync("/usr/bin/timeout", ["5", "systemctl", "--user", "show", "-p", "Result", `${unit}.service`], {
    encoding: "utf8",
    timeout: 10000,
  });
  spawnSync("/usr/bin/timeout", ["10", "systemctl", "--user", "reset-failed", `${unit}.service`], { timeout: 15000 });
  assert.match(show.stdout || "", /Result=oom-kill/, `kernel oom-kill is real: ${(show.stdout || "").trim()} rc=${r.status}`);
});

test("missing systemd-run runs directly with one WARN", async () => {
  const empty = tmp("ws-sr-empty-");
  const r = await runSuiteRun(["--name", "test-fb", "--", "/usr/bin/printenv", "FROOD_SR_FB"], {
    env: { PATH: empty, FROOD_SR_FB: "fb-1" },
  });
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "fb-1\n");
  assert.equal(r.stderr.trim(), "WARN: suite-run: systemd-run not found, running directly");
});

test("unreachable user bus runs directly with one WARN", async () => {
  const fakebin = tmp("ws-sr-nobus-");
  fs.writeFileSync(path.join(fakebin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const r = await runSuiteRun(["--name", "test-fb", "--", "/usr/bin/printenv", "FROOD_SR_FB2"], {
    env: { PATH: `${fakebin}:/usr/bin:/bin`, FROOD_SR_FB2: "fb-2" },
  });
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "fb-2\n");
  assert.equal(r.stderr.trim(), "WARN: suite-run: no systemd user bus, running directly");
});

test("SUITE_RUN=0 runs directly with no WARN", async () => {
  const empty = tmp("ws-sr-empty-");
  const r = await runSuiteRun(["--name", "test-fb", "--", "/usr/bin/printenv", "FROOD_SR_FB3"], {
    env: { PATH: empty, SUITE_RUN: "0", FROOD_SR_FB3: "fb-3" },
  });
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "fb-3\n");
  assert.equal(r.stderr, "", "no WARN with SUITE_RUN=0");
});

test("an option missing its value exits 2 without hanging", async () => {
  for (const args of [["--name"], ["--memory-max"]]) {
    const r = await runSuiteRun(args, { timeoutMs: 15000 });
    assert.equal(r.timedOut, false, `${args} must not hang`);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /usage/);
  }
});

test("a shell builtin runs directly with one WARN", NEED_SYSTEMD, async () => {
  const r = await runSuiteRun(["--name", "test-bi", "--", "echo", "hi"]);
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "hi\n");
  assert.match(r.stderr, /WARN: suite-run: .*running directly/);
});
