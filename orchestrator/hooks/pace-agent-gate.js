#!/usr/bin/env node
/**
 * pace-agent-gate hook (Claude Code PreToolUse, matcher `Agent|Task`).
 * Managed in the Frood repo's orchestrator/ directory ({{ORCH_REPO}}/hooks) — edit there, then install.
 *
 * Registered on Claude Code's `PreToolUse` event:
 *   {"matcher":"Agent|Task","hooks":[{"type":"command","command":"node ~/.claude/hooks/pace-agent-gate.js","timeout":8}]}
 *
 * Reads hook JSON from stdin: tool_name, tool_input.subagent_type, tool_input.model, tool_input.prompt.
 * Reads the pace once: node {{ORCH_REPO}}/bin/cc-pace.mjs status --json (spawnSync, 4000 ms timeout;
 * ORCH_PACE_BIN overrides the path for tests; PACE_GATE_TIMEOUT_MS overrides the timeout).
 *
 * Always require a model pin for built-ins, Haiku for EGM and senior for Opus/Fable.
 * The additional pace checks deny when state === "over" AND one of:
 *   a. subagent_type in {worker, worker-strong, critic, senior}
 *   b. subagent_type in {general-purpose, Explore, Plan, claude} (or absent) with any model other than exactly `haiku`
 * Named agents with cheap pins (scout, learn-*) pass the pace check.
 *
 * Deny = prints {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",
 * "permissionDecisionReason":"<reason>"}} and exits 0. The reason names the pace line (.line) and the replacement:
 *   a: "Claude pace OVER (<line>). Run it off Claude: node {{ORCH_REPO}}/bin/oc-worker.mjs --role <subagent_type>
 *       --dir <worktree> --prompt <file> --out <file>. Guarded path? put "PACE_GATE: guarded <path>" in the prompt."
 *   b: "Claude pace OVER (<line>). Pass model: "haiku", or use scout."
 *
 * Override: a prompt line `PACE_GATE: guarded <non-empty reason>` allows (a: critic/senior only) and (b).
 * It never allows worker/worker-strong.
 *
 * Hard Fable policy (checked before the off switch and the pace read, so pace-gate.off never bypasses it):
 * Fable is denied by default on every Claude Code top-level flow. Allowed only via:
 *   a. subagent_type === "senior" + a prompt line `PACE_GATE: guarded <non-empty reason>`, or
 *   b. senior + a prompt line `FABLE: user-requested <non-empty reason>`.
 * The exception is logged (without the prompt); everything else using model `fable` is denied.
 *
 * Off switch: <ORCH_HOME or ~>/.config/orchestrator/pace-gate.off exists → allow pace exceptions within the model policy.
 *
 * Fails open: any error, timeout, unparsable output, missing cc-pace, state not over, non-Agent tool →
 * exit 0 with no output. It never throws, never blocks a call because the pace could not be read.
 *
 * Appends one line per decision (deny or override, not plain allows) to
 * <ORCH_HOME or ~>/.config/orchestrator/pace-gate.log: iso time, session_id, subagent_type, model, decision.
 * Never logs the prompt.
 *
 * Env: ORCH_HOME, ORCH_PACE_BIN, PACE_GATE_TIMEOUT_MS.
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const DEFAULT_TIMEOUT_MS = 4000;
const LOG_CAP_BYTES = 1024 * 1024; // 1 MiB: rotate pace-gate.log to pace-gate.log.1 before appending past it
const DENY_ROLES = new Set(["worker", "worker-strong", "critic", "senior"]);
const OVERRIDE_ROLES = new Set(["critic", "senior"]); // (a) roles the override may release
const BUILTIN_ROLES = new Set(["general-purpose", "Explore", "Plan", "claude"]);
const OVERRIDE_PREFIX = "PACE_GATE: guarded";

function configDir() {
  return path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator");
}
function offSwitchPath() { return path.join(configDir(), "pace-gate.off"); }
function logPath() { return path.join(configDir(), "pace-gate.log"); }
function streamsDir() { return path.join(configDir(), "streams"); }

// The stream this session holds (held_session or claim.session) and its pool_profile. null when the session
// holds no stream. A missing pool_profile reads as `auto`.
function streamForSession(sessionId) {
  if (!sessionId) return null;
  let names;
  try { names = fs.readdirSync(streamsDir()); } catch { return null; }
  for (const file of names) {
    if (!file.endsWith(".json")) continue;
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(streamsDir(), file), "utf8")); } catch { continue; }
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    if (s.held_session !== sessionId && !(s.claim && s.claim.session === sessionId)) continue;
    const v = s.pool_profile;
    return { name: file.slice(0, -5), pool_profile: typeof v === "string" ? v : null };
  }
  return null;
}

function timeoutMs() {
  const t = Number(process.env.PACE_GATE_TIMEOUT_MS);
  return Number.isFinite(t) && t > 0 ? t : DEFAULT_TIMEOUT_MS;
}

/** cc-pace.mjs: the {{ORCH_REPO}} token (= the orchestrator dir) is replaced by the installer;
 * in a worktree it resolves relative to this hook. */
function paceBin() {
  if (process.env.ORCH_PACE_BIN) return process.env.ORCH_PACE_BIN;
  const installed = path.resolve("{{ORCH_REPO}}/bin/cc-pace.mjs");
  if (fs.existsSync(installed)) return installed;
  return path.join(__dirname, "..", "bin", "cc-pace.mjs");
}

/** Orchestrator dir for the deny-reason command line: real after install, hook-relative here. */
function repoRoot() {
  const installed = path.resolve("{{ORCH_REPO}}");
  if (fs.existsSync(installed)) return installed;
  return path.join(__dirname, "..");
}

function readPace() {
  try {
    const bin = paceBin();
    if (!fs.existsSync(bin)) return { state: "unknown", reason: `pace read failed: missing ${path.basename(bin)}`, line: "" };
    const r = spawnSync(process.execPath, [bin, "status", "--json"], {
      encoding: "utf8",
      timeout: timeoutMs(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (r.error) return { state: "unknown", reason: `pace read failed: ${r.error.code === "ETIMEDOUT" ? "timeout" : r.error.code || r.error.message}`, line: "" };
    if (r.status !== 0) return { state: "unknown", reason: `pace read failed: ${r.status == null ? `signal ${r.signal}` : `exit ${r.status}`}`, line: "" };
    const line = String(r.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
    let j;
    try { j = JSON.parse(line); } catch { return { state: "unknown", reason: "pace read failed: unparsable output", line }; }
    if (!j || typeof j !== "object" || typeof j.state !== "string") return { state: "unknown", reason: "pace read failed: unparsable output", line };
    return { state: j.state, line: typeof j.line === "string" ? j.line : line, reason: j.reason || "" };
  } catch (e) {
    return { state: "unknown", reason: `pace read failed: ${String(e && e.message ? e.message : e)}`, line: "" };
  }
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

function overrideAllowed(prompt) {
  if (typeof prompt !== "string" || !prompt) return false;
  const m = prompt.match(/^[ \t]*PACE_GATE:[ \t]*guarded[ \t]+(\S.*)/m);
  return Boolean(m && m[1] && m[1].trim().length > 0);
}

// Fable user-requested exception: a nonempty prompt line `FABLE: user-requested <reason>`.
// This senior-only exception is checked before the
// pace-gate.off switch so the off switch can never enable Fable.
function fableUserRequested(prompt) {
  if (typeof prompt !== "string" || !prompt) return false;
  const m = prompt.match(/^[ \t]*FABLE:[ \t]*user-requested[ \t]+(\S.*)/m);
  return Boolean(m && m[1] && m[1].trim().length > 0);
}

function logDecision(sessionId, subagentType, model, decision) {
  try {
    const log = logPath();
    fs.mkdirSync(configDir(), { recursive: true });
    // Cap the log at 1 MiB: when it is already at/over the cap, rotate it to
    // pace-gate.log.1 (replacing any old .1) and append to a fresh file.
    // A rotation failure never changes the decision — fail open.
    try {
      if (fs.existsSync(log) && fs.statSync(log).size >= LOG_CAP_BYTES) {
        const rotated = log + ".1";
        try { fs.unlinkSync(rotated); } catch { /* replace any old .1 */ }
        fs.renameSync(log, rotated);
      }
    } catch { /* rotate failure -> append below anyway */ }
    fs.appendFileSync(log, `${new Date().toISOString()} ${String(sessionId ?? "-")} ${String(subagentType ?? "-")} ${String(model ?? "-")} ${decision}\n`);
  } catch { /* never throw */ }
}

function deny(reason, sessionId, subagentType, model) {
  logDecision(sessionId, subagentType, model, "deny");
  const out = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
  process.stdout.write(out + "\n");
  process.exit(0);
}

function allowLogged(sessionId, subagentType, model) {
  logDecision(sessionId, subagentType, model, "override");
  process.exit(0);
}

function allow() {
  process.exit(0);
}

async function main() {
  try {
    const raw = await readStdin();
    let payload;
    try { payload = JSON.parse(raw || "{}"); } catch { return allow(); }
    if (!payload || typeof payload !== "object") return allow();

    const toolName = payload.tool_name;
    const sessionId = payload.session_id;

    // --- Hard Fable policy (before the off switch and the pace read) ---
    // Fable is denied by default on every Claude Code top-level flow. Allowed only via:
    //   (a) subagent_type === "senior" + a "PACE_GATE: guarded <reason>" prompt line, or
    //   (b) senior + a "FABLE: user-requested <reason>" prompt line.
    // Logs the exception without logging the prompt. pace-gate.off never bypasses this.
    if (toolName === "Agent" || toolName === "Task") {
      const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
      const subagentType = input.subagent_type;
      const model = input.model;
      const prompt = typeof input.prompt === "string" ? input.prompt : "";
      if (/^egm(?:[:-]|$)/i.test(subagentType) && model !== "haiku") {
        return deny('EGM reviewers require model: "haiku".', sessionId, subagentType, model);
      }
      const builtin = !subagentType || BUILTIN_ROLES.has(subagentType);
      if (subagentType !== "senior" && (/(opus|fable)/i.test(model) || model === "inherit" || (builtin && !model))) {
        return deny('Only senior may run Opus or Fable. Pin sonnet for code, pass model: "haiku", or use scout.', sessionId, subagentType, model);
      }
      if (/fable/i.test(model)) {
        const seniorGuarded = subagentType === "senior" && overrideAllowed(prompt);
        const userRequested = fableUserRequested(prompt);
        if (seniorGuarded || userRequested) {
          return allowLogged(sessionId, subagentType, model);
        }
        const reason = `Fable is denied by default: use "PACE_GATE: guarded <reason>" with subagent senior, or "FABLE: user-requested <reason>" for an explicit owner request.`;
        return deny(reason, sessionId, subagentType, model);
      }
    }

    // Off switch allows pace exceptions within the model policy (handled above) and is not a decision we log.
    if (fs.existsSync(offSwitchPath())) return allow();

    if (toolName !== "Agent" && toolName !== "Task") return allow();

    const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
    const subagentType = input.subagent_type;
    const model = input.model;
    const prompt = typeof input.prompt === "string" ? input.prompt : "";

    // The calling session's held stream pins the harness it may run on. An opencode stream never spawns a
    // Claude Code agent — deny deny-roles outright without reading the pace (no spawn needed). Non-deny
    // roles (scout, builtins) fall through to today's pace gate below, so an Opus/default-model built-in at
    // pace OVER is still denied on an opencode stream, matching auto behaviour. A claude stream, or no
    // stream / auto, falls through to today's pace gate below.
    const held = streamForSession(sessionId);
    if (held && held.pool_profile === "opencode" && DENY_ROLES.has(subagentType)) {
      const reason = `stream ${held.name} is pinned to the opencode pool (pool_profile opencode): do not spawn a Claude Code agent; run node ${path.join(repoRoot(), "bin", "oc-worker.mjs")} --role ${subagentType} --dir <worktree> --prompt <file> --out <file> instead`;
      return deny(reason, sessionId, subagentType, model);
    }

    const pace = readPace();
    if (pace.state !== "over") return allow();

    const isDenyRole = DENY_ROLES.has(subagentType);
    const isBuiltin = BUILTIN_ROLES.has(subagentType) || subagentType === undefined || subagentType === null || subagentType === "";
    const override = overrideAllowed(prompt);

    if (isDenyRole) {
      // worker/worker-strong: never released. critic/senior: released by the override line.
      if (override && OVERRIDE_ROLES.has(subagentType)) return allowLogged(sessionId, subagentType, model);
      const reason = `Claude pace OVER (${pace.line || pace.reason}). Run it off Claude: node ${path.join(repoRoot(), "bin", "oc-worker.mjs")} --role ${subagentType} --dir <worktree> --prompt <file> --out <file>. Guarded path? put "PACE_GATE: guarded <path>" in the prompt.`;
      return deny(reason, sessionId, subagentType, model);
    }

    if (isBuiltin) {
      // a built-in's only cheap exit while OVER is a haiku pin: unset, opus/sonnet/fable, inherit and
      // full model ids are all denied; the guarded override still releases a built-in.
      if (model === "haiku") return allow();
      if (override) return allowLogged(sessionId, subagentType, model);
      const reason = `Claude pace OVER (${pace.line || pace.reason}). pass model: "haiku", or use scout.`;
      return deny(reason, sessionId, subagentType, model);
    }

    return allow();
  } catch {
    return allow();
  }
}

main();
