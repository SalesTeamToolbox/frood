import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, "..", "hooks", "cc-usage-reminder.js");

const CLEAN = [];
after(() => {
  for (const d of CLEAN) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});

function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccusage-reminder-"));
  CLEAN.push(home);
  const dir = path.join(home, ".config", "orchestrator");
  fs.mkdirSync(dir, { recursive: true });
  return { home, dir };
}

function runHook(home, input, envOver = {}) {
  const env = { ...process.env, ORCH_HOME: home, ...envOver };
  const stdin = typeof input === "string" ? input : JSON.stringify(input);
  return spawnSync(process.execPath, [HOOK], { input: stdin, env, encoding: "utf8", timeout: 10000 });
}

function assertSilent(r, msg) {
  assert.equal(r.status, 0, `${msg}: exit ${r.status} (${r.signal})`);
  assert.equal(r.stdout.trim(), "", `${msg}: expected silent, got ${JSON.stringify(r.stdout)}`);
}

function parseReminder(r, msg) {
  assert.equal(r.status, 0, `${msg}: exit ${r.status}`);
  const j = JSON.parse(r.stdout.trim());
  assert.equal(j.hookSpecificOutput.hookEventName, "UserPromptSubmit", msg);
  const ctx = j.hookSpecificOutput.additionalContext;
  assert.ok(ctx.includes("cc-app-usage.json"), `${msg}: names the spool: ${ctx}`);
  assert.ok(ctx.includes("snapshot --from-app"), `${msg}: names the import: ${ctx}`);
  return ctx;
}

const PROMPT = { hook_event_name: "UserPromptSubmit", prompt: "hi", session_id: "ses_reminder_test" };

test("missing snapshot -> reminder once, then throttled silent", () => {
  const { home } = tmpHome();
  const first = runHook(home, PROMPT);
  parseReminder(first, "missing snapshot reminds");
  assertSilent(runHook(home, PROMPT), "second immediate prompt is throttled");
});

test("fresh cc-usage snapshot -> silent", () => {
  const { home, dir } = tmpHome();
  fs.writeFileSync(path.join(dir, "cc-usage.json"), JSON.stringify({ at: new Date().toISOString(), source: "app", weekly: { pct: 10, resets_at: null } }));
  assertSilent(runHook(home, PROMPT), "fresh snapshot");
});

test("stale snapshot -> reminder; fresh spool mtime -> silent", () => {
  const { home, dir } = tmpHome();
  fs.writeFileSync(path.join(dir, "cc-usage.json"), JSON.stringify({ at: new Date(Date.now() - 3 * 3600_000).toISOString(), source: "statusline", weekly: { pct: 72, resets_at: null } }));
  parseReminder(runHook(home, PROMPT), "stale snapshot reminds");
  // Fresh spool (mtime now) counts as fresh even though cc-usage.json is stale; clear throttle state.
  fs.rmSync(path.join(dir, "cc-usage-reminder.state"), { force: true });
  fs.writeFileSync(path.join(dir, "cc-app-usage.json"), "{}");
  assertSilent(runHook(home, PROMPT), "fresh spool");
});

test("old throttle state -> reminder again", () => {
  const { home, dir } = tmpHome();
  fs.writeFileSync(path.join(dir, "cc-usage-reminder.state"), `${Date.now() - 2 * 3600_000}\n`);
  parseReminder(runHook(home, PROMPT), "throttle expired");
});

test("bad stdin and non-UserPromptSubmit payloads are silent, exit 0", () => {
  const { home } = tmpHome();
  assertSilent(runHook(home, "not json at all"), "bad stdin");
  assertSilent(runHook(home, { hook_event_name: "SessionStart", prompt: "hi" }), "other event");
});

test("custom stale threshold env is honored", () => {
  const { home, dir } = tmpHome();
  fs.writeFileSync(path.join(dir, "cc-usage.json"), JSON.stringify({ at: new Date(Date.now() - 30 * 60_000).toISOString(), source: "app", weekly: { pct: 10, resets_at: null } }));
  // 30 min old is fresh under the 2h default, stale under a 10 min threshold.
  assertSilent(runHook(home, PROMPT), "fresh under default threshold");
  parseReminder(runHook(home, PROMPT, { CC_USAGE_REMINDER_STALE_MS: "600000" }), "stale under custom threshold");
});
