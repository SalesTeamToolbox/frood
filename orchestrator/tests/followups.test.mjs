import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseFollowups, markFollowups } from "../bin/followups.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const BIN = path.join(REPO, "bin", "followups.mjs");

// Temp dir per test; plan files are written inside it.
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "fu-"));
}
function writePlan(h, text) {
  const p = path.join(h, "plan.md");
  fs.writeFileSync(p, text, "utf8");
  return p;
}
// Every child process a test starts has a timeout; nothing is left behind.
function run(...args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: 10000 });
}

// ------------------------------------------------------------------ parseFollowups (pure)

const FIXTURE_STAR = `# plan

## Handoff

- Done: M1 shipped 2026-11-28
- Next: M2 cutover
- **Follow-ups:**
  - fix the widget
  - update the docs → ticket gw-t5
  - review the thing → deferred: needs owner
- Next: M3
`;

test("parseFollowups: **Follow-ups:** list with single-line bullets, ticketed and deferred markers", () => {
  const { items, warnings } = parseFollowups(FIXTURE_STAR);
  assert.equal(items.length, 3);
  assert.equal(items[0].n, 1);
  assert.equal(items[0].state, "open");
  assert.equal(items[0].text, "fix the widget");
  assert.deepEqual(items[0].ids, []);
  assert.equal(items[0].reason, null);
  assert.equal(items[1].n, 2);
  assert.equal(items[1].state, "ticketed");
  assert.deepEqual(items[1].ids, ["gw-t5"]);
  assert.equal(items[2].n, 3);
  assert.equal(items[2].state, "deferred");
  assert.equal(items[2].reason, "needs owner");
  assert.deepEqual(warnings, []);
});

const FIXTURE_WRAPPED = `# plan

## Handoff

- Done: M1 shipped
- Next: M2
- **Follow-ups:**
  - Scanner: pass --repo from the visibility check to the writes; clamp SECURITY_SCAN_INTERVAL; isolate
    test_frood_wires_settings, which loads the real .env. → ticket scanner-followups
  - fix the widget
- Next: M3
`;

test("parseFollowups: wrapped bullet continuation lines join into the item text", () => {
  const { items, warnings } = parseFollowups(FIXTURE_WRAPPED);
  assert.equal(items.length, 2);
  assert.equal(items[0].n, 1);
  assert.equal(items[0].state, "ticketed");
  assert.deepEqual(items[0].ids, ["scanner-followups"]);
  assert.match(items[0].text, /Scanner: pass --repo.*isolate test_frood_wires_settings, which loads the real \.env\./);
  assert.equal(items[0].text, "Scanner: pass --repo from the visibility check to the writes; clamp SECURITY_SCAN_INTERVAL; isolate test_frood_wires_settings, which loads the real .env. → ticket scanner-followups");
  assert.equal(items[1].n, 2);
  assert.equal(items[1].state, "open");
  assert.equal(items[1].text, "fix the widget");
  assert.deepEqual(warnings, []);
});

const FIXTURE_INLINE = `# plan

## Handoff

- Done: nothing
Follow-ups (plan M5): (1) check the rogue route → ticket gw-t6

## Other
- Next: start
`;

test("parseFollowups: inline Follow-ups (…): item with trailing marker", () => {
  const { items, warnings } = parseFollowups(FIXTURE_INLINE);
  assert.equal(items.length, 1);
  assert.equal(items[0].n, 1);
  assert.equal(items[0].state, "ticketed");
  assert.deepEqual(items[0].ids, ["gw-t6"]);
  assert.equal(items[0].text, "(1) check the rogue route → ticket gw-t6");
  assert.deepEqual(warnings, []);
});


const FIXTURE_HEADING = `# plan

## Handoff

- Done: nothing
### Follow-ups
- one
- two → ticket x-1
`;

test("parseFollowups: ### Follow-ups heading owns a list", () => {
  const { items } = parseFollowups(FIXTURE_HEADING);
  assert.equal(items.length, 2);
  assert.equal(items[0].header, "### Follow-ups");
  assert.equal(items[0].text, "one");
  assert.equal(items[0].state, "open");
  assert.equal(items[1].text, "two → ticket x-1");
  assert.equal(items[1].state, "ticketed");
  assert.deepEqual(items[1].ids, ["x-1"]);
});

const FIXTURE_MIXED = `# plan

## Handoff

- Follow-ups:
  - alpha → tickets a-1, b-2
  - beta -> ticket c-3
  - gamma → deferred: later
`;

test("parseFollowups: mixed → tickets / -> ticket → deferred markers", () => {
  const { items } = parseFollowups(FIXTURE_MIXED);
  assert.equal(items.length, 3);
  assert.equal(items[0].state, "ticketed");
  assert.deepEqual(items[0].ids, ["a-1", "b-2"]);
  assert.equal(items[1].state, "ticketed");
  assert.deepEqual(items[1].ids, ["c-3"]);
  assert.equal(items[2].state, "deferred");
  assert.equal(items[2].reason, "later");
});

const FIXTURE_NOLIST = `# plan

## Handoff

- Done: nothing
- Next: start
`;

test("parseFollowups: Handoff with no follow-ups list ⇒ items []", () => {
  const { items } = parseFollowups(FIXTURE_NOLIST);
  assert.deepEqual(items, []);
});

const FIXTURE_NOHANDOFF = `# plan

- Done: nothing
- Next: start
`;

test("parseFollowups: no Handoff section ⇒ items []", () => {
  const { items } = parseFollowups(FIXTURE_NOHANDOFF);
  assert.deepEqual(items, []);
});

const FIXTURE_WARN = `# plan

## Handoff

Next: … Follow-ups: see report
- Done: nothing
`;

test("parseFollowups: Next: … Follow-ups: … is a warning only, never an item", () => {
  const { items, warnings } = parseFollowups(FIXTURE_WARN);
  assert.deepEqual(items, []);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].text, "Next: … Follow-ups: see report");
  assert.ok(typeof warnings[0].line === "number");
});

const FIXTURE_3P_GATEWAY = `# Plan — desktop-3p-gateway → terminal Claude Code on Go / Nvidia through a Frood gateway

## Handoff (current — 2026-11-28 06:15, session 1558a505) — STREAM DONE

- Done: T5 shipped (all four items), main pushed at 98ac55c9
- Next: T1 gateway core

**New follow-ups from T5** (all on the board 2026-11-28; process for this: ticket followups-to-board):
- /llm/chat/completions, /llm/v1/chat/completions and the embeddings routes still spend provider keys without auth; /llm/config advertises auth_type: none and /api/cli-setup/wire may wire clients to them — needs its own caller check. → ticket gw-t6-proxy-auth (shipped 37970db8)
- frood.py:452-458 catches only KeyboardInterrupt/Exception: SIGTERM stop exits 1 with a traceback (unit shows failed after a stop). → ticket gw-t5-followups
- Pitfall areas Desktop, Desktop 3P, Ops, Tests/CLI are not in .claude/hooks/context-loader.py PITFALL_AREAS, so those rows are never injected; CLAUDE.md still says pitfalls "1-124". → ticket gw-t5-followups
- Docs docs/docs/usage.md, docs/docs/api-reference.md, ROADMAP.md still describe the legacy routes as open. → ticket gw-t5-followups

**Follow-ups:**
- core/agent_manager.py:54 and providers/nvidia_api.py:32 still default to the retired (410) qwen3-coder. → ticket gw-stale-defaults
- The desk reads APPROVED as CHANGES_REQUESTED when the critic re-lists fixed [major] items (gw-t4 looped 7 rounds). → ticket desk-verdict-relist
- The board stores only the first line of a wrapped blast-radius bullet (write bullets on one line). → ticket desk-verdict-relist
- Scanner: pass --repo from the visibility check to the writes; clamp SECURITY_SCAN_INTERVAL; isolate
  test_frood_wires_settings, which loads the real .env. → ticket scanner-followups
- README/CLAUDE.md provider-switching text, frood-cc-launcher.ps1, *.bat and bin/frood.js usage are stale. → ticket gw-stale-defaults
- The global peer-mail-wake.js Stop hook keeps headless claude -p alive; set PEER_WAKE_MAX_MIN=0 for scripted runs. → ticket desk-verdict-relist
- kimi-k3[1m]: Claude Code still assumes a 1M window for some ids; check CLAUDE_CODE_MAX_CONTEXT_TOKENS takes effect. → ticket gw-stale-defaults

- Waiting: nothing
`;

test("parseFollowups: real 3p-gateway Handoff copy (11 items, all ticketed, open: 0)", () => {
  const { items, warnings } = parseFollowups(FIXTURE_3P_GATEWAY);
  assert.equal(items.length, 11, "expected 11 follow-up items");
  assert.equal(items.filter((it) => it.state === "open").length, 0, "open: 0");
  for (const it of items) assert.equal(it.state, "ticketed", `item ${it.n} should be ticketed`);
  assert.deepEqual(items[0].ids, ["gw-t6-proxy-auth"]);
  assert.deepEqual(items[1].ids, ["gw-t5-followups"]);
  assert.deepEqual(items[2].ids, ["gw-t5-followups"]);
  assert.deepEqual(items[3].ids, ["gw-t5-followups"]);
  assert.deepEqual(items[4].ids, ["gw-stale-defaults"]);
  assert.deepEqual(items[5].ids, ["desk-verdict-relist"]);
  assert.deepEqual(items[6].ids, ["desk-verdict-relist"]);
  assert.deepEqual(items[7].ids, ["scanner-followups"]);
  assert.deepEqual(items[8].ids, ["gw-stale-defaults"]);
  assert.deepEqual(items[9].ids, ["desk-verdict-relist"]);
  assert.deepEqual(items[10].ids, ["gw-stale-defaults"]);
  assert.deepEqual(warnings, []);
  // wrapped continuation: item 8 (n=8) joins two physical lines
  assert.match(items[7].text, /Scanner: pass --repo.*isolate test_frood_wires_settings, which loads the real \.env\./);
});


// ------------------------------------------------------------------ markFollowups (pure)

test("markFollowups: mark twice ⇒ one marker, other bytes unchanged", () => {
  const text = `# plan

## Handoff

- **Follow-ups:**
  - fix the widget
  - update the docs
`;
  const first = markFollowups(text, [1], " → ticket fix-1");
  assert.equal(first.results[0].action, "marked");
  const second = markFollowups(first.text, [1], " → ticket fix-1");
  assert.equal(second.results[0].action, "unchanged");
  assert.equal(second.text, first.text, "idempotent: second mark does not change the file");
  // removing the marker text must reproduce the original exactly
  const stripped = second.text.replace(/ → ticket fix-1/g, "");
  assert.equal(stripped, text);
});

test("markFollowups: CRLF and final newline preserved", () => {
  const text = `# plan\r\n\r\n## Handoff\r\n- **Follow-ups:**\r\n  - fix the widget\r\n`;
  const out = markFollowups(text, [1], " → ticket fix-1");
  assert.ok(out.text.endsWith("\r\n"), "final newline preserved");
  assert.ok(out.text.includes("\r\n  - fix the widget → ticket fix-1\r\n"), "CRLF line ending preserved");
  const stripped = out.text.replace(/ → ticket fix-1/g, "");
  assert.equal(stripped, text);
});

test("markFollowups: conflict ⇒ refused, text unchanged", () => {
  const text = `# plan

## Handoff

- **Follow-ups:**
  - fix the widget → ticket gw-t5
`;
  assert.throws(() => markFollowups(text, [1], " → ticket other"), /item 1 already ticketed/);
  // identical marker is idempotent and leaves the text unchanged
  assert.equal(markFollowups(text, [1], " → ticket gw-t5").text, text);
});

test("markFollowups: several items may share one ticket id", () => {
  const text = `# plan

## Handoff

- **Follow-ups:**
  - fix the widget
  - update the docs
`;
  const out = markFollowups(text, [1, 2], " → ticket shared-1");
  assert.equal(out.results[0].action, "marked");
  assert.equal(out.results[1].action, "marked");
  const { items } = parseFollowups(out.text);
  assert.deepEqual(items[0].ids, ["shared-1"]);
  assert.deepEqual(items[1].ids, ["shared-1"]);
});

// ------------------------------------------------------------------ CLI list

function jsonList(plan, extra = []) {
  const r = run("list", "--plan", plan, "--json", ...extra);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("CLI list --json: **Follow-ups:** shape (2026-11-28)", () => {
  const h = tmpDir();
  const plan = writePlan(h, FIXTURE_STAR);
  const o = jsonList(plan);
  assert.equal(o.open, 1);
  assert.equal(o.items.length, 3);
  assert.equal(o.items[0].state, "open");
  assert.equal(o.items[1].state, "ticketed");
  assert.deepEqual(o.items[1].ids, ["gw-t5"]);
  assert.equal(o.items[2].state, "deferred");
  assert.equal(o.items[2].reason, "needs owner");
  // missing is null when there is no board / repo
  for (const it of o.items) assert.equal(it.missing, null);
  assert.deepEqual(o.warnings, []);
});

test("CLI list --json: no Handoff and no list", () => {
  const h = tmpDir();
  const plan = writePlan(h, FIXTURE_NOLIST);
  const o = jsonList(plan);
  assert.deepEqual(o.items, []);
  assert.equal(o.open, 0);
});

test("CLI list without --json prints one line per item plus the open count", () => {
  const h = tmpDir();
  const plan = writePlan(h, FIXTURE_STAR);
  const r = run("list", "--plan", plan);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /1\. \[open\] fix the widget/);
  assert.match(r.stdout, /2\. \[ticketed\] update the docs/);
  assert.match(r.stdout, /3\. \[deferred\] review the thing/);
  assert.match(r.stdout, /1 open/);
});

test("CLI list: plan not found ⇒ exit 3", () => {
  const r = run("list", "--plan", "/no/such/plan.md");
  assert.equal(r.status, 3);
  assert.match(r.stderr, /plan file not found/);
});

test("CLI list --json prints warnings to stderr", () => {
  const h = tmpDir();
  const plan = writePlan(h, FIXTURE_WARN);
  const r = run("list", "--plan", plan); // without --json, warnings go to stderr
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /warning: line \d+: Next: … Follow-ups: see report/);
  const o = jsonList(plan);
  assert.equal(o.open, 0);
  assert.equal(o.warnings.length, 1);
});

// ------------------------------------------------------------------ CLI mark

function writeFresh(h, text = FIXTURE_STAR) {
  return writePlan(h, text);
}

test("CLI mark: appends marker, idempotent, and every other byte unchanged (sha256)", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  const orig = fs.readFileSync(plan, "utf8");
  const origSha = crypto.createHash("sha256").update(orig).digest("hex");

  const r1 = run("mark", "--plan", plan, "--item", "1", "--ticket", "fix-1");
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /marked 1:  → ticket fix-1/);
  const r2 = run("mark", "--plan", plan, "--item", "1", "--ticket", "fix-1");
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /marked 1: unchanged/);
  // one marker only
  const after = fs.readFileSync(plan, "utf8");
  assert.equal((after.match(/ → ticket fix-1/g) || []).length, 1);
  // sha256 of the file with the marker text removed equals the original
  const stripped = after.replace(/ → ticket fix-1/g, "");
  assert.equal(stripped, orig);
  assert.equal(crypto.createHash("sha256").update(stripped).digest("hex"), origSha);
});

test("CLI mark: CRLF preserved, hash of marker-removed equals original", () => {
  const h = tmpDir();
  const crlf = "# plan\r\n\r\n## Handoff\r\n- **Follow-ups:**\r\n  - fix the widget\r\n";
  const plan = writeFresh(h, crlf);
  const origSha = crypto.createHash("sha256").update(crlf).digest("hex");
  const r = run("mark", "--plan", plan, "--item", "1", "--ticket", "fix-1");
  assert.equal(r.status, 0, r.stderr);
  const after = fs.readFileSync(plan, "utf8");
  assert.ok(after.includes("\r\n"), "CRLF preserved");
  const stripped = after.replace(/ → ticket fix-1/g, "");
  assert.equal(stripped, crlf);
  assert.equal(crypto.createHash("sha256").update(stripped).digest("hex"), origSha);
});

test("CLI mark: conflict ⇒ exit 4 and file unchanged", () => {
  const h = tmpDir();
  const text = `# plan

## Handoff

- **Follow-ups:**
  - fix the widget → ticket gw-t5
`;
  const plan = writeFresh(h, text);
  const before = fs.readFileSync(plan, "utf8");
  const r = run("mark", "--plan", plan, "--item", "1", "--ticket", "other");
  assert.equal(r.status, 4);
  assert.equal(fs.readFileSync(plan, "utf8"), before, "file unchanged on conflict");
});

test("CLI mark: out-of-range item ⇒ exit 4, nothing written", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  const before = fs.readFileSync(plan, "utf8");
  const r = run("mark", "--plan", plan, "--item", "99", "--ticket", "x");
  assert.equal(r.status, 4);
  assert.equal(fs.readFileSync(plan, "utf8"), before);
});

test("CLI mark: both/neither --ticket --defer ⇒ exit 2", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  assert.equal(run("mark", "--plan", plan, "--item", "1", "--ticket", "a", "--defer", "b").status, 2);
  assert.equal(run("mark", "--plan", plan, "--item", "1").status, 2);
});

test("CLI mark: bad ticket id ⇒ exit 2; empty reason ⇒ exit 2", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  assert.equal(run("mark", "--plan", plan, "--item", "1", "--ticket", "Bad Id").status, 2);
  assert.equal(run("mark", "--plan", plan, "--item", "1", "--defer", "").status, 2);
});

test("CLI mark: all-or-nothing — one bad item writes nothing", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  const before = fs.readFileSync(plan, "utf8");
  const r = run("mark", "--plan", plan, "--item", "1,99", "--ticket", "a");
  assert.equal(r.status, 4);
  assert.equal(fs.readFileSync(plan, "utf8"), before);
});

test("CLI mark: --defer stores reason and marks deferred", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  const r = run("mark", "--plan", plan, "--item", "1", "--defer", "owner: later");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /marked 1:  → deferred: owner: later/);
  const o = jsonList(plan);
  assert.equal(o.items[0].state, "deferred");
  assert.equal(o.items[0].reason, "owner: later");
  assert.equal(o.open, 0);
});

test("CLI mark: duplicate --item numbers mark once, not twice", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  const r = run("mark", "--plan", plan, "--item", "1,1", "--ticket", "fix-1");
  assert.equal(r.status, 0, r.stderr);
  const after = fs.readFileSync(plan, "utf8");
  assert.equal((after.match(/ → ticket fix-1/g) || []).length, 1, "exactly one marker");
  const o = jsonList(plan);
  assert.equal(o.items[0].state, "ticketed");
  assert.equal(o.open, 0);
});

test("CLI: unknown flag ⇒ exit 2", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  assert.equal(run("list", "--plan", plan, "--bogus").status, 2);
  assert.equal(run("mark", "--plan", plan, "--nonsense", "x", "--item", "1", "--ticket", "t-1").status, 2);
});

test("CLI: non-integer --item token ⇒ exit 2", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  assert.equal(run("mark", "--plan", plan, "--item", "1,abc", "--ticket", "t-1").status, 2);
  assert.equal(fs.readFileSync(plan, "utf8"), FIXTURE_STAR, "file unchanged on usage error");
});

test("CLI: unknown command ⇒ exit 2", () => {
  const h = tmpDir();
  const plan = writeFresh(h);
  const r = run("frobnicate", "--plan", plan);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command/);
});
