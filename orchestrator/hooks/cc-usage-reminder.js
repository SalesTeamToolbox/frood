#!/usr/bin/env node
/**
 * cc-usage-reminder hook (Claude Code UserPromptSubmit).
 * Managed in the Frood repo's orchestrator/ directory ({{ORCH_REPO}}/hooks) — edit there, then install.
 *
 * Why: vendor plan-usage snapshots (cc-usage.json) only refresh when a terminal statusline runs or a
 * desktop session calls get_usage and imports it. Desktop/VS Code sessions don't run the statusline,
 * so the snapshot silently goes stale and cc-pace stays UNKNOWN. The frood commands already instruct
 * sessions to call get_usage at start/dispatch/boundaries; this hook is the deterministic backstop:
 * when the newest snapshot (cc-usage.json `at`, or the cc-app-usage.json spool mtime) is older than
 * the stale threshold, it injects one reminder line telling the session to call get_usage and tee the
 * JSON into the spool. Throttled to once per hour via cc-usage-reminder.state. Silent when fresh,
 * on any error, or on non-UserPromptSubmit payloads. Never blocks the prompt.
 *
 * Register in ~/.claude/settings.json:
 *   {"hooks":{"UserPromptSubmit":[{"matcher":"","hooks":[{"type":"command","command":"node ~/.claude/hooks/cc-usage-reminder.js","timeout":5}]}]}}
 *
 * Env: ORCH_HOME (config dir override, tests), CC_USAGE_REMINDER_STALE_MS (default 2h),
 *      CC_USAGE_REMINDER_THROTTLE_MS (default 1h).
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const DEFAULT_STALE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_THROTTLE_MS = 60 * 60 * 1000;

function orchDir() {
  return path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator");
}

function envMs(name, dflt) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

function repoRoot() {
  const installed = path.resolve("{{ORCH_REPO}}");
  if (!installed.startsWith("{") && fs.existsSync(installed)) return installed;
  return path.join(__dirname, "..");
}

/** Newest vendor-snapshot timestamp (ms) across cc-usage.json `at` and the app spool mtime, or null. */
function newestSnapshotMs(dir) {
  let best = null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, "cc-usage.json"), "utf8"));
    const at = Date.parse(j?.at ?? "");
    if (Number.isFinite(at)) best = at;
  } catch { /* missing/bad: spool may still be fresh */ }
  try {
    const m = fs.statSync(path.join(dir, "cc-app-usage.json")).mtimeMs;
    if (Number.isFinite(m)) best = best == null ? m : Math.max(best, m);
  } catch { /* no spool */ }
  return best;
}

function readStdin() {
  return new Promise((resolve) => {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (raw += d));
    process.stdin.on("end", () => resolve(raw));
    process.stdin.on("error", () => resolve(raw));
  });
}

async function main() {
  try {
    const raw = await readStdin();
    let payload = {};
    try { payload = JSON.parse(raw || "{}"); } catch { return; }
    if (!payload || typeof payload !== "object") return;
    const ev = payload.hook_event_name;
    if (ev && ev !== "UserPromptSubmit") return;

    const dir = orchDir();
    const now = Date.now();
    const newest = newestSnapshotMs(dir);
    if (newest != null && now - newest <= envMs("CC_USAGE_REMINDER_STALE_MS", DEFAULT_STALE_MS)) return;

    const statePath = path.join(dir, "cc-usage-reminder.state");
    try {
      const last = Number(fs.readFileSync(statePath, "utf8").trim());
      if (Number.isFinite(last) && now - last < envMs("CC_USAGE_REMINDER_THROTTLE_MS", DEFAULT_THROTTLE_MS)) return;
    } catch { /* no state yet: remind */ }
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(statePath, `${now}\n`);
    } catch { /* throttle write is best effort; still remind */ }

    const age = newest == null ? "missing or unreadable" : `stale (${Math.floor((now - newest) / 3600000)}h old)`;
    const spool = path.join(dir, "cc-app-usage.json");
    const text = `Claude plan-usage snapshot is ${age}. Call get_usage and write its JSON through tee ${spool}, then import it: node ${path.join(repoRoot(), "bin", "cc-usage.mjs")} snapshot --from-app ${spool}. Skip silently if get_usage is unavailable.`;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: text,
      },
    }) + "\n");
  } catch { /* never block the prompt */ }
}

main();
