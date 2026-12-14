// Read the Claude Code weekly pace for routing (cc-pacing M4). One child process per call:
//   readPace({ timeoutMs }) runs `node <bin>/cc-pace.mjs status --json` (spawnSync, default timeout 10 s, the
//   caller's env, so ORCH_HOME and ORCH_NO_PACE apply) and returns the parsed object. It never throws: a non-zero
//   exit, a timeout, unparsable stdout or a missing file give { state: "unknown", reason: "pace read failed: <why>" }.
//   ORCH_PACE_BIN overrides the cc-pace.mjs path (tests: a missing file or a counting wrapper).
//   PACE_POLICY maps a role to its Claude Code agent: worker → cc-worker, worker-strong → cc-worker-strong,
//   critic → cc-critic, senior → cc-senior (cc-pacing-v2 A4). paceChain(role, chain, pace) puts that agent first
//   when the pace is "under" (never twice); every other role (scout, orchestrator, …) and every other state
//   returns the chain unchanged. cc-senior runs Opus (Fable denied by default), so there is no Fable-over
//   suppression.
//   ccPaceRecord(pace, prepended, role) is the receipt's `cc_pace` field.
//   readGoPace({maxAgeMin, path}) reads go-pace-state.json (no spawn): ORCH_NO_GO_PACE=1 =>
//   {state:"off"} without touching the file; missing/junk => {state:"unknown", reason:"go pace: no state"};
//   older than maxAgeMin (default 30) => {state:"unknown", reason:"go pace: stale"}; else the record. Never throws.
//   goPaceRecord(p, route) is the receipt's `go_pace`: {state, mode, line, at, reason, reordered, would_chain};
//   absent/junk => the unknown record. Shadow only: never routes.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GO_PACE_STATE_FILE, readGoPaceFile } from "./go-pace-run.mjs";
import { goTail, DEFAULT_ROLES } from "./go-pace.mjs";
import { agentModel as poolAgentModel } from "./pool-health.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PACE_TIMEOUT_MS = 10000;

const failed = (why) => ({ state: "unknown", reason: `pace read failed: ${String(why).replace(/\s+/g, " ").trim().slice(0, 60)}` });

export function paceBin() {
  return process.env.ORCH_PACE_BIN || path.join(HERE, "cc-pace.mjs");
}

export function readPace({ timeoutMs = PACE_TIMEOUT_MS } = {}) {
  try {
    const bin = paceBin();
    if (!fs.existsSync(bin)) return failed(`missing ${path.basename(bin)}`);
    const r = spawnSync(process.execPath, [bin, "status", "--json"], { encoding: "utf8", timeout: timeoutMs, env: process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    if (r.error) return failed(r.error.code === "ETIMEDOUT" ? "timeout" : r.error.code || r.error.message);
    if (r.status !== 0) return failed(r.status == null ? `signal ${r.signal}` : `exit ${r.status}`);
    const line = String(r.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop();
    let j;
    try {
      j = JSON.parse(line ?? "");
    } catch {
      return failed("unparsable output");
    }
    if (!j || typeof j !== "object" || typeof j.state !== "string") return failed("unparsable output");
    return j;
  } catch (e) {
    return failed(e?.message || "error");
  }
}

/** The role → Claude Code agent table for pace routing. scout and orchestrator are never paced. */
export const PACE_POLICY = Object.freeze({ worker: "cc-worker", "worker-strong": "cc-worker-strong", critic: "cc-critic", senior: "cc-senior" });

/** The role's cc agent first on an `under` pace; otherwise the chain unchanged.
 *  Under the `opencode` profile cc agents are never prepended; under `claude` the chain is already cc-only so
 *  pace no longer reorders it. `auto` (and no profile) is today's behaviour. cc-senior runs Opus (Fable denied
 *  by default), so there is no Fable-over suppression for senior. */
export function paceChain(role, chain, pace, profile = "auto") {
  if (profile === "opencode" || profile === "claude") return chain;
  if (pace?.state !== "under" || !Object.hasOwn(PACE_POLICY, role)) return chain;
  const agent = PACE_POLICY[role];
  if (chain[0] === agent) return chain;
  return [agent, ...chain];
}

/**
 * Compose the CC pace prepend (paceChain) with the Go tail reorder (goTail).
 * `c1 = paceChain(role, chain, cc)` unchanged (A4); then
 * `goTail(role, c1, go, mode, {agentModel, roles, session})` with
 * `mode = go?.mode === "on" ? "on" : "shadow"` (absent/unrecognised mode ⇒ shadow).
 * `prepended = c1.length > chain.length`; the returned `chain` is goTail's `chain`.
 * `agentModel` defaults to pool-health `agentModel`; `roles` defaults to goTail's default.
 * `profile` ("auto"|"claude"|"opencode") is handed to paceChain: cc prepends are skipped under
 * `claude` and `opencode`. Never throws: a goTail throw ⇒ {chain: c1, prepended, reordered: false, would_chain: null}.
 */
export function pacedChain(role, chain, { cc, go, agentModel, roles, session, profile = "auto" } = {}) {
  const c1 = paceChain(role, chain, cc, profile);
  const prepended = c1.length > chain.length;
  try {
    const mode = go && typeof go.mode === "string" && go.mode === "on" ? "on" : "shadow";
    const result = goTail(role, c1, go, mode, { agentModel: agentModel ?? poolAgentModel, roles, session });
    return { chain: result.chain, prepended, reordered: result.reordered === true, would_chain: result.would_chain };
  } catch {
    return { chain: c1, prepended, reordered: false, would_chain: null };
  }
}

const num = (v) => (Number.isFinite(v) ? v : null);

/**
 * The ledger shadow (cc-pacing-v2 A2) for a receipt: {nowcast_weekly, ledger_rate} from a pace's `ledger`, or from a
 * record's own `shadow` (a detached child re-records the launcher's cc_pace); null when neither is an object.
 */
function shadowOf(p) {
  const src = p.ledger && typeof p.ledger === "object" ? p.ledger : p.shadow && typeof p.shadow === "object" ? p.shadow : null;
  return src ? { nowcast_weekly: num(src.nowcast_weekly), ledger_rate: num(src.ledger_rate) } : null;
}

/**
 * The receipt's cc_pace: { state, weekly, projected, at, prepended, role, shadow }; absent values are null. `role` is
 * the --role of the launch (null for --agent). Shadow only: never routes.
 */
export function ccPaceRecord(pace, prepended = false, role = null) {
  const p = pace && typeof pace === "object" ? pace : {};
  return {
    state: typeof p.state === "string" ? p.state : "unknown",
    weekly: num(p.weekly),
    projected: num(p.projected),
    at: typeof p.at === "string" ? p.at : null,
    prepended: prepended === true,
    role: typeof role === "string" && role ? role : null,
    shadow: shadowOf(p),
  };
}

/**
 * The Go pace state file (no spawn): ORCH_NO_GO_PACE=1 => {state: "off"} without reading the file;
 * missing/junk => {state: "unknown", reason: "go pace: no state"}; older than maxAgeMin (default 30) =>
 * {state: "unknown", reason: "go pace: stale"}; else the record. Never throws.
 */
export function readGoPace({ maxAgeMin = 30, path = GO_PACE_STATE_FILE } = {}) {
  if (process.env.ORCH_NO_GO_PACE === "1") return { state: "off" };
  try {
    const rec = readGoPaceFile({ path });
    if (!rec) return { state: "unknown", reason: "go pace: no state" };
    const at = typeof rec.at === "string" ? Date.parse(rec.at) : NaN;
    if (!Number.isFinite(at)) return { state: "unknown", reason: "go pace: no state" };
    if (Date.now() - at > maxAgeMin * 60 * 1000) return { state: "unknown", reason: "go pace: stale" };
    return rec;
  } catch {
    return { state: "unknown", reason: "go pace: no state" };
  }
}

/**
 * The receipt's go_pace: { state, mode, line, at, reason, reordered, would_chain }; absent/junk => the unknown
 * record (mirrors ccPaceRecord, which never returns null), state defaults "unknown". `reordered` and
 * `would_chain` are taken from `route` (the pacedChain result) when given, else read from `p` itself so a
 * `paceDecision` round-trip keeps them. Shadow only: never routes.
 */
export function goPaceRecord(p, route = null) {
  if (!p || typeof p !== "object") return { state: "unknown", mode: null, line: null, at: null, reason: null, reordered: false, would_chain: null };
  const hasRoute = route && typeof route === "object";
  return {
    state: typeof p.state === "string" ? p.state : "unknown",
    mode: typeof p.mode === "string" ? p.mode : null,
    line: typeof p.line === "string" ? p.line : null,
    at: typeof p.at === "string" ? p.at : null,
    reason: typeof p.reason === "string" ? p.reason : null,
    reordered: hasRoute ? route.reordered === true : p.reordered === true,
    would_chain: hasRoute ? (Array.isArray(route.would_chain) ? route.would_chain : null) : (Array.isArray(p.would_chain) ? p.would_chain : null),
  };
}
