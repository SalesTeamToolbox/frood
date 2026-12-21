#!/usr/bin/env node
// Launch one headless agent run (worker, critic, scout, senior, ...) and record what it did.
//
//   node oc-worker.mjs --agent worker --dir <worktree> --prompt <mandate.md>
//        [--out <final-message.md>] [--session <ses_id>] [--model <provider/model>]
//        [--ticket <id> --owner <session>]
//        [--stream <name>] [--title <text>] [--timeout-min 30] [--idle-min 20] [--grace-min 15] [--resume 1] [--slots N]
//        [--role <name> [--writer <agent>]] [--fallback <agent>[,<agent>]] [--report <path>] [--vision] [--kaggle] [--no-kaggle]
//        [--persistent --queue <queue.jsonl> | --stream <stream> --slot <slot> [--max-idle-min <n>] [--model <model>]]
//        [--detach | --no-detach]
//   node oc-worker.mjs --help   (or -h) prints this text and exits 0; nothing is launched
//   node oc-worker.mjs active [--json]   list running headless runs with elapsed time, last-output
//      age and watchdog limits (idle-min / timeout-min). STALE = wrapper pid gone; OVERDUE = past its
//      timeout budget but still alive; HEARTBEAT-STALE = wrapper alive but not ticking; QUIET = silent
//      past its idle limit; STARTING = no output yet. Read-only; exits 0.
//
// - Runs `opencode run --standalone --format json --auto --agent <agent>` with cwd=<dir> and stdin closed
//   (--standalone gives the run a private server on its stdio, so killing the run ends the session: the
//   server exits when its pipe closes, with the proc-tree sweep as backstop. Without it the session lives
//   on in the shared background service. An open stdin makes `opencode run` wait forever.)
// - The prompt file's text is the message. A footer tells the agent it cannot ask questions:
//   it must finish with `RESULT: BLOCKED: question — ...` instead.
// - --session resumes the same agent session (revision rounds keep the worker's context).
// - --fallback: when a run dies on a provider quota/rate limit or "model unavailable" before producing any
//   text (e.g. Go weekly limit), that model is marked down in ~/.config/orchestrator/pool-health.json (until
//   the provider's retry-after) and the next agent in the list runs; later runs skip known-down models
//   without calling them. Auto allows three OpenCode attempts after subscriptions. Other chains allow three attempts total. The receipt records every hop and skip.
// - Machine-wide worker slot cap: `WORKER_SLOTS=N` (or --slots N) is a fixed cap of N. When unset, the cap is
//   dynamic between WORKER_SLOTS_MIN (default 2) and WORKER_SLOTS_MAX (default 10), decided from machine load over
//   the last 5 minutes (/proc/pressure/cpu some avg300, /proc/loadavg, /proc/meminfo MemAvailable); ORCH_PROC_ROOT
//   overrides the proc tree (tests use temp fixtures, never the real /proc). Invalid values exit 2. Slots are lock
//   dirs under ~/.config/orchestrator/slots, stale when the owning pid is gone; the shared clear-state.json next to
//   them holds machine-wide clear-since hysteresis so one process's not-clear resets everyone. Decisions are logged
//   to ~/.config/orchestrator/slot-decisions.log (on admission and on allowed changes only).
// - Machine-wide Nvidia provider slot: a run whose model starts with `nvidia/` first claims one of the lock dirs
//   `provider-nvidia-<i>` beside the worker slots, then a machine slot. One API key means one 429 budget, so Nvidia
//   runs are capped across every ticket and role. The cap is adaptive: NVIDIA_SLOTS_MAX (default 10) with no recent
//   429; an Nvidia rate-limit/quota classification, or one of OpenCode's own retry 429s (recorded at most once per
//   ORCH_NVIDIA_RETRY_RECORD_MS, default 60000, per run), is recorded in provider-nvidia.state.json; each 429 within
//   a cooldown of the last halves the cap again (never below NVIDIA_SLOTS_MIN, default 2), and it steps back up one
//   per quiet NVIDIA_COOLDOWN_MS (default 300000). NVIDIA_SLOTS=N
//   (positive integer) is a fixed cap that turns adaptive off. In-flight runs keep their slot; only new admissions
//   see a lower cap. Cap changes are logged to slot-decisions.log. Waiting takes no machine slot and does not spend
//   --timeout-min; a chain hop to a non-Nvidia agent holds none. ORCH_NVIDIA_POLL_MS (default 3000) is the poll
//   interval. The queued event's `slots` names it (`nvidia <held>/<cap>`); the receipt has `provider_slot`.
// - Live progress: while a run is live, `[Nm] …` lines stream on stderr (stdout stays exactly the
//   one receipt JSON line): one per agent event (tool command/path/pattern, never the tool's output;
//   short text; short error; step events print nothing), one per resume retry and fallback hop, plus a
//   `waiting (no output …)` heartbeat when nothing was printed for ORCH_PROGRESS_QUIET_MIN minutes
//   (default 5, fractional allowed). Prompt bodies are never printed; obvious secrets in a shown command
//   (Bearer tokens, sk-…/ghp_… keys, *_KEY/*_TOKEN/*_SECRET/PASSWORD= values, Authorization: headers) are
//   masked as `***`; every line is capped at 120 chars. ORCH_PROGRESS=0 turns all progress lines off.
//   Detached launchers relay the child's log live (poll ORCH_DETACHED_POLL_MS, default 1000 ms).
// - Visible slot waits: while waiting for either the worker slot (`acquireSlot`) or the Nvidia provider slot
//   (`acquireProviderSlot`), oc-worker prints one stderr line when each wait begins and again at most once a
//   minute: `oc-worker: waiting for a worker slot (cap <n> <fixed|dynamic>; held by pid <p> <agent> <title>, …)`
//   and `oc-worker: waiting for an nvidia slot (cap <n>; held by pid <p> <agent> <title>, …)`.
//   Slot owners carry `agent`/`title`/`out` so they can be named. The run registers in the live registry with
//   `state: "queued"` while waiting (distinguishable from running), and the receipt gains `queued_s` (seconds
//   spent waiting, both waits together). Slot caps and admission logic are unchanged; the time budget starts
//   after the slot is acquired.
// - --ticket <id> --owner <session>: the ticket names an OpenCode board ticket; before anything is launched this
//   runs `node <board.mjs> attach <id> --pid <this pid> --out <out>` (execFileSync, no shell), which the board
//   refuses unless the ticket is working, owned by --owner and past its EGM gate. A refusal exits 7 with nothing
//   launched and no slot taken.
// - Writes <out> (the agent's final text), <out>.events.jsonl (raw events), <out>.receipt.json
//   ({agent, model, session, exit, seconds, tokens, cost, first_line, queued_s, stall, …}); model is the pinned model
//   of the agent when --model was not given. Prints the receipt JSON. `stall` is "done-no-commit" when a writer
//   worker's clean RESULT: DONE left HEAD unchanged and the tree clean (receipt exit "done-no-commit", status 5),
//   "done-uncommitted" when HEAD is unchanged but the tree is dirty (receipt exit "done-uncommitted", status 5),
//   or "branch-switched" when the worktree's branch changed during the run (receipt exit "branch-switched", status 5).
// - --idle-min <n> (default 20, 0 disables): kills a run whose stdout has been silent for n minutes (a sleeping host
//   never counts). For agents whose name ends `-nvidia` (worker-nvidia, critic-nvidia) the default is 6 instead
//   of 20; explicit --idle-min always wins. Receipt exit "stalled", status 4, partial output kept like a timeout.
//   Receipt max_silence_s is the longest stdout silence seen, for tuning the default.
// - --resume <n> (default 1, 0 disables): a run that dropped (ECONNRESET, socket hang up, ...), stalled, or died
//   mid-run on a transient pool error (quota/rate-limit, provider 5xx/overload) after producing output and a session
//   id is resumed with --session after a bounded exponential backoff (ORCH_RESUME_WAIT_MS is the base), inside the
//   same slot: the manual "nudge it along", automatic. For `*-nvidia` agents the default is unlimited instead of 1;
//   explicit --resume always wins, and --resume 0 disables recovery. After a quota/rate-limit death the wait is
//   max(backoff, ORCH_RATE_LIMIT_WAIT_MS): a 429 window is longer than a dropped socket. A retryable Nvidia failure
//   with NO session id (a pre-output 429, drop, provider error or timeout) is retried fresh — the original prompt on
//   the same agent — because a "Continue…" resume has no session to continue; when a session id exists it is always
//   preserved and resumed in place. A retryable Nvidia failure never falls through to another pool.
//   Deterministic failures (unknown/retired model, not-in-plan) and clean finishes never resume. Each resume attempt
//   gets its own --timeout-min window: there is no total retry/time budget for default Nvidia recovery. Receipt:
//   resumed [{session, reason, waitMs, seconds}] and attempts (spawns). On a resumed run, errors, first_line and verdict
//   come from the last attempt only; tokens and cost are summed. stderr is always listed in errors but counts as
//   pool-health evidence only when the run did not finish cleanly (exit 0 with a final message). A stalled run
//   exits 4 like a timeout.
// - Hung tool calls: when the stall rule fires and the opencode process tree holds exactly one live
//   descendant that has existed longer than the idle window (a shell tool child: `node --test`, `npm`, …),
//   that descendant is killed and the silence clock restarts — opencode survives and is nudged by the tool
//   failure. If it stays silent for another idle window, the normal stall path kills opencode and the resume
//   message carries one extra line: `A tool command ran over <n> min and was stopped: <cmd>`. With more than
//   one such descendant (a hung tool next to long-lived MCP servers / a pty daemon) the pid cannot be
//   identified, so the normal stall kill runs instead — a pid is never guessed. Only pids from this run's
//   opencode child tree are ever killed — never by name pattern. bin/proc-tree.mjs read-only helpers list
//   descendants; its sweep rules are unchanged.
// - Idle exemption (suite lock / live test): before the hung-tool kill above, the stall branch checks whether
//   the run is only waiting — a live tree pid holds or queues for the box-wide suite lock
//   (suiteLockState, read only when the stall rule fires) or a tracked test-runner descendant's subtree CPU
//   time advanced since the previous watchdog tick (liveTestChild). An exempt run kills nothing: the stall
//   clock restarts and one `[Nm] waiting on suite lock (holder: …)` / `[Nm] test run still working (…)` line
//   goes to stderr (ORCH_PROGRESS=0 silences the line, never the exemption). A hung test with no CPU advance
//   is NOT exempt, so the hung-tool kill above still covers a truly stuck `node --test`. --timeout-min and
//   the grace rule are untouched: an exempt run still dies at its deadline.
// - After every attempt (finished, failed, timeout, stall) the run's leftover descendants are killed (bin/proc-tree.mjs: the
//   process table is sampled while opencode runs; a child whose parent died is still swept). Receipt orphans_killed
//   [{pid, cmd}] appears only when something was killed. ORCH_NO_PROCTREE=1 disables.
// - ORCH_TEST_POSTRUN_PAUSE_MS: test-only, default 0. If set (>0 ms), after the last attempt finishes and <out>
//   has been written, oc-worker pauses that long before writing the receipt. A signal landing in that pause
//   (after a clean last attempt) leaves the clean receipt intact and oc-worker exits promptly afterwards; it is
//   how a test lands a SIGTERM once <out> exists.
// - --stream <name>: report this run to a desk stream (bin/handoff.mjs). The stream must exist (exit 2) and --out must be
//   fresh: if <out> or <out>.receipt.json exists the run is refused (exit 2). Before a slot is taken a `queued` event
//   (pid, pid start, agent, ticket.json path) is appended to the stream; exit 9 (nothing launched) if that run is
//   already queued. When the run ends (any status) one `run-done` event {agent, exit, outcome, session} is appended.
//   The run id, and so every key, is `<ticket>/<run>`: `<ticket>` is the `ticket` string of dirname(--out)/ticket.json
//   (the run dir's basename when that file is missing or has no string `ticket`), `<run>` is the --out basename without
//   its extension — e.g. `run:m6a-desk-minors/worker-r1:queued`. One stream therefore carries many tickets without
//   their worker-r1 keys colliding; exit 9 still means this exact run id is already queued.
//   Event write failures go to stderr and never change the run's status. Without --stream no stream file is touched.
// - SIGTERM / SIGINT / SIGHUP to oc-worker while a run holds its slots (exit "killed"): the attempt's process group gets
//   SIGTERM, then SIGKILL after 5 s if it is still there, and the proc-tree sweep kills the leftover descendants. Both
//   slots are released, the receipt is written with exit "killed" (errors: "killed by <SIGNAL>"), the stream run-done is
//   appended, and oc-worker exits 143 / 130 / 129. A second signal during cleanup is ignored. While a slot wait is in
//   progress, any held provider slot and the registry entry are released and oc-worker exits 143/130/129 with no
//   receipt (nothing ran).
// - Codex workers, critics, seniors and scouts run ORCH_CODEX_BIN (default codex) exec --json.
//   codex.models in usage-limits.json defaults to null per role (CLI default). Writers use workspace-write,
//   readers read-only. Thread IDs resume on the same agent. Only usage metadata goes to codex-usage.jsonl.
//   codex.max_workers and codex.max_readers each default to one independently of Claude. After DONE,
//   timeout or a sandbox block with tracked edits the supervisor commits with normal hooks and records the SHA.
// - --agent cc-worker | cc-worker-strong | cc-critic | cc-senior (any key of `cc.models`): the backend is headless
//   Claude Code, not OpenCode. The cc agents are the keys of `cc.models` in usage-limits.json merged over the default
//   {"cc-worker":"sonnet","cc-worker-strong":"sonnet","cc-critic":"sonnet","cc-senior":"opus"} (only "cc-" keys count;
//   owner rule 2026-12-11: no subagent on Fable or Opus except the senior);
//   the receipt model is cc.models[agent] (or --model on the first hop), never empty. cc-senior runs `opus`
//   (Fable denied by default; an explicit --model fable remains an explicit owner choice). It runs `claude`
//   (ORCH_CLAUDE_BIN, else `claude` on PATH) with cwd=<dir>. Writers (cc-worker, cc-worker-strong): `-p <prompt>
//   --model <m> --settings {"disableAllHooks":true} --tools Read,Grep,Glob,Edit,Write,Bash --strict-mcp-config
//   --permission-mode acceptEdits --allowedTools Bash --permission-prompts none --output-format stream-json --verbose`.
//   Readers (cc-critic, cc-senior: a cc agent matching READONLY_AGENT_RE): `--tools Read,Grep,Glob,Bash
//   --strict-mcp-config --allowedTools Bash --disallowedTools Edit,Write,NotebookEdit` in place of the writer tool
//   flags, and no acceptEdits; they get the read-only guard (scratch footer, tamper and worktree check,
//   readonly_violation) and the verdict gate like an OpenCode critic. A reader also gets its role contract:
//   `--append-system-prompt-file <out>.contract.md` (removed when the run ends) right after --settings, the body (frontmatter stripped) of
//   <ORCH_HOME or home>/.claude/agents/<role>.md (cc-critic → critic.md, cc-senior → senior.md), and a read-only fence
//   footer. A missing or empty contract file skips the hop (reason and receipt note `cc-no-contract: <file>`, no attempt
//   used), so the chain falls back to the OpenCode reader; a reader never runs contract-less. Plus `--resume <id>` for --session and the
//   automatic resume. Hook-free: the owner's
//   Stop hooks (an asyncRewake peer-mail wake, the repo's learning hooks) would keep a finished run alive and dirty the
//   worktree; the child env also gets PEER_WAKE_MAX_MIN=0 (overriding any inherited value) as a backstop. Never `--bare`
//   (it refuses the OAuth subscription login). Session, final text, tokens and
//   cost come from the stream-json `session_id` / `result` events; with no `result` event (timeout, kill) tokens are the
//   sum of the `assistant` events' message.usage, each message id counted once. Timeout, idle, BelowNormal, the proc-tree
//   sweep, signals, --stream, --out and --report behave as for an OpenCode agent. A Claude usage/rate limit is classified
//   quota / rate-limit, so --fallback moves on. Pool health keys a cc agent by its name; the cc agents are ONE group
//   (one subscription): a limit on any of them marks every cc.models key down with the same reset (the 5-hour reset in
//   the message, else now + 5 h), any live cc-* quota / rate-limit mark holds every cc agent down (a dropped /
//   provider-error mark holds only its own key), and an answer clears the group except marks written after the
//   answering run started. A lone reader whose only hop was a ccread slot timeout ends with exit "cc-slot-timeout"
//   (status 6, as no-healthy-pool). Desk and board treat cc-* agents as paid (receipt free-ness and the verdict gate),
//   and the desk verdicts a cc-critic run-done like a critic's.
//   Slots: at most `cc.max_workers` (usage-limits.json, default 1) cc writers at once machine-wide (lock dirs
//   `provider-cc-<i>`; a waiting writer waits and never fails), and at most `cc.max_readers` (default 1) cc readers
//   (`provider-ccread-<i>`); the two caps are independent. A reader also takes the machine worker slot as every run
//   does. A reader that waited `cc.reader_wait_min` (default 10) minutes for `ccread` gives up: the chain skips to
//   the next agent without using an attempt, the hop's reason is `cc-slot-timeout: ...`, and the final receipt
//   carries it in a `notes` array (errors, too, when no agent ran). Polling: ORCH_CC_POLL_MS, default 3000. The cc
//   agents are not in any CHAINS role: name them with --agent (or see pace-aware routing below).
// - Detached runs (detachRun): a cc agent run (or any run with --detach) survives its launcher. The launching oc-worker
//   re-spawns itself (same argv, env marker ORCH_DETACHED_CHILD=1) in a new session and process group (POSIX setsid),
//   stdin ignored, the child's stderr to <out>.detached.log and its stdout to <out>.detached.out (<out> is the --out path,
//   or its default beside the prompt). The launcher prints `oc-worker: detached run pid <n>, log <path>` on stderr, relays
//   new log bytes to its own stderr live (poll ~1 s, ORCH_DETACHED_POLL_MS), then on child exit writes only the unseen
//   remainder plus the child's stdout, and exits with the child's code: a foreground caller sees the
//   same output and status. SIGTERM / SIGINT / SIGHUP to the launcher exit it (143 / 130 / 129) WITHOUT signalling the
//   child, so a Claude Code session that ends its turn no longer kills the run; signal the child pid to stop the run.
//   --no-detach runs in process (the old behaviour). Windows never detaches. OpenCode agents detach only with --detach.
// - Auto tries Codex writers and Claude reviewers first. --writer cc-worker puts Codex first for review.
//   Only an over pace drops a subscription. ORCH_SUBSCRIPTION_FIRST=0 restores the previous policy.
//   A non-ses_ --role session resumes Claude. Desk pins Codex threads with --agent and --session.
//   Pool profile pinning applies only to `--role` launches: `--agent`/`--fallback` bypass the profile and run
//   the named agents regardless of the stream's `pool_profile`. Use `--role` to pin a stream to one harness.
//   With --vision (or an image Mandate) cc-worker counts as vision-capable; a first hop that is not the agent
//   gets cc_pace {state, weekly, projected, at, prepended, role, shadow} (role: the --role, null for --agent) and
//   go_pace {state, mode, line, at, reason, reordered, would_chain} (go-pacing G4b shadow: read once per launch
//   from go-pace-state.json, never fails the run; `ORCH_NO_GO_PACE=1` → `off`; no state file → `unknown`.
//   Shadow only: never routes; mode `on` records reordered/would_chain from the Go tail step).
//   A detached child takes the launcher's read and chain (env ORCH_PACE_DECISION) and never reads again.
//   ORCH_PACE_BIN overrides the cc-pace.mjs path (tests).
// - Kaggle box (bin/kaggle-probe.mjs + bin/kaggle-wake.mjs): the Kaggle agents are in no static CHAINS role.
//   For a `--role worker|critic` launch (no --session, auto or opencode profile, not --vision), the launcher probes
//   the box once. A responding box follows subscription agents. Without a subscription it heads the worker
//   chain and sits second in the critic chain. `--kaggle` first
//   wakes a cold box (`kq start`, then polls health up to ORCH_KAGGLE_WAKE_TIMEOUT_MIN, default 240) and routes
//   the same way once it answers; `--no-kaggle` / ORCH_NO_KAGGLE=1 opts out. The decision rides the detached
//   child's ORCH_PACE_DECISION with the chain. Receipt `kaggle` records {up, routed, wake}.
// Exit: 0 finished, 3 no final text, 4 timeout, 5 opencode error, 6 every pool in the chain known-down, 7 board
// attach refused (--ticket), 8 model not allowed by provider policy (`ignored`; unreadable providers.json; model unresolvable while any provider is restricted; `free-only`
// and not on the allowlist), 10 stale or dirty tree (fresh --stream worker refused before queued/spawn).
//   Also 143 / 130 / 129: killed by SIGTERM / SIGINT / SIGHUP (receipt exit "killed").
import "./no-window.mjs"; // hide console windows of every child process (Windows)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { gate } from "./verdict-gate.mjs";
import { watch, processStart } from "./proc-tree.mjs";
import { suiteLockState } from "./suite-lock-state.mjs";
export { suiteLockState };
import { diff, homeDir } from "./install.mjs";
import { agentModel, classify, isDown, isPolicyFree, markDown, markGroupDown, markUp, modelAllowed, policyReason, providerOf, hasRestrictivePolicy, readHealth, isCcPool } from "./pool-health.mjs";
import crypto from "node:crypto";
import { appendEvent, atomicWrite, streamsDir, checkName } from "./handoff.mjs";
import { workerOutcome } from "./outcome.mjs";
import { subscriptionFirst, CHAINS, chainFor, PROFILES, profileChain, POOL_PROFILES, KAGGLE_AGENTS, withKaggleAgent } from "./chains.mjs";
import { readCodexPace } from "./codex-pace.mjs";
import { readPace, readGoPace, paceChain, ccPaceRecord, goPaceRecord, pacedChain, PACE_POLICY } from "./pace-read.mjs";
import { probeKaggle, isKaggleModel, isKaggleAgent, kaggleModelId, slotConfigOverride } from "./kaggle-probe.mjs";
import { ensureKaggleUp } from "./kaggle-wake.mjs";
import { readSample, slotConfig, allowedSlots, decisionLog, heldCount, readClearState, writeClearState, nvidiaCapNow, recordNvidia429 } from "./slots.mjs";
import { allowedRoots, findMain, gitStatusZ, parseStatusZ, footer, mergeEditFence, foldEscapes, finalizeEscapes, hasCompletedWrite } from "./worktree-fence.mjs";

export const FOOTER = `

---
Run constraints (from the orchestrator):
- You are running headless. Nobody can answer questions mid-run. If you cannot proceed without a decision,
  stop and make your final message start with: RESULT: BLOCKED: question — <one specific question>
- Stay inside the working directory you were started in. Never push, merge, deploy, or touch other worktrees.
- Your final message is saved verbatim for the orchestrator. Make its first line the status line your role defines
  (RESULT: ... for workers, VERDICT: ... for critics).
- Workers: The first line of your final reply is exactly \`RESULT: DONE\` or \`RESULT: BLOCKED: <reason>\`: capitals, with no markdown, emoji, quote or prefix. The parser is case-sensitive, and anything else counts as an error.`;

export const READONLY_AGENT_RE = /^((?:cc|codex)-)?(critic|senior|scout|explorer)(-|$)/;
// Agents the verdict gate judges (OpenCode critic/senior and their headless Claude twins).
export const VERDICT_AGENT_RE = /^((?:cc|codex)-)?(critic|senior)/;

// A writer worker: not read-only (critic/senior/scout/explorer, with or without cc-), name matches
// /^((?:cc|codex)-)?worker/ (desk.mjs isWorkerAgent), and the launch's --role if any is not a read-only role
// (CHAINS.scout falls back to worker-nvidia, so a scout run on that agent stays exempt).
export function isWriterWorkerAgent(agent, role) {
  if (!agent || READONLY_AGENT_RE.test(agent)) return false;
  if (!/^((?:cc|codex)-)?worker/.test(agent)) return false;
  if (role && READONLY_AGENT_RE.test(role)) return false;
  return true;
}

// Static list of known vision-capable models (must match router-health.mjs VISION_CAPABLE_MODELS)
const VISION_CAPABLE_MODELS = new Set([
  "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia/qwen/qwen4-35b-a3b",
  "opencode-go/muse-spark-1.3-contributor",
  "opencode-go/muse-spark-1.2-contributor",
]);

// Check if a model is vision-capable
function isVisionCapable(model) {
  return VISION_CAPABLE_MODELS.has(model);
}

// Check if agent frontmatter has vision: true
function agentHasVision(agent) {
  const dirs = [path.join(process.env.ORCH_HOME || os.homedir(), ".config", "opencode", "agents"),
    path.join(process.env.ORCH_HOME || os.homedir(), ".config", "opencode", "agent")];
  for (const d of dirs) {
    try {
      const fm = fs.readFileSync(path.join(d, `${agent}.md`), "utf8").split(/\r?\n---/)[0];
      const m = fm.match(/^vision:\s*(true|false)/m);
      if (m) return m[1] === "true";
    } catch {}
  }
  return false;
}

// Image detection for auto-vision mode
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".tiff", ".ico"]);
const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10MB per image
const MAX_TOTAL_SIZE = 50 * 1024 * 1024; // 50MB total

// Check if a file path is an image (by extension)
function isImagePath(p) {
  const ext = path.extname(p).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

// Check if a string looks like a base64 data URL with image MIME type
function isImageDataUrl(s) {
  return /^data:image\/(png|jpeg|jpg|gif|webp|bmp|svg\+xml);base64,/.test(s.trim());
}

// Check if a URL has an image MIME type via HEAD request (with timeout)
async function isImageUrl(urlStr) {
  try {
    const url = new URL(urlStr);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    // Quick extension check first
    if (isImagePath(url.pathname)) return true;
    // HEAD request to verify content-type
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(urlStr, { method: "HEAD", signal: controller.signal });
    clearTimeout(timeout);
    const ct = res.headers.get("content-type") || "";
    return ct.startsWith("image/");
  } catch {
    return false;
  }
}

// Scan text for image references (file paths, data URLs, HTTP URLs)
async function detectImagesInText(text, workDir) {
  const images = [];
  let totalSize = 0;

  // Pattern 1: File paths with image extensions (relative to workDir or absolute)
  const filePathRegex = /(?:^|\s)([~\/][\w\-\.\/]*?(?:\.png|\.jpg|\.jpeg|\.gif|\.webp|\.bmp|\.svg|\.tiff|\.ico))\b/gim;
  let match;
  while ((match = filePathRegex.exec(text)) !== null) {
    const p = match[1].replace(/^~/, os.homedir());
    const absPath = path.isAbsolute(p) ? p : path.resolve(workDir, p);
    try {
      const stat = fs.statSync(absPath);
      if (stat.isFile() && stat.size <= MAX_IMAGE_SIZE) {
        images.push({ type: "file", path: absPath, size: stat.size });
        totalSize += stat.size;
      }
    } catch {}
  }

  // Pattern 2: Base64 data URLs
  const dataUrlRegex = /data:image\/(png|jpeg|jpg|gif|webp|bmp|svg\+xml);base64,/g;
  while ((match = dataUrlRegex.exec(text)) !== null) {
    // Estimate size from base64 length (roughly 3/4 of base64 string)
    const base64Part = text.slice(match.index + match[0].length, match.index + match[0].length + 200);
    const estimatedSize = Math.floor(base64Part.length * 0.75);
    if (estimatedSize <= MAX_IMAGE_SIZE) {
      images.push({ type: "data-url", mime: `image/${match[1]}`, estimatedSize });
      totalSize += estimatedSize;
    }
  }

  // Pattern 3: HTTP/HTTPS URLs (we'll verify async)
  const urlRegex = /https?:\/\/[^\s\)\]\}]+/g;
  while ((match = urlRegex.exec(text)) !== null) {
    const url = match[0].replace(/[.,;:]+$/, ""); // strip trailing punctuation
    if (await isImageUrl(url)) {
      images.push({ type: "url", url });
    }
  }

  return { images, totalSize, overLimit: totalSize > MAX_TOTAL_SIZE };
}

// Usage is the header comment block of this file, so it cannot drift out of date.
export function usage() {
  const src = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split(/\r?\n/);
  const out = [];
  for (let i = src[0]?.startsWith("#!") ? 1 : 0; i < src.length && src[i].startsWith("//"); i++) {
    out.push(src[i].replace(/^\/\/ ?/, ""));
  }
  return out.join("\n");
}

// Agents on Nvidia models (`worker-nvidia`, `worker-qwen4-free`, `critic-nvidia`, ...) get tighter stall
// defaults: idle-min 6 and unlimited resume. The profile is keyed on the MODEL (`nvidia/*`, from --model or
// the agent's pinned frontmatter) so a new Nvidia agent inherits it without a rename; the `-nvidia` name
// stays as a fallback for an agent whose frontmatter is not installed yet. Nvidia steps take 2-50 s with
// silences up to ~5 min, so idle-min 6 (the worst healthy silence is ~80 s) catches real stalls fast, and
// the same session (or the original prompt when no session exists yet) is retried until the task completes,
// with capped exponential backoff, never falling through to another pool. Explicit --idle-min / --resume
// flags always win; non-Nvidia agents keep idle 20 / resume 1. The check runs after `--role` expansion too
// (the agent is only known then).
function isNvidiaAgent(agent) {
  return typeof agent === "string" && /-nvidia$/.test(agent);
}

// Pure: the time the host spent asleep between two watchdog ticks, i.e. the tick gap
// minus the one tick (tickMs) that would have elapsed anyway. 0 when there was no sleep
// (gap <= tickMs) so a normal 5 s tick never extends the deadline. Testable without a
// real suspend.
export function sleepGapMs(lastTick, now, tickMs) {
  const slept = now - lastTick - tickMs;
  return slept > 0 ? slept : 0;
}
// Pure: how much of an observed `gapMs` of host-sleep time can be given back to the
// deadline, honoring the cap. Returns { add, total }: `add` is the ms to extend now (0
// when the cap is exhausted) and `total` is the new cumulative slept time. Testable
// without a real suspend, so the capped extension is covered at unit level.
export function sleepExtensionMs(totalSleptMs, gapMs, capMs) {
  const add = Math.max(0, Math.min(Math.max(gapMs, 0), capMs - totalSleptMs));
  return { add, total: totalSleptMs + add };
}
// Pure: capped exponential backoff for resume waits. `attempt` is the number of prior resumes
// (0 for the first retry). Returns baseMs * 2^attempt, capped at maxMs. No randomness: the delay
// is deterministic and grows with each resume, so the unlimited loop never hammers Nvidia.
export function resumeBackoffMs(attempt, { baseMs = 30_000, maxMs = 5 * 60_000 } = {}) {
  return Math.min(baseMs * Math.pow(2, Math.max(0, Number(attempt) || 0)), maxMs);
}
// The watchdog ticks every 5 s; sleepGapMs subtracts exactly one tick so a normal tick
// never counts as sleep.
const WATCHDOG_MS = 5000;
// The most a run's deadline may be pushed back for host sleep, so a machine that sleeps
// all night still ends the run.
const MAX_SLEEP_EXTENSION_MS = 2 * 60 * 60_000;
// opts.pace: the pace object (or a function returning it, called at most once) used by `--role` expansion;
// opts.goPace: a function returning the Go pace record (read at most once via goPaceRead ??= readGoPace());
// opts.chain: an already-decided chain (the detached child). Neither given: today's chain, no pace read.
export function args(argv, opts = {}) {
  const a = { timeoutMin: 30, idleMin: undefined, resume: undefined, vision: false, graceMin: 15 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === "--agent") a.agent = v();
    else if (k === "--dir") a.dir = v();
    else if (k === "--prompt") a.prompt = v();
    else if (k === "--out") a.out = v();
    else if (k === "--session") a.session = v();
    else if (k === "--model") a.model = v();
    else if (k === "--kaggle-model") a.model = kaggleModelId(v()); // router mode swaps the loaded model on this request
    else if (k === "--kaggle-slot") a.kaggleSlot = v(); // box host kaggle-<slot>
    else if (k === "--kaggle") { a.kaggleWake = true; a.kaggleDisabled = false; } // wake a cold box, then route to it
    else if (k === "--no-kaggle") { a.kaggleWake = false; a.kaggleDisabled = true; } // never route to (or wake) the box
    else if (k === "--persistent") { a.persistent = true; } // drain a Kaggle queue via kq-serve.mjs instead of a single run
    else if (k === "--ticket") a.ticket = v();
    else if (k === "--owner") a.owner = v();
    else if (k === "--stream") a.stream = v();
    else if (k === "--title") a.title = v();
    else if (k === "--report") a.report = v();
    else if (k === "--timeout-min") a.timeoutMin = Number(v());
    else if (k === "--idle-min") { a.idleMin = Number(v()); a.idleMinSet = true; }
    else if (k === "--grace-min") a.graceMin = Number(v());
    else if (k === "--max-idle-min") { a.maxIdleMin = Number(v()); }
    else if (k === "--resume") { a.resume = Number(v()); a.resumeSet = true; }
    else if (k === "--slots") a.slots = v();
    else if (k === "--fallback") a.fallback = v().split(",").map((x) => x.trim()).filter(Boolean).slice(0, 8);
    else if (k === "--role") a.role = v();
    else if (k === "--writer") a.writer = v();
    else if (k === "--vision") a.vision = true;
    else if (k === "--no-vision") a.vision = false; // explicit opt-out
    else if (k === "--detach") a.detach = true;
    else if (k === "--no-detach") a.detach = false;
    else throw new Error(`unknown flag ${k}`);
  }
  if (a.kaggleWake === undefined) a.kaggleWake = false;
  if (a.kaggleDisabled === undefined) a.kaggleDisabled = process.env.ORCH_NO_KAGGLE === "1";
  if (a.persistent === undefined) a.persistent = false;
  if (a.persistent && !a.queue && !a.stream) throw new Error("--persistent needs --queue or --stream");
  // pool profile: ORCH_POOL_PROFILE wins, else the --stream pointer's pool_profile field, else `auto`
  // (a missing pointer reads as `auto` — backward compatible). When the pointer exists but cannot be
  // read or parsed, refuse to launch (exit 2) rather than silently falling back to auto and re-enabling
  // cross-harness hopping. An invalid value is a usage error.
  let profile = "auto";
  if (process.env.ORCH_POOL_PROFILE === undefined && a.stream) {
    // Validate the stream name before joining it into a path.
    checkName(a.stream);
    const streamPath = path.join(streamsDir(), `${a.stream}.json`);
    if (fs.existsSync(streamPath)) {
      let raw;
      try { raw = fs.readFileSync(streamPath, "utf8"); } catch {
        throw new Error(`stream ${a.stream} pointer is unreadable — refusing to launch`);
      }
      let s;
      try { s = JSON.parse(raw); } catch {
        throw new Error(`stream ${a.stream} pointer is not valid JSON — refusing to launch`);
      }
      profile = s.pool_profile ?? "auto";
    }
  }
  if (process.env.ORCH_POOL_PROFILE !== undefined) profile = process.env.ORCH_POOL_PROFILE;
  if (!POOL_PROFILES.includes(profile)) throw new Error(`invalid pool profile ${JSON.stringify(profile)}; expected ${POOL_PROFILES.join(", ")}`);
  a.poolProfile = profile;

  // --role <name> expands to --agent <first> --fallback <rest>. Under `claude`/`opencode` the chain comes from
  // PROFILES[profile][role] and cc is never prepended; under `auto` it is CHAINS[role] plus today's pace prepend.
  // A detached child keeps the launcher's chain (opts.chain) and never re-reads the pace or the profile.
  if (a.role) {
    if (!Object.hasOwn(CHAINS, a.role)) throw new Error(`unknown role ${a.role}; known roles: ${Object.keys(CHAINS).join(", ")}`);
    const codexPace = () => typeof opts.codexPace === "function" ? opts.codexPace() : opts.codexPace ?? readCodexPace();
    if (a.agent || a.fallback) throw new Error("--role may not be combined with --agent or --fallback");
    let chain;
    if (Array.isArray(opts.chain) && opts.chain.length) {
      chain = [...opts.chain]; // detached child: the launcher's decision, never a second pace read
    } else if (a.poolProfile !== "auto") {
      if (a.poolProfile === "codex") {
        chain = profileChain("codex", a.role);
      } else if (a.poolProfile === "claude") {
        // One pool only: scout/orchestrator under claude have no cc twin → empty chain → exit 6
        // no-healthy-pool at launch instead of hopping to the OpenCode pools.
        chain = profileChain(a.poolProfile, a.role);
        a.pacePrepended = false;
        a.goRoute = { reordered: false, would_chain: null };
        // Claude pace over on a claude-pinned stream: no cc agent is available, so refuse with a
        // no-healthy-pool receipt instead of hopping to OpenCode. --role launches only (opts.pace
        // is undefined for detached children and --agent launches, which bypass the profile).
        const pace = typeof opts.pace === "function" ? opts.pace() : opts.pace;
        if (pace && pace.state === "over") {
          chain = [];
          a.claudePaceOver = true;
        }
      } else {
        // opencode: today's CHAINS, cc agents never prepended, but Go-pace reorder still applies.
        chain = profileChain("opencode", a.role);
        const pace = typeof opts.pace === "function" ? opts.pace() : opts.pace;
        const goPace = typeof opts.goPace === "function" ? opts.goPace() : opts.goPace;
        const route = pacedChain(a.role, chain, { cc: pace, go: goPace, session: false, profile: "opencode" });
        chain = route.chain;
        a.pacePrepended = route.prepended === true;
        a.goRoute = { reordered: route.reordered === true, would_chain: route.would_chain };
      }
    } else {
      chain = a.session ? profileChain("opencode", a.role) : chainFor(a.role);
      if (Object.hasOwn(PACE_POLICY, a.role) && a.session && !a.session.startsWith("ses_")) {
        // A non-`ses_` session is a Claude Code session (a cc-* round): resume it on the role's cc agent (rule 5, same
        // agent and session) whatever the pace; fallback hops start fresh OpenCode sessions. Not a pace decision.
        const cc = PACE_POLICY[a.role];
        if (chain[0] !== cc) chain = [cc, ...chain];
      } else if (!a.session) {
        const pace = typeof opts.pace === "function" ? opts.pace() : opts.pace;
        const goPace = typeof opts.goPace === "function" ? opts.goPace() : opts.goPace;
        const codex = subscriptionFirst() && ["worker", "worker-strong", "critic"].includes(a.role) ? codexPace() : null;
        const route = pacedChain(a.role, chain, { cc: pace, codex, writer: a.writer, go: goPace, session: false });
        chain = route.chain;
        a.pacePrepended = route.prepended === true;
        a.goRoute = { reordered: route.reordered === true, would_chain: route.would_chain };
      }
    }
    a.agent = chain[0];
    a.fallback = chain.slice(1);
    if (!a.agent && a.poolProfile !== "auto") {
      // An empty profile chain is not a usage error: runChain turns it into exit 6 no-healthy-pool so the
      // stream never hops to another harness.
      a.emptyChain = true;
    }
  }

  // Nvidia runs (any agent pinned to an `nvidia/*` model, or a `*-nvidia` agent) get tighter stall defaults:
  // idle-min 6 and unlimited resume. Explicit flags win.
  if (isNvidiaAgent(a.agent) || isNvidiaModel(a.model || agentModel(a.agent))) {
    if (!a.idleMinSet) a.idleMin = 6;
    // Unlimited same-session Nvidia recovery: no attempt counter may terminate it. --resume 0 still disables.
    if (!a.resumeSet) a.resume = Infinity;
  } else if (isKaggleAgent(a.agent) || isKaggleModel(a.model)) {
    // The box swaps a model in on the first request (minutes of silence) and runs ~10-20 tok/s: patient idle window.
    if (!a.idleMinSet) a.idleMin = 40;
    if (!a.resumeSet) a.resume = 1;
  } else {
    if (!a.idleMinSet) a.idleMin = 20;
    if (!a.resumeSet) a.resume = 1;
  }

  if (!a.persistent) {
    for (const req of ["dir", "prompt"]) if (!a[req]) throw new Error(`--${req} is required`);
    if (!a.agent && !a.emptyChain) throw new Error("--agent is required");
  }
  if (a.ticket && !a.owner) throw new Error("--ticket needs --owner");

  a.out ||= path.join(path.dirname(path.resolve(a.prompt)), `${a.agent}-out.md`);

  // Auto-detect images in prompt/mandate and enable vision if found (unless --no-vision was explicit)
  // We do this after parsing so --no-vision can override
  const visionExplicitlySet = argv.includes("--vision") || argv.includes("--no-vision");
  if (!visionExplicitlySet && a.prompt) {
    const promptText = fs.readFileSync(a.prompt, "utf8");
    // Run detection synchronously for file paths and data URLs; URL check is async but we can defer
    const fileAndDataImages = detectImagesInTextSync(promptText, a.dir);
    if (fileAndDataImages.images.length > 0) {
      a.vision = true;
      a.autoVision = true;
      a.autoVisionImages = fileAndDataImages.images;
      a.autoVisionTotalSize = fileAndDataImages.totalSize;
    }
  }
  return a;
}

// Synchronous version for file paths and data URLs (URL HEAD requests are async, skip for auto-detection)
function detectImagesInTextSync(text, workDir) {
  const images = [];
  let totalSize = 0;

  // Match: absolute paths (/path), home paths (~/path), and relative paths (path/to/file.png)
  // Relative paths must contain at least one / and end with image extension
  // Allow preceding: whitespace, backtick, (, [, { (common in markdown/code)
  const filePathRegex = /(?:^|[\s`\(\[\{])((?:~\/|\/)?[\w\-\.\/]*\/[\w\-\.]*?(?:\.png|\.jpg|\.jpeg|\.gif|\.webp|\.bmp|\.svg|\.tiff|\.ico))\b/gim;
  let match;
  while ((match = filePathRegex.exec(text)) !== null) {
    const p = match[1].replace(/^~/, os.homedir());
    const absPath = path.isAbsolute(p) ? p : path.resolve(workDir, p);
    try {
      const stat = fs.statSync(absPath);
      if (stat.isFile() && stat.size <= MAX_IMAGE_SIZE) {
        images.push({ type: "file", path: absPath, size: stat.size });
        totalSize += stat.size;
      }
    } catch {}
  }

  const dataUrlRegex = /data:image\/(png|jpeg|jpg|gif|webp|bmp|svg\+xml);base64,/g;
  while ((match = dataUrlRegex.exec(text)) !== null) {
    const base64Part = text.slice(match.index + match[0].length, match.index + match[0].length + 200);
    const estimatedSize = Math.floor(base64Part.length * 0.75);
    if (estimatedSize <= MAX_IMAGE_SIZE) {
      images.push({ type: "data-url", mime: `image/${match[1]}`, estimatedSize });
      totalSize += estimatedSize;
    }
  }

  // Heuristic: HTTP/HTTPS/www URLs — treat as potential images (no HEAD request in sync mode)
  // Matches http://, https://, or www. URLs
  const urlRegex = /(?:https?:\/\/|www\.)[^\s\)\]\}]+/gim;
  while ((match = urlRegex.exec(text)) !== null) {
    let url = match[0].replace(/[.,;:]+$/, "");
    // Normalize www. to https:// for consistency
    if (url.startsWith("www.")) url = "https://" + url;
    // Skip obvious API/non-image endpoints
    if (/^https?:\/\/(?:api\.|graphql|webhook|webhooks|callback|oauth|auth|token|health|metrics|status|version|ping)\b/i.test(url)) {
      continue;
    }
    // Flag as potential image if:
    // - Has image extension, OR
    // - Known image host patterns, OR
    // - Generic web URL (user may want visual evaluation)
    // Only skip if it's clearly an API endpoint
    const isLikelyImage = /\.(?:png|jpg|jpeg|gif|webp|bmp|svg|tiff|ico)(?:\?|$)/i.test(url) ||
                          /(?:cdn|images|img|assets|media|static|photos|pictures|avatars|thumbnails)\./i.test(url);
    // Be permissive: flag generic URLs too (user asked for visual eval)
    // Only exclude obvious API patterns
    const isApi = /\/api\/|\/v\d+\/|\/graphql|\.json$/i.test(url);
    if (isLikelyImage || !isApi) {
      images.push({ type: "url", url, estimatedSize: 0 });
    }
  }

  return { images, totalSize, overLimit: totalSize > MAX_TOTAL_SIZE };
}

export function opencodeBin() {
  const env = process.env.OPENCODE_BIN;
  if (env && /\.m?js$/.test(env)) return { cmd: process.execPath, pre: [env], shell: false }; // tests: fake opencode
  if (env) return { cmd: env, shell: false };
  const exe = path.join(process.env.APPDATA || "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
  if (process.platform === "win32") {
    if (fs.existsSync(exe)) return { cmd: exe, shell: false };
    // Never fall back to `opencode.cmd` via a shell: the Mandate travels in argv and cmd.exe would interpret it.
    throw new Error(`opencode.exe not found at ${exe}; set OPENCODE_BIN to the real opencode.exe`);
  }
  return { cmd: "opencode", shell: false };
}

// usage.mjs loadLimits(), imported once and lazily: usage.mjs pulls in node:sqlite, which an old Node build cannot
// load; then every limit below reads as its default. The file is re-read at every call, so an edit takes effect.
let loadLimitsFn = null, orchDir;
try {
  ({ loadLimits: loadLimitsFn, orchDir } = await import("./usage.mjs"));
} catch {}
const subscriptionLimit = (key, section = "cc") => {
  try {
    const l = loadLimitsFn ? loadLimitsFn() : null;
    return l?.[section]?.[key] ?? l?.[`${section}.${key}`];
  } catch {
    return undefined;
  }
};

const CODEX_MODELS_DEFAULT = Object.freeze({
  "codex-worker": null, "codex-worker-strong": null, "codex-critic": null, "codex-senior": null, "codex-scout": null,
});
const isCodexAgent = agent => Object.hasOwn(CODEX_MODELS_DEFAULT, agent);
function modelFor(agent, a, override) {
  if (override) return override;
  if (isCodexAgent(agent)) {
    const configured = subscriptionLimit("models", "codex")?.[agent];
    return (typeof configured === "string" && configured.trim()) || "codex-default";
  }
  return isCcAgent(agent) ? ccModelFor(agent, a) : agentModel(agent);
}

function codexBin() {
  const cmd = process.env.ORCH_CODEX_BIN || "codex";
  return /\.m?js$/.test(cmd) ? { cmd: process.execPath, pre: [cmd], shell: false } : { cmd, shell: false };
}

// The headless Claude Code agents and their models. `cc.models` in usage-limits.json is merged over the default;
// only keys starting "cc-" and non-empty string values count (the pool group and the read-only rule key on "cc-").
// Owner rule 2026-12-11: no subagent runs on Fable or Opus except the senior (cc-senior), so the strong worker and the
// headless critic default to Sonnet; a usage-limits.json override still wins.
export const CC_MODELS_DEFAULT = Object.freeze({ "cc-worker": "sonnet", "cc-worker-strong": "sonnet", "cc-critic": "sonnet", "cc-senior": "opus" });
export function ccModels() {
  const merged = { ...CC_MODELS_DEFAULT };
  const m = subscriptionLimit("models");
  if (m && typeof m === "object" && !Array.isArray(m)) {
    for (const [k, v] of Object.entries(m)) if (isCcPool(k) && typeof v === "string" && v.trim()) merged[k] = v.trim();
  }
  return merged;
}
// ORCH_CLAUDE_BIN overrides the binary (tests: a fake .mjs).
export const isCcAgent = (agent) => typeof agent === "string" && Object.hasOwn(ccModels(), agent);
// A cc reader (cc-critic, cc-senior, any configured read-only cc-* agent): read-only tools, the `ccread` slot.
export const isCcReader = (agent) => isCcAgent(agent) && READONLY_AGENT_RE.test(agent);
// The verdict gate's free-ness for a run. A cc agent bills the Claude subscription: paid, explicitly (it has no
// OpenCode pin, so the model lookup alone would only be false by accident).
export const gateFree = (a) => !isCodexAgent(a.agent) && !isCcAgent(a.agent) && (/-free$/.test(a.agent) || isKaggleAgent(a.agent) || isKaggleModel(a.model || "") || /^opencode\/.*-free$/.test(a.model || "") || isPolicyFree(a.model || agentModel(a.agent) || ""));
// The machine-wide provider slot of a cc agent: writers share `cc`, readers share `ccread` (not `cc-read`:
// providerHeld/providerHolders match the `provider-cc-` prefix, so `cc-read` dirs would count as writer slots).
export const ccSlotKey = (agent) => (isCcReader(agent) ? "ccread" : "cc");
// The model a cc agent runs: cc.models[agent]; cc-senior runs Opus (Fable denied by default, so no Fable-over
// exception is needed or honoured here).
export function ccModelFor(agent) {
  return ccModels()[agent] || "sonnet";
}
// --tools and permission flags: writers keep cc-worker's argv; readers get no Edit/Write and no acceptEdits.
export function ccToolArgs(agent) {
  if (isCcReader(agent)) return ["--tools", "Read,Grep,Glob,Bash", "--strict-mcp-config", "--allowedTools", "Bash", "--disallowedTools", "Edit,Write,NotebookEdit"];
  return ["--tools", "Read,Grep,Glob,Edit,Write,Bash", "--strict-mcp-config", "--permission-mode", "acceptEdits", "--allowedTools", "Bash"];
}
export const CC_SETTINGS = JSON.stringify({ disableAllHooks: true });
export function claudeBin() {
  const env = process.env.ORCH_CLAUDE_BIN;
  if (env && /\.m?js$/.test(env)) return { cmd: process.execPath, pre: [env], shell: false };
  return { cmd: env || "claude", shell: false };
}

// `cc.<key>` or `codex.<key>` from usage-limits.json (e.g. max_workers, max_readers): a positive integer, else `dflt`.
// Returns a synchronous cap reader (acquireProviderSlot asks it at every poll, so an edited file takes effect).
export function capReader(key, dflt = 1, section = "cc") {
  return () => {
    const n = Number(subscriptionLimit(key, section));
    return Number.isInteger(n) && n >= 1 ? n : dflt;
  };
}
// `cc.reader_wait_min` (default 10): how long a cc reader waits for `ccread` before its chain moves on.
export function ccReaderWaitMin(section = "cc") {
  const n = Number(subscriptionLimit("reader_wait_min", section));
  return Number.isFinite(n) && n > 0 ? n : 10;
}
// A cc reader gave up waiting for its `ccread` slot: runChain skips to the next agent (no attempt used).
export class CcSlotTimeout extends Error {}
// A cc reader whose role contract is missing: runChain skips to the next agent (no attempt used), never contract-less.
export class CcNoContract extends Error {}

// The role contract of a cc reader (cc-pacing-v2 A4 r2): the installed Claude Code agent file of its role,
// <ORCH_HOME or home>/.claude/agents/<agent without "cc-">.md (cc-critic → critic.md, cc-senior → senior.md; same home
// rule as install.mjs homeDir). `claude -p` gets only the short pointer prompt, so without this the run has no critic or
// senior contract (VERDICT first line, findings, BLAST RADIUS) and the verdict gate reads it INVALID.
export function ccContractFile(agent) {
  return path.join(process.env.ORCH_HOME || os.homedir(), ".claude", "agents", `${String(agent).replace(/^cc-/, "")}.md`);
}
/** The contract body (frontmatter stripped), or null when the file is missing, unreadable or has an empty body. */
export function ccContract(agent) {
  let text;
  try {
    text = fs.readFileSync(ccContractFile(agent), "utf8");
  } catch {
    return null;
  }
  const m = text.match(/^\uFEFF?---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/);
  const body = (m ? text.slice(m[0].length) : text).trim();
  return body ? body + "\n" : null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// Idle exemption: the suite-lock helpers live in ./suite-lock-state.mjs (imported above);
// oc-worker.mjs re-exports suiteLockState under the same name for its watchdog and tests.

// Idle exemption: commands that count as a running test. A hung test with no CPU advance is NOT live,
// so the hung-tool kill still covers a truly stuck `node --test`.
const TEST_RUNNER_RE = /(?:^|[\s\/;])(?:make\s+(?:check|test)|pytest(?:\s|$)|node\s+--test|vitest|npm\s+(?:run\s+)?test|affected-tests\.mjs\b[^\n]*?--run|ops\/train\.sh|verify-commit\.sh)/;

// utime+stime (clock ticks) of one pid from /proc, or null when unreadable. Null off Linux, so this
// check never exempts there (old behaviour).
function defaultCpuOf(pid) {
  if (process.platform !== "linux") return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    const utime = Number(rest[11]); // field 14 (fields 1-2 consumed: pid + (comm))
    const stime = Number(rest[12]); // field 15
    if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
    return utime + stime;
  } catch {
    return null;
  }
}

// Idle exemption: among `tracked` (proc-tree entries {pid, ppid, cmd}), the first test-runner
// descendant whose subtree CPU time (its own utime+stime plus its tracked live descendants') advanced
// since the previous sample, else null. `prev` maps pid -> last subtree total and is updated in place
// on every call (a first sample only records the baseline, never exempts); `cpuOf` and `alive` are
// injectable for tests. Only test-matching pids and their tracked descendants are ever read.
export function liveTestChild(tracked, { cpuOf = defaultCpuOf, prev = new Map(), alive: isAlive = alive } = {}) {
  try {
    const list = Array.isArray(tracked) ? tracked : [...(tracked || [])];
    const cands = list.filter((t) => t && Number.isInteger(t.pid) && typeof t.cmd === "string" && TEST_RUNNER_RE.test(t.cmd));
    if (!cands.length) return null;
    const kids = new Map();
    for (const t of list) {
      if (!t || !Number.isInteger(t.pid)) continue;
      if (!kids.has(t.ppid)) kids.set(t.ppid, []);
      kids.get(t.ppid).push(t);
    }
    const memo = new Map();
    const own = (pid) => {
      if (!memo.has(pid)) {
        let v = null;
        try {
          v = isAlive(pid) ? cpuOf(pid) : null;
        } catch {
          v = null;
        }
        memo.set(pid, v);
      }
      return memo.get(pid);
    };
    const subtree = (pid, seen = new Set()) => {
      if (seen.has(pid)) return null;
      seen.add(pid);
      let sum = 0;
      let any = false;
      const o = own(pid);
      if (typeof o === "number" && Number.isFinite(o)) {
        sum += o;
        any = true;
      }
      for (const k of kids.get(pid) || []) {
        const s = subtree(k.pid, seen);
        if (typeof s === "number") {
          sum += s;
          any = true;
        }
      }
      return any ? sum : null;
    };
    let found = null;
    for (const t of cands) {
      let liveNow = false;
      try {
        liveNow = isAlive(t.pid);
      } catch {
        liveNow = false;
      }
      if (!liveNow) continue;
      const cur = subtree(t.pid);
      const before = prev.get(t.pid);
      if (typeof cur === "number" && typeof before === "number" && cur > before) {
        found = t;
        break;
      }
    }
    const next = new Map();
    for (const t of cands) {
      const cur = subtree(t.pid);
      if (typeof cur === "number") next.set(t.pid, cur);
    }
    prev.clear();
    for (const [k, v] of next) prev.set(k, v);
    return found;
  } catch {
    return null;
  }
}

// Exported, test-replaceable priority setter: nice 10 for opencode children on non-win32.
export const prio = { set: (pid, n) => os.setPriority(pid, n) };
let prioWarned = false;

// Extra env for worker runs comes from <state>/worker-env.json: { "VAR": "value" }.
// Some MCP servers keep a locked dir under the session cwd unless told otherwise, which breaks
// `git worktree remove`; pointing them at a shared dir outside any repo is a config concern, not
// this script's. A var is set only when the environment does not already define it; "{state}"
// expands to the orchestrator state dir (<ORCH_HOME or home>/.config/orchestrator) and a value
// written as "{state}/..." is created as a directory. Missing/invalid file: env unchanged.
export function workerEnv(env = process.env) {
  const out = { ...env };
  const state = path.join(env.ORCH_HOME || os.homedir(), ".config", "orchestrator");
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(state, "worker-env.json"), "utf8"));
  } catch {
    return out;
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return out;
  for (const [k, v] of Object.entries(cfg)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== "string") continue;
    if (out[k] !== undefined && out[k] !== "") continue; // explicit (non-empty) env wins
    // {state}/x on Windows must come out as a real path (mixed separators confuse some tools).
    const value = v.includes("{state}") ? path.normalize(v.replaceAll("{state}", state)) : v;
    out[k] = value;
    if (v.startsWith("{state}/")) fs.mkdirSync(value, { recursive: true });
  }
  return out;
}

export function slotDir() {
  return path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "slots");
}

// mkdir is atomic: the first claimant of slot-N wins. A slot whose owner pid is dead is reclaimed.
//
// `acquireSlot(n, opts)` — fixed mode when `n` is an integer (legacy signature, WORKER_SLOTS/--slots).
// `acquireSlot(cfg, opts)` — dynamic mode when `cfg` is {mode, min, max} from slotConfig().
// Test injection via opts: sample (object/null/function returning one per poll), cfg, now (ms).
// Dynamic mode admits only slots 1..allowed; slots above min are gated by the burst guard.
// A decision log line is written on admission and whenever `allowed` changes (never every poll).
// `opts.agent`/`title`/`out` are written to the slot owner file so waiters can name holders.
// `opts.onWait(info)` is called (stderr line, registry update) each poll while no slot is free;
// info = { type: "worker", cap, mode, holders: [{pid, agent, title, out}] }.
export async function acquireSlot(nOrCfg, { pollMs = 3000, deadline = Infinity, pid = process.pid, sample: injectedSample, cfg: injectedCfg, now: injectedNow, state: injectedState, agent, title, out, onWait } = {}) {
  fs.mkdirSync(slotDir(), { recursive: true });
  const isDynamic = typeof nOrCfg === "object" && nOrCfg !== null && nOrCfg.mode;
  const cfg = isDynamic ? (injectedCfg || nOrCfg) : { mode: "fixed", n: nOrCfg };
  // The shared clear-state file holds machine-wide hysteresis: one process's not-clear
  // resets everyone's cold-start timer. When `state` is injected (tests) the file is
  // never touched; otherwise seed from it and re-read it each poll.
  const shared = !injectedState && cfg.mode === "dynamic";
  let state = injectedState || { clearSince: null };
  if (shared) state = readClearState(slotDir());
  let lastAllowed = null;
  let waitedSince = null; // ms when this run started waiting (null = not waiting right now)
  let claimedDir = null;
  for (;;) {
    const now = injectedNow !== undefined ? injectedNow : Date.now();
    let sample;
    if (isDynamic) {
      if (shared) state = readClearState(slotDir()); // re-read the shared file each poll
      if (typeof injectedSample === "function") sample = injectedSample();
      else sample = injectedSample !== undefined ? injectedSample : readSample();
    }
    const prevClearSince = state.clearSince;
    const { allowed, max, reason, state: newState } = allowedSlots(sample, cfg, state, now, heldCount());
    state = newState;
    if (shared && state.clearSince !== prevClearSince) {
      writeClearState(slotDir(), state); // write failures swallowed — never changes admission
    }
    if (allowed !== lastAllowed) {
      decisionLog({ allowed, held: heldCount(), sample, reason });
      lastAllowed = allowed;
    }
    for (let i = 1; i <= allowed; i++) {
      const d = path.join(slotDir(), `slot-${i}`);
      if (isDynamic && i > cfg.min && !burstGuardOk(now)) continue; // above the floor: one admission per 20 s (burst guard)
      try {
        fs.mkdirSync(d);
        fs.writeFileSync(path.join(d, "owner"), JSON.stringify({ pid, agent, title, out, since: new Date().toISOString() }));
        decisionLog({ allowed, held: heldCount(), sample, reason }); // admission
        claimedDir = d;
        break;
      } catch {
        let owner = null;
        try {
          owner = JSON.parse(fs.readFileSync(path.join(d, "owner"), "utf8"));
        } catch {}
        const age = Date.now() - fs.statSync(d).mtimeMs;
        if ((owner && !alive(owner.pid)) || (!owner && age > 60000)) fs.rmSync(d, { recursive: true, force: true });
      }
    }
    if (claimedDir) break;
    // No slot free this poll: report the wait (on entry and every poll thereafter; the caller throttles the
    // stderr line to once a minute, the registry update is cheap).
    if (waitedSince === null) waitedSince = now;
    const holders = slotHolders("slot");
    if (onWait) onWait({ type: "worker", cap: cfg.mode === "fixed" ? cfg.n : allowed, mode: cfg.mode, holders });
    if (now > deadline) {
      throw new Error(cfg.mode === "fixed"
        ? `no free worker slot (WORKER_SLOTS=${cfg.n})`
        : `no free worker slot (${reason})`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  // The release stays callable (`release()`, the legacy contract) and also carries the wait start
  // (`release.waitedSince`) so existing callers and the receipt's `queued_s` both work.
  const release = () => fs.rmSync(claimedDir, { recursive: true, force: true });
  release.release = release;
  release.waitedSince = waitedSince;
  return release;
}

// Read live holders of slot-<i> or provider-<name>-<i> dirs, returning {pid, agent, title, out} for each.
// A dir whose owner pid is dead (or that never got an owner file and is older than 60 s) is skipped.
function slotHolders(prefix) {
  const holders = [];
  let names;
  try { names = fs.readdirSync(slotDir()); } catch { return holders; }
  for (const n of names) {
    const re = prefix === "slot" ? /^slot-(\d+)$/ : new RegExp(`^provider-${prefix}-(\\d+)$`);
    const m = re.exec(n);
    if (!m) continue;
    const d = path.join(slotDir(), n);
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(path.join(d, "owner"), "utf8")); } catch {}
    if (!owner || !owner.pid || !alive(owner.pid)) continue;
    holders.push({ pid: owner.pid, agent: owner.agent || "-", title: owner.title || "-", out: owner.out || "-" });
  }
  return holders.sort((x, y) => x.pid - y.pid);
}

export const isNvidiaModel = (m) => typeof m === "string" && m.startsWith("nvidia/");

// Live holders of provider-<name>-* slots (queued event only; never reclaims).
export function providerHeld(provider) {
  let count = 0;
  let names;
  try { names = fs.readdirSync(slotDir()); } catch { return 0; }
  for (const n of names) {
    if (!n.startsWith(`provider-${provider}-`)) continue;
    let owner;
    try { owner = JSON.parse(fs.readFileSync(path.join(slotDir(), n, "owner"), "utf8")); } catch {}
    if (owner && owner.pid && alive(owner.pid)) count++;
  }
  return count;
}

// Live holders of provider-<name>-<i> dirs, oldest claim first (ties: lowest index). A dir whose owner pid is dead
// (or that never got an owner file and is older than 60 s) is reclaimed here. A young dir without an owner yet is a
// claim in progress: it counts as a holder, ranked last.
function providerHolders(provider) {
  const holders = [];
  let names;
  try { names = fs.readdirSync(slotDir()); } catch { return holders; }
  for (const n of names) {
    const m = new RegExp(`^provider-${provider}-(\\d+)$`).exec(n);
    if (!m) continue;
    const d = path.join(slotDir(), n);
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(path.join(d, "owner"), "utf8")); } catch {}
    let age = 0;
    try { age = Date.now() - fs.statSync(d).mtimeMs; } catch { continue; }
    if ((owner && !alive(owner.pid)) || (!owner && age > 60000)) {
      fs.rmSync(d, { recursive: true, force: true });
      continue;
    }
    const since = owner ? Date.parse(owner.since) : NaN;
    holders.push({ index: Number(m[1]), pid: owner?.pid, since: Number.isFinite(since) ? since : Infinity });
  }
  return holders.sort((x, y) => x.since - y.since || x.index - y.index);
}

// Machine-wide slot for one provider under slotDir()/provider-<name>-<i>: atomic mkdir, dead-owner reclaim.
// Admission is COUNT-based: a run is admitted only while the live holders number fewer than the cap, and then it
// takes any free index. So after a 429 lowers the cap, in-flight runs keep their slots (never revoked) and new runs
// queue until live holders < cap, whichever indexes are free. Race: after the mkdir the claimant re-reads the
// holders; it keeps its claim only if fewer than `cap` holders rank before it (oldest `since` first, ties by lowest
// index), otherwise it removes its dir and keeps waiting. The order is total and older holders always rank first,
// so simultaneous claimants cannot all back off, and an in-flight run is never displaced.
// `opts.agent`/`title`/`out` are written to the slot owner file; `opts.onWait(info)` is called each poll while waiting.
// Returns { release, index, cap, waitedSince }. Claimed before the machine slot and before the run's clock starts.
export async function acquireProviderSlot(provider, capOrFn, { pollMs = 3000, deadline = Infinity, pid = process.pid, agent, title, out, onWait } = {}) {
  fs.mkdirSync(slotDir(), { recursive: true });
  let waitedSince = null;
  for (;;) {
    const cap = typeof capOrFn === "function" ? capOrFn() : capOrFn; // a function is asked at every poll
    const holders = providerHolders(provider);
    if (holders.length < cap) {
      const taken = new Set(holders.map((h) => h.index));
      let i = 1;
      while (taken.has(i)) i++;
      const d = path.join(slotDir(), `provider-${provider}-${i}`);
      let claimed = false;
      try {
        fs.mkdirSync(d);
        claimed = true;
        fs.writeFileSync(path.join(d, "owner"), JSON.stringify({ pid, agent, title, out, since: new Date().toISOString() }));
      } catch {}
      if (claimed) {
        const rank = providerHolders(provider).findIndex((h) => h.index === i && h.pid === pid);
        if (rank >= 0 && rank < cap) return { index: i, cap, release: () => fs.rmSync(d, { recursive: true, force: true }), waitedSince };
        fs.rmSync(d, { recursive: true, force: true }); // lost the race: back off and keep waiting
      }
    }
    // No provider slot free this poll: report the wait (on entry and every poll thereafter).
    if (waitedSince === null) waitedSince = Date.now();
    const ph = slotHolders(provider);
    if (onWait) onWait({ type: provider, cap, mode: "fixed", holders: ph });
    if (Date.now() > deadline) throw new Error(`no free ${provider} slot (${provider.toUpperCase()}_SLOTS=${cap})`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

// Short box-wide lock around an above-floor admission: while a lock dir is held (or younger than 30 s)
// another admission is in progress; if any live slot was claimed within the last BURST_WINDOW_MS, deny
// this one. Slots 1..min are claimed without the guard.
const BURST_WINDOW_MS = 20000; // above the floor: one admission per 20 s

function burstGuardOk(now) {
  const lock = path.join(slotDir(), "admit.lock");
  let released;
  try {
    try {
      const st = fs.statSync(lock);
      if (Date.now() - st.mtimeMs > 30000) fs.rmSync(lock, { recursive: true, force: true });
    } catch {}
    fs.mkdirSync(lock);
    released = () => { try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} };
  } catch {
    return false; // lock held: treat as a concurrent recent admission
  }
  try {
    const cutoff = now - BURST_WINDOW_MS;
    let names;
    try { names = fs.readdirSync(slotDir()); } catch { return true; }
    for (const n of names) {
      if (!n.startsWith("slot-")) continue;
      let owner;
      try { owner = JSON.parse(fs.readFileSync(path.join(slotDir(), n, "owner"), "utf8")); } catch {}
      if (owner && owner.pid && alive(owner.pid)) {
        const since = Date.parse(owner.since);
        if (Number.isFinite(since) && since > cutoff) return false; // a recent admission above the floor
      }
    }
    return true;
  } finally {
    released();
  }
}

function killTree(child) {
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {}
  } else {
    try {
      process.kill(-child.pid, "SIGKILL"); // opencode runs detached, so it leads its own process group
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }
}

// Fold the JSON event stream into the final text, session, tokens and cost.
export function summarize(lines) {
  const s = { session: null, texts: new Map(), lastMessage: null, tokens: { input: 0, output: 0, reasoning: 0, cache_read: 0 }, cost: 0, errors: [] };
  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    s.session ||= e.sessionID || e.part?.sessionID || null;
    const p = e.part || {};
    if (e.type === "text" && p.text != null) {
      s.lastMessage = p.messageID;
      const list = s.texts.get(p.messageID) || [];
      list.push(p.text);
      s.texts.set(p.messageID, list);
    }
    if (e.type === "step_finish") {
      s.cost += p.cost || 0;
      const t = p.tokens || {};
      s.tokens.input += t.input || 0;
      s.tokens.output += t.output || 0;
      s.tokens.reasoning += t.reasoning || 0;
      s.tokens.cache_read += t.cache?.read || 0;
    }
    if (e.type === "error") s.errors.push(JSON.stringify(e.error || e).slice(0, 500));
  }
  const final = s.lastMessage ? s.texts.get(s.lastMessage).join("") : "";
  // Everything the agent said, in order — kept so a timeout does not throw away its findings.
  const all = [...s.texts.values()].map((parts) => parts.join("")).join("\n\n");
  return { session: s.session, final, all, tokens: s.tokens, cost: Number(s.cost.toFixed(6)), errors: s.errors };
}

// Fold Claude Code's `--output-format stream-json` lines into the same shape summarize() returns.
// The final text is the `result` event's `result`; an `is_error` result is an error (never a final message), so a
// usage limit reads as "no output yet" and the chain can move on. Tokens: input + cache creation as `input`, cache
// reads as `cache_read`; cost is `total_cost_usd`. The `result` event's usage is the source of truth; when no `result`
// event arrived (timeout, kill) the tokens are the `assistant` events' `message.usage`, each `message.id` counted once
// (stream-json repeats a message per content block), with the same mapping.
export function summarizeClaude(lines) {
  const s = { session: null, texts: [], final: "", tokens: { input: 0, output: 0, reasoning: 0, cache_read: 0 }, cost: 0, errors: [] };
  const addUsage = (t, u) => {
    t.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    t.output += u.output_tokens || 0;
    t.cache_read += u.cache_read_input_tokens || 0;
  };
  const seen = new Set();
  const fallback = { input: 0, output: 0, reasoning: 0, cache_read: 0 };
  let sawResult = false;
  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== "object") continue;
    s.session ||= e.session_id || null;
    if (e.type === "assistant" && Array.isArray(e.message?.content)) {
      const t = e.message.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("");
      if (t) s.texts.push(t);
    }
    if (e.type === "assistant" && e.message?.usage && typeof e.message.usage === "object") {
      const id = e.message.id;
      if (!id || !seen.has(id)) {
        if (id) seen.add(id);
        addUsage(fallback, e.message.usage);
      }
    }
    if (e.type === "result") {
      sawResult = true;
      if (e.session_id) s.session = e.session_id;
      addUsage(s.tokens, e.usage || {});
      s.cost += Number(e.total_cost_usd) || 0;
      const text = typeof e.result === "string" ? e.result : "";
      if (e.is_error) {
        s.errors.push((text || e.subtype || "claude error").slice(0, 500));
        // the limit/error message also arrives as the last assistant text: it is not the agent's work
        while (s.texts.length && text && s.texts[s.texts.length - 1] === text) s.texts.pop();
      } else if (text) s.final = text;
    }
  }
  if (!sawResult) s.tokens = fallback;
  return { session: s.session, final: s.final, all: s.texts.join("\n\n"), tokens: s.tokens, cost: Number(s.cost.toFixed(6)), errors: s.errors };
}

export function summarizeCodex(lines) {
  const s = summarize([]);
  const messages = [];
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e) continue;
    const model = e.model ?? e.payload?.model ?? e.turn?.model ?? e.item?.model ?? e.usage?.model;
    if (typeof model === "string" && model) s.model = model;
    if (e.type === "thread.started") s.session = e.thread_id;
    if (e.type === "item.completed" && e.item?.type === "agent_message") messages.push(e.item.text);
    if (e.type === "turn.completed" && e.usage) {
      s.tokens.input += e.usage.input_tokens || 0;
      s.tokens.output += e.usage.output_tokens || 0;
      s.tokens.cache_read += e.usage.cached_input_tokens || 0;
      s.tokens.reasoning += e.usage.reasoning_output_tokens || 0;
    }
    if (e.type === "turn.failed" || e.type === "error") {
      const detail = e.error?.message ?? e.message ?? e.error ?? e.type;
      s.errors.push([e.error?.code ?? e.code, typeof detail === "string" ? detail : JSON.stringify(detail)].filter(Boolean).join(" ").slice(0, 500));
    }
  }
  s.final = messages.at(-1) || "";
  s.all = messages.join("\n\n");
  return s;
}

// Record observations as they arrive so a long or interrupted run cannot refresh an old window on exit.
function captureCodexUsage(line) {
  try {
    const e = JSON.parse(line);
    const p = e.payload ?? e;
    const rate_limits = p.rate_limits ?? e.rate_limits ?? e.usage?.rate_limits ?? p.token_count?.rate_limits;
    const token_count = p.token_count ?? e.usage?.token_count ?? (p.type === "token_count" ? p.info : undefined);
    if (!rate_limits && !token_count) return;
    fs.mkdirSync(orchDir(), { recursive: true });
    fs.appendFileSync(path.join(orchDir(), "codex-usage.jsonl"),
      JSON.stringify({ at: e.timestamp ?? new Date().toISOString(), rate_limits, token_count }) + "\n");
  } catch {} // Telemetry is best effort.
}

export function statusLine(text) {
  const m = String(text || "").match(/^\s*((?:RESULT|VERDICT):.*)$/m);
  return m ? m[1].trim().slice(0, 200) : "";
}

// Live progress (stderr only — stdout stays the one receipt JSON line). progressLine formats one
// agent event as a short `[Nm] ...` line; the attempt loop writes it with one process.stderr.write,
// and the watchdog prints a heartbeat when nothing was printed for the quiet window. Pure.
const PROGRESS_MAX = 120;

// Obvious secrets in a shown command are replaced with `***`. Never the tool's output, only the
// input summary progressLine already selected — masking is a second fence on that string.
export function maskSecrets(s) {
  return String(s)
    .replace(/[Bb]earer\s+[^\s'";]+/g, "Bearer ***")
    .replace(/[Aa]uthorization\s*:\s*[^\s'";]+/g, "Authorization: ***")
    .replace(/\b(sk-[A-Za-z0-9_-]{4,}|ghp_[A-Za-z0-9_]{4,}|gho_[A-Za-z0-9_]{4,}|xox[bap]-[A-Za-z0-9-]+)\b/g, "***")
    .replace(/((?:[A-Za-z0-9_]*?(?:KEY|TOKEN|SECRET|PASSWORD))\s*=\s*["']?)([^"'\s;]+)/gi, "$1***");
}

function progressFormat(elapsedMs, body) {
  const min = progressMinutes(elapsedMs);
  const line = `[${min}m] ${body}`.replace(/\s+/g, " ").trim();
  return line.length > PROGRESS_MAX ? line.slice(0, PROGRESS_MAX - 1) + "…" : line;
}

// First renderable input of a tool call: a command, path or pattern — never the tool's output,
// and never a raw input dump: inputs can hold file contents or a subagent prompt, so without a
// recognised field the line shows the tool name alone.
function toolInputSummary(input) {
  if (input == null) return "";
  if (typeof input === "string") return input;
  if (typeof input !== "object") return String(input);
  for (const k of ["command", "cmd", "path", "file_path", "file", "filePath", "pattern", "query", "url"]) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

export function progressLine(event, { elapsedMs = 0, agentKind = "opencode" } = {}) {
  if (!event || typeof event !== "object") return null;
  void agentKind; // opencode and claude shapes are told apart by their fields, not the caller
  const type = event.type;
  if (type === "step_start" || type === "step_finish") return null;
  if (type === "result" || type === "system" || type === "system-init") return null; // never echo final text
  if (type === "tool_use") {
    const part = event.part || {};
    const tool = typeof part.tool === "string" ? part.tool : null;
    if (!tool) return null;
    const summary = maskSecrets(toolInputSummary(part.state && part.state.input));
    return progressFormat(elapsedMs, summary ? `tool ${tool}: ${summary}` : `tool ${tool}`);
  }
  if (type === "text") {
    const t = event.part && typeof event.part.text === "string" ? event.part.text : null;
    if (!t || !t.trim()) return null;
    return progressFormat(elapsedMs, `text: ${maskSecrets(t)}`);
  }
  if (type === "error") {
    const e = event.error;
    const msg = e == null ? "" : typeof e === "string" ? e : (e.message || e.text || JSON.stringify(e));
    if (!String(msg).trim()) return progressFormat(elapsedMs, "error");
    return progressFormat(elapsedMs, `error: ${maskSecrets(String(msg))}`);
  }
  if (type === "assistant") {
    const blocks = event.message && Array.isArray(event.message.content) ? event.message.content : null;
    if (!blocks) return null;
    const tool = blocks.find((c) => c && c.type === "tool_use");
    if (tool) {
      const name = typeof tool.name === "string" && tool.name ? tool.name : "tool";
      const summary = maskSecrets(toolInputSummary(tool.input));
      return progressFormat(elapsedMs, summary ? `tool ${name}: ${summary}` : `tool ${name}`);
    }
    const text = blocks.find((c) => c && c.type === "text" && typeof c.text === "string" && c.text.trim());
    if (text) return progressFormat(elapsedMs, `text: ${maskSecrets(text.text)}`);
    return null;
  }
  return null;
}

// Whole minutes since the run started, for `[Nm]` progress prefixes.
export function progressMinutes(elapsedMs) {
  return Math.max(0, Math.floor(Number(elapsedMs) / 60000) || 0);
}

function readText(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

export function opencodeDb() {
  return process.env.ORCH_OPENCODE_DB || path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
}

// Cost + routed model of a session and every subagent session under it, read-only from OpenCode's db.
// Returns null when the db or table is unavailable (never fails a run over bookkeeping).
export function sessionTree(rootId, dbPath = opencodeDb()) {
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    process.emitWarning = () => {}; // node:sqlite ExperimentalWarning
    const { DatabaseSync } = globalThis.__orchSqlite || (globalThis.__orchSqlite = requireSqlite());
    db = new DatabaseSync(dbPath, { readOnly: true });
    const one = db.prepare("SELECT id, agent, model, cost, tokens_input, tokens_output FROM session_v2 WHERE id = ?");
    const kids = db.prepare("SELECT id FROM session_v2 WHERE parent_id = ?");
    const sessions = [];
    const walk = (id, depth) => {
      const s = one.get(id);
      if (!s || depth > 5) return;
      let model = s.model;
      try {
        const m = JSON.parse(s.model);
        model = `${m.providerID}/${m.id}`;
      } catch {}
      sessions.push({ id: s.id, agent: s.agent, model, cost: Number((s.cost || 0).toFixed(6)), tokens_in: s.tokens_input, tokens_out: s.tokens_output, depth });
      for (const k of kids.all(id)) walk(k.id, depth + 1);
    };
    walk(rootId, 0);
    if (!sessions.length) return null;
    return { total_cost: Number(sessions.reduce((t, s) => t + s.cost, 0).toFixed(6)), sessions };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function requireSqlite() {
  // node:sqlite via createRequire keeps this module loadable on Node builds where the import would throw
  return createRequire(import.meta.url)("node:sqlite");
}

// A provider quota/rate-limit error with no output yet is worth re-pooling (see runChain below).
// A mid-run pool-side failure (dropped connection, quota/rate-limit, provider 5xx/overload) is worth
// one automatic resume with --session: the manual "nudge it along", for any model on any pool.
// Deterministic failures (unknown/retired model, not-in-plan) and clean finishes never resume.
export function isQuotaError(receipt) {
  return !receipt.first_line && receipt.errors.some((e) => /limit|quota|429|rate.?limit|insufficient|credit/i.test(e));
}

/** Classify-and-decide for the resume gate above: transient pool-side failures (quota, rate-limit,
 * dropped, provider-error), plus `truncated` for an output-token limit runWorker can resume past. */
export const RETRYABLE_POOL_REASONS = Object.freeze(new Set(["dropped", "quota", "rate-limit", "provider-error"]));
export function resumableReason(errors, model = null) {
  const text = errors.join("\n");
  // Output-token truncation (e.g. "Response still truncated after two output token limit
  // continuations") is a model output constraint, not a pool failure: its own resume reason
  // so the resume message can tell the worker to split its edits into smaller pieces. Shapes
  // are narrowed to the Mandate's truncation forms so a bare "truncated" error still takes its
  // quota/rate-limit classification via `classify`.
  if (/output.?token.?limit|output.?exceeded|truncat.{0,40}continuation/i.test(text)) return "truncated";
  // Deterministic config/auth/invalid-request/forbidden/model-not-found/not-in-plan failures are
  // terminal: never resume and never fall back through them as retryable (R2 blocker: these must
  // not loop forever on a bad model or a rejected request).
  // A 404 is terminal only in HTTP/status/not-found context: a bare `\b404\b` also matches a log
  // line ("404 items", "line 404"), which must not turn a retryable drop into a terminal failure.
  if (/provider\.invalid-request|provider\.authentication|not in (your )?plan|not-in-plan|model not found|unknown model|(?:http|status(?:\s+code)?|error|code)[\s:=#-]*404\b|\b404[\s:]+(?:not found|page not found|no such)|forbidden|unauthorized|permission denied|model\.invalid-request/i.test(text)) return null;
  // The model that was called: Nvidia's real 429 body names no model, so without it classify() reads the 429 as a
  // 1-hour "quota" instead of the short "rate-limit" it is.
  const r = classify(errors, model)?.reason;
  return RETRYABLE_POOL_REASONS.has(r) ? r : null;
}

// Per-ticket Nvidia drop counter: counts receipts in the run dir whose agent is worker-nvidia
// and whose exit is a drop (timeout / stalled). The two-strike chain removal that used this is
// gone — retryable Nvidia failures now resume unlimited times on the same session instead of
// falling through to another pool. The function is retained for tests and external callers.
export function nvidiaDropCount(outDir) {
  let count = 0;
  try {
    for (const f of fs.readdirSync(outDir)) {
      if (!f.endsWith(".receipt.json")) continue;
      let r;
      try {
        r = JSON.parse(fs.readFileSync(path.join(outDir, f), "utf8"));
      } catch {
        continue;
      }
      if (r.agent === "worker-nvidia" && (r.exit === "stalled" || r.exit === "timeout") && !r.landed) count++; // a run whose work landed is not a drop
    }
  } catch {}
  return count;
}

// A refused board attach (--ticket): nothing was launched, so it is not an opencode error.
export class AttachRefused extends Error {}
// `oc-worker --ticket`: the board is the ticket's truth, so the run registers itself on the ticket before it
// starts. execFileSync with an argv array and no shell (design B11); it runs before a slot is taken, so a refused
// ticket launches nothing and consumes no capacity.
export function attachTicket(a) {
  const board = path.join(path.dirname(fileURLToPath(import.meta.url)), "board.mjs");
  const argv = [
    board,
    "attach",
    a.ticket,
    "--repo",
    path.resolve(a.dir),
    "--owner",
    a.owner,
    "--pid",
    String(process.pid),
    "--out",
    path.resolve(a.out),
  ];
  try {
    execFileSync(process.execPath, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  } catch (e) {
    const why = String(e.stderr || e.message || "").trim() || "board attach failed";
    throw new AttachRefused(`--ticket ${a.ticket}: ${why}`);
  }
}

// Walk [agent, ...fallback]. Known-down pools (pool-health) are skipped without a call; a run that dies on
// a quota/unavailable error before any output marks its model down and moves on. Auto allows three OpenCode attempts after subscriptions. Other chains allow three attempts total.
export async function runWithFallback(a) {
  if (!a.stream) return runChain(a);
  streamPreflight(a);
  let r;
  try {
    r = await runChain(a);
  } catch (e) {
    // a throw after `queued` (attach refused, bad --dir, ...) still ends the run exactly once
    streamEvent(a, doneEvent(a, { agent: a.agent, exit: "error", session: null, first_line: "", out: null }));
    throw e;
  }
  streamEvent(a, doneEvent(a, r)); // once per invocation, after the final receipt, for every status
  return r;
}

export class StreamRefused extends Error {
  constructor(msg, code) {
    super(msg);
    this.code = code;
  }
}

// The ticket a run belongs to: the `ticket` string of dirname(--out)/ticket.json (written once by /frood-orchestrator before
// the first dispatch), else the run directory's basename when that file is missing, unreadable or has no string ticket.
function ticketIdOf(out) {
  const dir = path.dirname(path.resolve(out));
  try {
    const t = JSON.parse(fs.readFileSync(path.join(dir, "ticket.json"), "utf8"));
    if (t && typeof t === "object" && typeof t.ticket === "string" && t.ticket) return t.ticket;
  } catch {
    // missing, unreadable or not JSON: the directory name still tells two tickets apart
  }
  return path.basename(dir);
}

// A run's id is `<ticket>/<out basename without extension>`. The stream dedupes events by key, so the ticket has to be
// part of it: two tickets' `worker-r1` on one stream must both get a `queued` event. bin/desk.mjs derives the same id
// for resume effects; legacy un-prefixed ids already in a stream keep stepping (the desk reads the key as written).
const runName = (a) => `${ticketIdOf(a.out)}/${path.basename(a.out, path.extname(a.out))}`;

// Run one git command in <dir> with a hard timeout (process-safety rule: no unbounded spawns).
// Trims only trailing newlines per line so porcelain output keeps its leading status columns
// (` M a.txt` stays ` M a.txt`); `maxBuffer` bounds a huge dirty-tree listing.
function gitTimed(dir, argv, timeoutMs, env) {
  const out = execFileSync("git", ["-C", dir, ...argv], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    env,
  }).toString("utf8");
  return out.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "");
}

// Fresh-tree preflight for a fresh (non--session) worker run with --stream.
// Refuses a stale or dirty tree before the `queued` event and before any slot is taken.
// ticket.json's `base` names the commit the worktree must be built on.
function freshTreeCheck(dir, base) {
  if (!base) {
    console.error(`oc-worker: ticket.json has no "base": skipping fresh-tree check`);
    return;
  }
  // A leading "-" would be read as a git option.
  if (base.startsWith("-")) {
    throw new StreamRefused(`base ${base} starts with '-' — pass a bare commit sha`, 10);
  }
  // 1. --dir is a git work tree; if not, skip the check (warn on stderr).
  let inside;
  try {
    inside = gitTimed(dir, ["rev-parse", "--is-inside-work-tree"], 10000);
  } catch {
    inside = "";
  }
  if (inside !== "true") {
    console.error(`oc-worker: fresh-tree check skipped: ${dir} is not a git work tree`);
    return;
  }
  // 2. Base resolves. origin/<rest>: fetch first (60 s); a failed fetch is a warning only.
  //    GIT_TERMINAL_PROMPT=0 keeps a missing remote from blocking on a credential prompt.
  const fetchEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  let rest = base;
  if (base.startsWith("origin/")) {
    rest = base.slice("origin/".length);
    // An option-like ref (`origin/-x`) would reach `git fetch origin -x` and be parsed as a flag: refuse it
    // before any git call (B3).
    if (rest.startsWith("-")) {
      throw new StreamRefused(`base ${base} rejects an option-like ref: pass a bare commit sha`, 10);
    }
    try {
      gitTimed(dir, ["fetch", "origin", rest], 60000, fetchEnv);
    } catch {
      console.error(`oc-worker: fetch origin ${rest} failed: fresh-tree check continues`);
    }
  }
  let baseSha;
  try {
    baseSha = gitTimed(dir, ["rev-parse", "--verify", `${base}^{commit}`], 10000);
  } catch {
    throw new StreamRefused(`base ${base} not found in ${dir}`, 10);
  }
  // 3. base must be an ancestor of HEAD.
  let headSha;
  try {
    headSha = gitTimed(dir, ["rev-parse", "HEAD"], 10000);
  } catch {
    headSha = "";
  }
  try {
    gitTimed(dir, ["merge-base", "--is-ancestor", base, "HEAD"], 30000);
  } catch {
    throw new StreamRefused(
      `stale tree: ${base} (${baseSha}) is not an ancestor of HEAD (${headSha || "(unavailable)"}) in ${dir} — rebase onto ${base} or recreate the worktree`,
      10,
    );
  }
  // 4. Tree must be clean (.gitignore honoured). A git-status failure refuses rather than
  //    reading as clean; untracked symlinks/junctions are not counted as dirt.
  let status;
  try {
    status = gitTimed(dir, ["status", "--porcelain"], 10000);
  } catch {
    throw new StreamRefused(`dirty check failed: git status --porcelain failed in ${dir}`, 10);
  }
  const dirty = [];
  for (const line of status.split("\n")) {
    if (line.length === 0) continue;
    if (line.startsWith("?? ")) {
      const p = path.join(dir, line.slice(3));
      let isLink = false;
      try {
        isLink = fs.lstatSync(p).isSymbolicLink();
      } catch {}
      if (isLink) continue; // untracked symlink/junction: not real dirt
    }
    dirty.push(line);
  }
  if (dirty.length) {
    throw new StreamRefused(
      `dirty tree: ${dirty.length} uncommitted path(s) in ${dir} (first: ${dirty[0]}) — commit, stash or remove them before dispatch; another session's work is the owner's call`,
      10,
    );
  }
}

// --stream checks and the `queued` event, before attachTicket and before any slot is taken.
function streamPreflight(a) {
  const stream = a.stream;
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(stream) || !fs.existsSync(path.join(streamsDir(), `${stream}.json`))) throw new StreamRefused(`no stream ${stream}`, 2);
  const out = path.resolve(a.out);
  if (fs.existsSync(out) || fs.existsSync(out + ".receipt.json")) throw new StreamRefused("out exists — use a fresh --out per run", 2);
  // --stream needs a ticket.json beside --out that parses and carries a non-empty string `ticket`:
  // the run id keys off the ticket, and the desk cannot act on a run that has no ticket.
  // Refuse before a slot is taken or anything spawns.
  const ticketPath = path.join(path.dirname(out), "ticket.json");
  if (!fs.existsSync(ticketPath)) throw new StreamRefused(`--stream needs ${ticketPath} beside --out`, 2);
  let ticket;
  try {
    ticket = JSON.parse(fs.readFileSync(ticketPath, "utf8"));
  } catch {
    throw new StreamRefused(`--stream needs ${ticketPath} beside --out: not valid JSON`, 2);
  }
  if (typeof ticket.ticket !== "string" || !ticket.ticket) {
    throw new StreamRefused(`--stream needs ${ticketPath} beside --out: missing non-empty string "ticket"`, 2);
  }
  // Pass the ticket's base commit through to runWorker so a resumed run's message can show
  // `git log --oneline <base>..HEAD` without re-reading ticket.json. Undefined without --stream;
  // runWorker falls back to `git merge-base HEAD origin/main` then. Never re-reads the file.
  a.base = ticket.base;
  // Fresh-worker freshness check: refuse a stale or dirty tree before the `queued` event and before any
  // slot is taken. Revision rounds (--session), critics, scouts and seniors are never checked.
  if (!a.session && a.stream && /^((?:cc|codex)-)?worker/.test(a.agent)) {
    freshTreeCheck(path.resolve(a.dir), ticket.base);
  }
  // With --stream the agent writes the report itself (cwd = --dir), so a relative --report would
  // land in the worktree, not the caller's run dir. Require an absolute run-dir path.
  if (a.report && !path.isAbsolute(a.report)) {
    throw new StreamRefused(`--report must be an absolute path with --stream (pass the run-dir path, e.g. ${path.join(path.dirname(out), "report.md")})`, 2);
  }
  const run = runName(a);
  // Queue-time snapshot of the slot decision (fresh sample, clearSince: null) — not the admission outcome.
  const slotsNow = Date.now();
  const slotsReason = allowedSlots(readSample(), a.slotCfg, { clearSince: null }, slotsNow, heldCount()).reason;
  const ev = { key: `run:${run}:queued`, kind: "queued", run, out, pid: process.pid, pid_start: processStart(process.pid), agent: a.agent, ticket: path.join(path.dirname(out), "ticket.json"), slots: slotsReason + (isNvidiaModel(a.model || agentModel(a.agent)) ? `; nvidia ${providerHeld("nvidia")}/${nvidiaCapNow(slotDir()).cap}` : "") + (isCcAgent(a.agent) ? `; ${ccSlotKey(a.agent)} ${providerHeld(ccSlotKey(a.agent))}` : "") };
  let added;
  try {
    added = appendEvent(stream, ev);
  } catch (e) {
    console.error(`oc-worker: stream event failed: ${e.message}`); // O6: never changes the run
    return;
  }
  if (added === false) throw new StreamRefused(`run ${run} already queued`, 9);
}

function doneEvent(a, r) {
  const run = runName(a);
  let outcome = "error";
  try {
    outcome = workerOutcome(r);
  } catch {}
  if (isCodexAgent(r.agent) && outcome === "error" && classify(r.errors, r.agent)?.reason === "dropped") outcome = "dropped";
  return { key: `run:${run}:done`, kind: "run-done", run, out: path.resolve(a.out), agent: r.agent ?? a.agent, exit: r.exit, outcome, session: r.session ?? null };
}

function streamEvent(a, ev) {
  try {
    appendEvent(a.stream, ev);
  } catch (e) {
    console.error(`oc-worker: stream event failed: ${e.message}`);
  }
}

// Filter chain for vision-capable agents when --vision is set. A cc agent (headless Claude) counts as
// vision-capable: it reads image files with its Read tool, so it is never filtered out.
export function filterVisionChain(chain, a) {
  if (!a.vision) return { chain, fallback: false };
  const visionChain = chain.filter((agent) => {
    if (isCodexAgent(agent) || isCcAgent(agent)) return true;
    const model = agentModel(agent);
    return model && isVisionCapable(model) && agentHasVision(agent);
  });
  if (visionChain.length === 0) {
    // Fallback: use original chain but warn in receipt
    return { chain, fallback: true };
  }
  return { chain: visionChain, fallback: false };
}

// The model IDs `opencode models` lists right now, or null when that cannot be known (fail open: nothing is
// filtered). A provider the owner removed from the harness vanishes from this list; a hop on one of its models
// would only fail instantly and use up an attempt. Cached 10 minutes at <ORCH_HOME>/.config/orchestrator/opencode-models.json.
// ORCH_OPENCODE_MODELS_FILE (one ID per line) replaces the listing, for tests.
const MODELS_CACHE_MS = 10 * 60_000;
const modelIds = (text) => new Set(String(text).split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[^\s/]+\/\S+$/.test(l)));
export function opencodeModelSet(now = Date.now()) {
  try {
    if (process.env.ORCH_OPENCODE_MODELS_FILE) {
      const set = modelIds(fs.readFileSync(process.env.ORCH_OPENCODE_MODELS_FILE, "utf8"));
      return set.size ? set : null;
    }
    const cache = path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "opencode-models.json");
    try {
      const c = JSON.parse(fs.readFileSync(cache, "utf8"));
      if (now - Date.parse(c.at) < MODELS_CACHE_MS && Array.isArray(c.models) && c.models.length) return new Set(c.models);
    } catch {}
    const bin = opencodeBin();
    const r = spawnSync(bin.cmd, [...(bin.pre || []), "models"], { encoding: "utf8", timeout: 20000, shell: bin.shell, windowsHide: true });
    if (r.error || r.status !== 0) return null;
    const set = modelIds(r.stdout);
    if (!set.size) return null;
    atomicWrite(cache, JSON.stringify({ at: new Date(now).toISOString(), models: [...set] }) + "\n");
    return set;
  } catch {
    return null;
  }
}

async function runChain(a) {
  if (a.ticket) attachTicket(a); // no ticket, no run: this is the only gate between the board and a launch
  const chainStart = Date.now(); // progress `[Nm]` lines on fallback hops measure from here
  const chainProgress = process.env.ORCH_PROGRESS !== "0"
    ? (body) => process.stderr.write(progressFormat(Date.now() - chainStart, body) + "\n")
    : () => {};
  const fullChain = [a.agent, ...(a.fallback || [])].filter(Boolean); // an empty profile chain (scout/orchestrator under `claude`) runs nothing
  const { chain, fallback } = filterVisionChain(fullChain, a);
  const hops = [];
  let r = null;
  let attempts = 0;
  let visionFallbackWarning = false;
  let liveModels; // `opencode models`, read once and only if some hop has a model to check
  const notes = []; // receipt `notes`: chain events that are not errors of the run that answered (cc-slot-timeout, cc-no-contract)
  const autoSubscriptions = a.role && !a.session && a.poolProfile === "auto" && subscriptionFirst();
  for (let i = 0; i < chain.length && attempts < 3; i++) {
    const agent = chain[i];
    // The first hop reuses `a` (its --session, --model) only when it is the agent `a` books: after the vision
    // filter dropped a.agent, chain[0] is another agent and runs fresh, with its own pinned model.
    const first = i === 0 && agent === a.agent;
    const cc = isCcAgent(agent);
    const subscription = cc || isCodexAgent(agent);
    const model = modelFor(agent, a, first && a.model);
    const poolKey = subscription ? agent : model; // pool-health key: a cc agent is keyed by its name whatever --model says
    if (model && !modelAllowed(model)) {
      hops.push({ agent, model, skipped: true, reason: policyReason(model) });
      continue;
    }
    // A model the harness no longer lists (its provider was removed) is skipped before a spawn and costs no attempt.
    if (model && !subscription) {
      if (liveModels === undefined) liveModels = opencodeModelSet();
      if (liveModels && !liveModels.has(model)) {
        hops.push({ agent, model, skipped: true, reason: "absent: not in opencode models" });
        continue;
      }
    }
    // The Kaggle box exists only while a Kaggle session runs: one short probe, then skip like an absent model
    // (no attempt counted, no pool-health mark: the next run asks again).
    if (model && !subscription && isKaggleModel(model)) {
      const k = await probeKaggle({ slot: a.kaggleSlot });
      if (!k.up) {
        hops.push({ agent, model, skipped: true, reason: `unreachable: kaggle box down (${k.why}, ${k.base})` });
        chainProgress(`${agent}: kaggle box not answering (${k.why}), skipped`);
        continue;
      }
    }
    const down = isDown(poolKey);
    // A pre-existing Nvidia rate-limit mark is another run's momentary 429 on the shared key: it clears
    // on its own in minutes. Never skip Nvidia or fall back on it, and do not sleep here either: a fixed
    // wait is uninterruptible and would stall the launch for the mark's whole retry window. Proceed
    // straight into the supervised runWorker, whose own resume loop is signal-aware and backs off on the
    // next 429.
    const nvidiaRateMark = Boolean(down) && down.reason === "rate-limit" && (providerOf(model) === "nvidia" || isNvidiaAgent(agent));
    if (nvidiaRateMark) {
      notes.push(`proceeded past a Nvidia rate-limit mark (until ${down.until}); the run backs off on a 429`);
    }
    // A desk resume must be able to reconnect the very thread whose drop set this short mark.
    const reconnect = first && a.session && isCodexAgent(agent) && down?.reason === "dropped";
    if (down && !nvidiaRateMark && !reconnect) {
      hops.push({ agent, model, skipped: true, reason: `${down.reason} until ${down.until}` });
      continue;
    }
    const counts = !(autoSubscriptions && subscription);
    if (counts) attempts++;
    // a new pool means a new session; a resumed session belongs to the first pool only
    const hopStartedAt = Date.now(); // markUp keeps a cc group mark written after this
    const hopA = first ? a : { ...a, agent, session: undefined, model: undefined };
    if (!first && (isKaggleAgent(agent) || isKaggleModel(model))) {
      // A dynamically inserted Kaggle hop behind another head keeps the head's stall defaults from
      // args(); give it the patient Kaggle defaults instead (explicit --idle-min/--resume still win).
      if (!a.idleMinSet) hopA.idleMin = 40;
      if (!a.resumeSet) hopA.resume = 1;
    }
    try {
      r = await runWorker(hopA);
    } catch (e) {
      if (!(e instanceof CcSlotTimeout) && !(e instanceof CcNoContract)) throw e;
      if (counts) attempts--; // nothing was spawned; r keeps the previous hop's result, if any
      hops.push({ agent, model, skipped: true, reason: e.message });
      notes.push(e.message);
      continue;
    }
    // `attempts` counts chain hops (agents tried), not respawns: a resumed Nvidia run uses more than
    // one spawn but is still one chain hop, and retryable Nvidia failure never falls back here.
    if (r.exit === "killed" || r.exit === "blocked") break; // the owner stopped this run, or a local refusal: no fallback hop, no pool-health change
    // The writer fence exits are a verdict on the worktree, not on the pool: a next hop would start on the
    // wrong branch (or on unlanded work) and its DONE receipt would replace the fence result.
    if (r.exit === "branch-switched" || r.exit === "done-uncommitted" || r.exit === "done-no-commit") break;
    const anyCls = classify(r.classifyErrors ?? r.errors, poolKey);
    // A pool that died mid-run (output already produced) is still down for the next run.
    // A cc usage / rate limit is the subscription's: every cc.models key goes down with the same reset. Any other
    // cc failure (dropped, provider-error) marks only this agent's key.
    const markPool = (c) => (cc && (c.reason === "quota" || c.reason === "rate-limit") ? markGroupDown(Object.keys(ccModels()), { ...c, detail: r.errors[0] || "" }) : markDown(poolKey, { ...c, detail: r.errors[0] || "" }));
    if (anyCls && r.first_line) markPool(anyCls);
    const cls = !r.first_line ? anyCls : null;
    if (!cls) {
      if (r.first_line && !anyCls) markUp(poolKey, { startedAt: hopStartedAt });
      break;
    }
    markPool(cls);
    // A retryable Nvidia failure never takes a fallback hop: the same session resumes until the task
    // completes (terminal failures may still move down the chain). `--resume 0`/a finite cap only stops
    // the resuming — it does not license a silent model switch, so stop the chain here too.
    if (RETRYABLE_POOL_REASONS.has(cls.reason) && (isNvidiaAgent(r.agent ?? agent) || isNvidiaModel(r.model ?? model))) {
      break;
    }
    if (i === chain.length - 1) break; // nothing left to move to: this failure is the result
    hops.push({ agent, model, session: r.session, error: (r.errors[0] || "").slice(0, 200) });
    chainProgress(`fallback ${chain[i + 1]} (${maskSecrets(cls.reason || "pool error")})`);
  }
  if (fallback && r) {
    visionFallbackWarning = true;
  }
  if (!r) {
    if (hops.length === 0) {
      // No agent was ever eligible: an empty profile chain (scout/orchestrator under `claude`) or a chain
      // whose every hop was skipped before a single attempt. Fail fast with no-healthy-pool instead of
      // hopping to another harness.
      const m = modelFor(a.agent, a, a.model);
      let noPoolReason = `no agent in the ${a.poolProfile} chain for role ${a.role}`;
      if (a.claudePaceOver) noPoolReason = `claude pace is over: no cc agent available for role ${a.role}`;
      r = { agent: a.agent === undefined ? null : a.agent, model: m || "(agent default)", session: null, exit: "no-healthy-pool", seconds: 0, tokens: null, cost: 0, first_line: "", verdict: null, out: null, partial: false, attempts: 0, pool_profile: a.poolProfile, errors: [noPoolReason], status: 6 };
    } else if (hops.every((h) => /^policy:/.test(h.reason))) {
      const m = hops[0]?.model || a.model || agentModel(a.agent);
      r = notAllowedReceipt(a, m);
    } else {
      // every pool in the chain is known-down: fail fast, no calls made. When every hop was a cc reader that gave up
      // waiting for its ccread slot (a lone cc-critic with the slot held), the exit names that instead.
      const slotTimeout = hops.length > 0 && hops.every((h) => /^cc-slot-timeout/.test(h.reason || ""));
      const m = modelFor(a.agent, a, a.model);
      r = { agent: a.agent, model: m || "(agent default)", session: null, exit: slotTimeout ? "cc-slot-timeout" : "no-healthy-pool", seconds: 0, tokens: null, cost: 0, first_line: "", verdict: null, out: null, partial: false, attempts: 0, pool_profile: a.poolProfile, errors: noPoolErrors(hops), status: 6 };
    }
  }
  if (isCodexAgent(r.agent)) r.harness = "codex";
  if (hops.length) r.repooled_from = hops;
  if (notes.length) r.notes = [...notes, ...(r.notes ?? [])];
  r.cc_pace = a.ccPace ?? ccPaceRecord(null, false, a.role ?? null); // the launch's one pace read (main block), on every receipt
  r.go_pace = a.goPace ?? goPaceRecord(null); // the launch's one Go pace read (shadow only, G4b)
  if (a.kaggle) r.kaggle = a.kaggle; // the launch's one Kaggle probe/wake decision (main block)
  if (visionFallbackWarning) r.vision_fallback = "no vision-capable agent available, using first healthy agent";
  // Record auto-vision detection info
  if (a.autoVision) {
    r.vision = {
      auto_detected: true,
      images_detected: a.autoVisionImages.length,
      total_bytes: a.autoVisionTotalSize,
      images: a.autoVisionImages.map(img => ({ type: img.type, path: img.path || img.url || img.mime, size: img.size || img.estimatedSize }))
    };
  } else if (a.vision) {
    r.vision = { auto_detected: false, explicit: true };
  }
  if (hops.length || r.status === 6 || r.status === 8) {
    fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
    atomicWrite(path.resolve(a.out) + ".receipt.json", JSON.stringify({ ...r, status: undefined }, null, 2) + "\n");
  }
  return r;
}

// Why no hop ran: known-down pools, plus the models `opencode models` no longer lists (named, so the owner sees what vanished).
function noPoolErrors(hops) {
  const absent = hops.filter((h) => /^absent:/.test(h.reason || "")).map((h) => h.model);
  const why = !absent.length ? "known-down (pool-health); run router-health or wait"
    : absent.length === hops.length ? "absent from opencode models"
    : "absent from opencode models or known-down (pool-health)";
  const unreachable = hops.filter((h) => /^unreachable:/.test(h.reason || ""));
  const errors = [unreachable.length && unreachable.length === hops.length ? "every agent in the chain is unreachable (kaggle box down)" : `every agent in the chain is ${why}`];
  for (const h of hops) if (/^cc-(slot-timeout|no-contract)/.test(h.reason || "")) errors.push(h.reason);
  if (absent.length) errors.push(`absent from opencode models: ${absent.join(", ")}`);
  for (const h of unreachable) errors.push(h.reason);
  return errors;
}

export function notAllowedReceipt(a, model) {
  const why = policyReason(model);
  const msg = why === "policy: providers.json unreadable" ? `model ${model} not allowed: providers.json unreadable (failing closed)` : `model ${model} not allowed: provider ${providerOf(model)} is ${why.replace("policy: ", "")}`;
  return { agent: a.agent, model, session: null, exit: "model-not-allowed", seconds: 0, tokens: null, cost: 0, first_line: "", verdict: null, out: null, partial: false, errors: [msg], status: 8 };
}

function unresolvableReceipt(a) {
  return { agent: a.agent, model: null, session: null, exit: "model-unresolvable", seconds: 0, tokens: null, cost: 0, first_line: "", verdict: null, out: null, partial: false, errors: [`model unresolvable for agent ${a.agent}: pin a model in its agent file`], status: 8 };
}

// Default title for a headless run when --title is absent. Used at runWorker's title line
// (oc-worker.mjs:1690); an explicit --title (a.title) always wins and is unchanged.
//
// With --stream: `<stream>/<ticket>/<label> (<agent>)`, capped at 120 chars. The ticket comes from
// ticketIdOf(out) (reused directly, never re-derived); the label comes from --role when set
// (<role>-r<N>, N from the first r<digits> in the --out basename, else <role>) or, without --role,
// from the --out basename mapping (worker-r<N> → worker-r<N>; findings-r<N>|-alt → critic-r<N>;
// anything else → the basename as is). The `findings-senior…`/`senior…` rules are dropped: senior
// runs are named via --role. The ticket part is truncated first (ending in … when cut), then the
// stream part if still over 120. Claude Code runs are out of scope for this naming: the cc argv
// (oc-worker.mjs:1940) has no title field; this ticket only shapes the OpenCode --title (:1947),
// the slot owner files and `oc-worker active`.
//
// Without --stream: today's `orch <agent> <dir basename>` exactly (backward compatible).
export function defaultTitle({ stream, out, agent, role, dir }) {
  const label = labelOf(out, role);
  const agentPart = ` (${agent})`;
  if (!stream) return `orch ${agent} ${path.basename(path.resolve(dir))}`;
  const ticket = ticketIdOf(out);
  const maxTicket = 120 - agentPart.length - `/${label}`.length - `${stream}/`.length;
  let ticketRendered = truncateTo(ticket, maxTicket);
  let title = `${stream}/${ticketRendered}/${label} (${agent})`;
  if (title.length > 120) {
    const maxStream = 120 - 1 - ticketRendered.length - `/${label}`.length - agentPart.length;
    const streamRendered = truncateTo(stream, maxStream);
    title = `${streamRendered}/${ticketRendered}/${label} (${agent})`;
  }
  if (!(title.length <= 120)) throw new Error(`defaultTitle over 120 chars: ${title}`);
  if (!title.endsWith(`/${label} (${agent})`)) throw new Error(`defaultTitle missing label/agent suffix: ${title}`);
  return title;
}

// Label for a run: <role>-r<N> when --role is set (N from the first r<digits> in the basename,
// else <role>); otherwise the --out basename mapping. The basename mapping is the fallback only.
function labelOf(out, role) {
  const base = path.basename(out, path.extname(out));
  if (role) {
    const m = base.match(/r(\d+)/);
    return m ? `${role}-r${m[1]}` : role;
  }
  let m = base.match(/^worker-r(\d+)$/);
  if (m) return `worker-r${m[1]}`;
  m = base.match(/^findings-r(\d+)(-alt)?$/);
  if (m) return `critic-r${m[1]}`;
  return base;
}

// Truncate s to at most maxLen chars, ending in … when cut (so the rendered result is ≤ maxLen).
function truncateTo(s, maxLen) {
  if (s.length <= maxLen) return s;
  if (maxLen <= 0) return "";
  if (maxLen === 1) return "…";
  return s.slice(0, maxLen - 1) + "…";
}

function codexFooter(agent) {
  if (READONLY_AGENT_RE.test(agent)) {
    return "This sandbox cannot write outside $ORCH_SCRATCH, take the suite lock, or run git commands that write. Review by reading and by tests that run inside $ORCH_SCRATCH. The orchestrator owns the locked test run.";
  }
  return "These instructions override the Mandate's Commit rule for this run. " +
    "Do not run git add or git commit: this sandbox cannot write git metadata. oc-worker commits your changes when you finish. When the work is complete, end with RESULT: DONE. " +
    "You cannot take the shared suite lock: do not run `affected-tests.mjs --run`, `make test` or `make check`, and do not set SUITE_LOCK=0. Run the Mandate's named test files directly (`nice -n 10 timeout 600 node --test <files>`); the orchestrator runs the locked selection after the round. " +
    "A test that fails only from sandbox limits (EPERM on pipes or loopback, EROFS) is not a block. Say so in the report and end with RESULT: DONE when the work is complete.";
}

// Pure text assembly for the resume message: the loop supplies the git snapshots and the
// pre-computed log section, and this function assembles the message so a test can check the
// text without spawning opencode. Never throws and never blocks a resume on git.
export function resumeMessage({ why, status, diffStat, log, hungToolChild, idleMin, truncated, readOnly, agent }) {
  const out = [];
  out.push(`The previous run was interrupted (${why}). Continue the task from where you stopped. The Mandate is unchanged.`);
  out.push(`Before continuing, check the worktree state below and verify any half-finished edit or command.`);
  out.push(``);
  out.push(`git status --short:\n${status}`);
  out.push(``);
  out.push(`git diff --stat:\n${diffStat}`);
  if (log) {
    out.push(``);
    out.push(log);
  } else {
    out.push(``);
    out.push(`(no commits yet)`);
  }
  out.push(``);
  out.push(`Continue from the last commit and the uncommitted diff above; do not re-read files you already read earlier in this session — they are still in your context; read a file again only if the diff shows it changed or you need a part you have not seen.`);
  if (isCodexAgent(agent)) out.push(codexFooter(agent));
  else if (!readOnly) out.push(`Commit each coherent piece as soon as its tests pass — a run that times out keeps its commits.`);
  if (hungToolChild) out.push(`\nA tool command ran over ${idleMin} min and was stopped: ${hungToolChild.cmd}`);
  if (truncated) out.push("\nYour last response was cut off at the output token limit; split the remaining edit into smaller pieces, one function or section at a time, and never write more than about 150 lines in one tool call.");
  out.push(FOOTER);
  return out.join("\n");
}

export async function runWorker(a) {
  const dir = path.resolve(a.dir);
  if (!fs.existsSync(dir)) throw new Error(`--dir does not exist: ${dir}`);
  // The model the receipt records is the one that actually runs: --model, else the agent's pinned model. The
  // board reads this to decide whether a review was paid (a receipt no longer says "(agent default)").
  const wanted = modelFor(a.agent, a, a.model);
  if (!wanted && hasRestrictivePolicy()) return unresolvableReceipt(a); // policy cannot be checked without a model
  if (wanted && !modelAllowed(wanted)) return notAllowedReceipt(a, wanted); // before a slot is taken or opencode started
  const isCc = isCcAgent(a.agent);
  const model = isCc ? wanted : wanted || "(agent default)";
  const codex = isCodexAgent(a.agent);
  const bin = codex ? codexBin() : isCc ? claudeBin() : opencodeBin();
  const title = a.title || defaultTitle({ stream: a.stream, out: a.out, agent: a.agent, role: a.role, dir });
  // A message that starts with "-" (YAML front-matter) would be parsed by `opencode run` as a flag.
  const safe = (m) => (m.startsWith("-") ? "\n" + m : m);

  const promptText = fs.readFileSync(a.prompt, "utf8"); // before the slot: a bad --prompt must not leak a slot, registry entry or timer
  // A cc reader runs with its role contract or not at all (before the slot: a skipped hop holds nothing).
  const ccReader = isCc && isCcReader(a.agent);
  const contract = ccReader ? ccContract(a.agent) : null;
  if (ccReader && !contract) throw new CcNoContract(`cc-no-contract: ${ccContractFile(a.agent)}`);
  // Provider slot first: a run waiting for Nvidia holds no machine slot and has not started its clock.
  let providerSlot = null;
  let releaseMachine = null;
  let queuedMs = 0; // total seconds spent waiting for a slot (nvidia + worker), reported as receipt.queued_s
  const out = path.resolve(a.out);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // Live registry for the dashboard: one file per running oc-worker, removed when it ends.
  // Register as "queued" before taking any slot, so the desk shows queued runs distinguishable from running.
  const run = registerRun({ agent: a.agent, role: a.role ?? null, ticket: ticketIdOf(out), model, title, dir, out, started: Date.now(), queuedSince: Date.now(), idleMin: a.idleMin, timeoutMin: a.timeoutMin, stream: a.stream ?? null, session: a.session ?? null, state: "queued" });
  const kickTimer = setInterval(() => run.touch(), 20_000);
  // One stderr line when each wait begins and then at most once a minute, naming the slot holders.
  let waitLineAt = 0;
  let waitLineType = null;
  const announceWait = (info) => {
    const now = Date.now();
    if (waitLineType === info.type && waitLineAt && now - waitLineAt < 60_000) return;
    waitLineType = info.type;
    waitLineAt = now;
    const held = info.holders.map((h) => `pid ${h.pid} ${h.agent} ${h.title}`).join(", ");
    const what = info.type; // "worker", "nvidia" or "cc"
    console.error(`oc-worker: waiting for a ${what} slot (cap ${info.cap} ${info.mode}; held by ${held || "none"})`);
  };
  // Signal handlers are installed before any slot wait (A1): a signal while waiting for the Nvidia/provider
  // or the machine slot releases whatever we hold, ends the registry entry and exits 143/130/129 with no
  // receipt (nothing ran). `release()` is safe to call before `releaseMachine` is set.
  let waitingForSlot = true; // A1: true from just before the first slot acquire until both slots are held
  let inhibitorChild = null; // D5: dead pid state dropped, never read
  // Sleep inhibitor: while a run is active (slots held → attempt loop's end, resumes included) hold a
  // systemd inhibitor that blocks idle sleep and lid-switch sleep only. Skipped on Windows/macOS and with
  // ORCH_NO_INHIBIT=1; a missing `systemd-inhibit` (or any failed spawn) warns once on stderr and the run
  // continues. Ends by itself after timeout + grace + 5 minutes even if oc-worker dies (D2). Nothing reaps
  // an active run from this: the run registry is display-only (activeRuns is read by status/dashboard, it
  // never kills), and the inhibitor is a sleep blocker with its own expiry — an unlimited recovery that
  // outlives that window merely stops blocking sleep; the run itself keeps going and its per-attempt
  // timeout window is unchanged.
  const releaseInhibitor = () => {
    if (inhibitorChild) {
      try { inhibitorChild.kill("SIGTERM"); } catch {}
      inhibitorChild = null;
    }
  };
  const startInhibitor = () => {
    if (process.platform === "win32" || process.platform === "darwin") return;
    if (process.env.ORCH_NO_INHIBIT === "1") return;
    const bin = process.env.ORCH_INHIBIT_BIN || "systemd-inhibit";
    const timeoutMin = Number.isFinite(a.timeoutMin) ? a.timeoutMin : 30;
    const graceMin = Number.isFinite(a.graceMin) ? a.graceMin : 15;
    const seconds = (timeoutMin + graceMin + 5) * 60;
    let child;
    try {
      child = spawn(bin, [
        "--what=idle:handle-lid-switch",
        "--mode=block",
        "--who=oc-worker",
        `--why=worker run ${title}`,
        "sleep",
        String(seconds),
      ], { detached: true, stdio: "ignore", windowsHide: true });
    } catch (e) {
      console.error(`oc-worker: sleep inhibitor spawn failed (${bin}): ${e.message}`);
      return;
    }
    child.on("error", (e) => {
      console.error(`oc-worker: sleep inhibitor spawn failed (${bin}): ${e.message}`);
    });
    child.unref();
    inhibitorChild = child;
  };
  const release = () => {
    releaseMachine?.();
    providerSlot?.release();
    releaseInhibitor();
  };
  const sig = { name: null, code: null, current: null, wake: null };
  const SIGNALS = { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 };
  // A2: a signal that lands before the attempt loop settles (setup gap, attempt, resume wait) flips the run
  // to "killed"; one that lands only after a clean last attempt (the settled post-loop pause) leaves the
  // clean receipt intact.
  let signalPreSettle = false;
  let postAttempt = false;
  const onSignal = (name) => {
    if (sig.name) return; // idempotent: a second signal never interrupts cleanup
    sig.name = name;
    sig.code = SIGNALS[name];
    sig.wake?.();
    releaseInhibitor(); // the run is ending: release the sleep inhibitor now
    if (!postAttempt) signalPreSettle = true; // landed before the loop settled => "killed"
    const cur = sig.current;
    if (waitingForSlot && !cur) {
      // Still waiting for a slot (nothing ran): release anything held and exit without a receipt.
      release();
      clearInterval(kickTimer);
      run.end();
      process.exit(sig.code);
    }
    if (!cur) return; // attempt loop already finished: the normal flow decides "killed" vs clean
    if (process.platform === "win32") return killTree(cur.child);
    try { process.kill(-cur.child.pid, "SIGTERM"); } catch { try { cur.child.kill("SIGTERM"); } catch {} }
    cur.hard = setTimeout(() => killTree(cur.child), 5000); // 5 s to exit, then SIGKILL what is left
  };
  const handlers = Object.keys(SIGNALS).map((n) => [n, () => onSignal(n)]);
  for (const [n, h] of handlers) process.on(n, h);
  try {
    if (isNvidiaModel(wanted)) {
      providerSlot = await acquireProviderSlot("nvidia", () => nvidiaCapNow(slotDir()).cap, {
        pollMs: Number(process.env.ORCH_NVIDIA_POLL_MS) || 3000,
        pid: process.pid,
        agent: a.agent, title, out,
        onWait: announceWait,
      });
      queuedMs += providerSlot.waitedSince != null ? Date.now() - providerSlot.waitedSince : 0;
    }
    // cc writers: at most cc.max_workers headless Claude runs machine-wide (slot `cc`); a waiting writer waits and
    // never fails. cc readers: at most cc.max_readers (slot `ccread`); a reader that waited cc.reader_wait_min gives up
    // (CcSlotTimeout) and runChain moves to the next agent.
    if (isCc || codex) {
      const reader = READONLY_AGENT_RE.test(a.agent);
      const slot = codex ? (reader ? "codexread" : "codex") : ccSlotKey(a.agent);
      const section = codex ? "codex" : "cc";
      const waitMin = reader ? ccReaderWaitMin(section) : null;
      const deadline = reader ? Date.now() + waitMin * 60000 : Infinity;
      try {
        providerSlot = await acquireProviderSlot(slot, capReader(reader ? "max_readers" : "max_workers", 1, section), {
          pollMs: Number(process.env.ORCH_CC_POLL_MS) || 3000,
          deadline,
          pid: process.pid,
          agent: a.agent, title, out,
          onWait: announceWait,
        });
      } catch (e) {
        if (reader && Date.now() > deadline) throw new CcSlotTimeout(`cc-slot-timeout: ${a.agent} waited ${waitMin} min for a ${slot} slot`);
        throw e;
      }
      queuedMs += providerSlot.waitedSince != null ? Date.now() - providerSlot.waitedSince : 0;
    }
    const slotResult = await acquireSlot(a.slotCfg, { pollMs: 3000, pid: process.pid, agent: a.agent, title, out, onWait: announceWait });
    releaseMachine = slotResult.release;
    queuedMs += slotResult.waitedSince != null ? Date.now() - slotResult.waitedSince : 0;
  } catch (e) {
    providerSlot?.release();
    run.end();
    clearInterval(kickTimer);
    // Deregister the slot-wait handlers so they cannot outlive this runWorker call and take the
    // no-receipt exit on the next hop of the same chain (e.g. a CcSlotTimeout -> runChain continue).
    for (const [n, h] of handlers) process.off(n, h);
    throw e;
  }
  // Both slots held: the clock starts now (the time budget does not count slot wait time). The registry
  // heartbeat moves the run out of `queued`, and `started` resets so elapsed/OVERDUE measure the run only.
  run.touch({ state: "running", started: Date.now() });
  waitingForSlot = false; // both slots held: a signal from here on takes the killed/clean receipt path
  let scratchDir = null; // D1: in runWorker scope so the `finally` can remove the scratch dir even if setup throws
  let contractFile = null; // a cc reader's <out>.contract.md: kept for every resume, removed in the `finally`
  try {
  // Check after the slot wait, before opening any launcher output. This also covers
  // standalone, --session, and fallback hops that never had a Codex stream preflight.
  let codexReportDir;
  if (codex && isWriterWorkerAgent(a.agent, a.role)) {
    const dirty = codexDirtyReason(dir);
    if (dirty) return codexBlocked(a, dirty);
    if (a.report) {
      try {
        codexReportDir = codexExtraDir(dir, path.dirname(path.resolve(a.report)));
      } catch {
        return codexBlocked(a, "report dir overlaps git metadata");
      }
    }
  }
  // D1: the run's try starts right after both slots are held so a
  // throw in the setup gap (fs.createWriteStream, mkdirSync, atomicWrite, findMain, gitStatusZ, ...)
  // still runs release() in the finally below.
  startInhibitor();
  const started = Date.now();
  // Live progress: `[Nm] …` lines on stderr while the run is live (stdout stays the receipt
  // JSON line). ORCH_PROGRESS=0 turns every progress line off. The heartbeat rides the
  // attempt watchdog below — no new timer loop.
  const progressOn = process.env.ORCH_PROGRESS !== "0";
  const progressQuietMs = (() => {
    const n = Number(process.env.ORCH_PROGRESS_QUIET_MIN ?? 5);
    return Number.isFinite(n) && n > 0 ? n * 60000 : 0;
  })();
  const progressAt = { lastPrint: 0, lastBeat: 0 };
  const progressEmit = (body) => {
    if (!progressOn) return;
    process.stderr.write(progressFormat(Date.now() - started, body) + "\n");
    progressAt.lastPrint = Date.now();
  };
  let effectiveDeadline = started + a.timeoutMin * 60000; // one wall-clock budget for every attempt together
  // Grace: once extended, the dashboard's OVERDUE check must see the extended deadline.
  const graceMin = Number.isFinite(a.graceMin) ? a.graceMin : 15;
  let extendedMin;
  let graceUsed = false; // run scope: one extension per run, not per resume attempt
  let totalSleptMs = 0; // host-sleep time given back to the deadline, capped at 2 h
  // HEAD at run start, for every agent (not only read-only roles): used to detect landed work when a run
  // times out or stalls — a commit after the start HEAD means work landed even though the run was killed.
  let wtHeadBefore = null;
  try { wtHeadBefore = gitOut(dir, ["rev-parse", "HEAD"]); } catch {}
  // The branch the worktree was on when the run started, captured for every agent: a writer worker that
  // finishes on a different branch than it started on (e.g. its own feat/<ticket> instead of the claimed
  // worktree/<ticket>) is a failed run, not a normal done. Read-only roles are excluded from the check.
  let wtBranchBefore = null;
  try { wtBranchBefore = gitOut(dir, ["rev-parse", "--abbrev-ref", "HEAD"]); } catch {}
  const events = fs.createWriteStream(out + ".events.jsonl"); // appended across attempts
  const idleMin = a.idleMin ?? 20;
  const resumeMax = a.resume ?? 1;
  // Nvidia recovery runs are unlimited by default and each attempt restarts its own timeout window, so the
  // dashboard must measure OVERDUE from the current attempt, not from the run's first start (a healthy
  // unlimited run is long-lived by design). Registered here so the registry row says so explicitly.
  const isNvidiaRun = !isCc && !codex && (isNvidiaModel(wanted) || isNvidiaAgent(a.agent));
  if (resumeMax === Infinity && isNvidiaRun) run.touch({ unlimited: true, attemptStarted: Date.now() });

  // Read-only guard: prepare scratch dir and footer before first attempt
  let isReadOnly = READONLY_AGENT_RE.test(a.agent) && !process.env.ORCH_NO_READONLY_GUARD;
  const guardErrors = []; // guard failures never change the run outcome; they only add error lines
  let preDiff = null;
  let wtStatusBefore = null;
  let readonlyFooter = "";
  if (isReadOnly) {
    try {
      scratchDir = path.join(os.tmpdir(), `orch-scratch-${process.pid}-${Date.now()}`);
      fs.mkdirSync(scratchDir, { recursive: true });
    } catch (e) {
      guardErrors.push(`readonly guard skipped: ${e.message}`);
      scratchDir = null;
      isReadOnly = false;
    }
  }
  if (isReadOnly) {
    readonlyFooter = `\n- You are a read-only role. Do not create, modify or delete files anywhere except under the scratch dir \$ORCH_SCRATCH (${scratchDir}). Use it for any repro.`;
  }
  // Vision context injection: when --vision set AND agent has vision: true frontmatter
  let visionFooter = "";
  let visionEnv = {};
  if (a.vision && agentHasVision(a.agent)) {
    visionFooter = `\n- You may receive images. Analyze them as part of your task.`;
    visionEnv = { ORCH_VISION: "1" };
  }
  // The agent writes the report itself (cwd = --dir), so point it at the absolute report path:
  // a relative --report would land in the worktree, not the caller's run dir.
  const reportLine = a.report ? `\nWrite your report to ${path.resolve(a.report)} (absolute path; not the worktree).` : "";
  // Worktree fence: allowed roots, main checkout (if linked), pre-run snapshot, prompt footer.
  const reportDir = a.report ? path.dirname(path.resolve(a.report)) : null;
  const fenceRoots = allowedRoots(dir, out, reportDir);
  const fenceMain = findMain(dir);
  let fenceBefore = null;
  if (fenceMain) {
    const snap = gitStatusZ(fenceMain);
    fenceBefore = snap === null ? null : parseStatusZ(snap);
  }
  const fenceState = { paths: [], restored: [], left: [], suspected: [], notes: [], eventsByPath: new Map() };
  // A cc reader is told to read, not "create and edit files" (the OpenCode readers keep the shared footer).
  const fenceFooter = ccReader ? `\nYour worktree is ${dir}. Read it; do not create or edit files in it.\n` : footer(dir, out, fenceMain);
  // The cc reader's contract goes to `claude` as an appended system prompt file beside the run's out file.
  if (ccReader) {
    contractFile = out + ".contract.md";
    atomicWrite(contractFile, contract);
  }
  // Small-edit rule up front for writer (non-read-only) agents only: one model response is capped at about
  // 8k output tokens, so edits must be small pieces. Critic, senior and scout prompts do not get it.
  let smallEditFooter = "";
  if (!isReadOnly) {
    smallEditFooter = "\n- Make file changes in small pieces with the edit tool, one function or section at a time, and never write more than about 150 lines in one tool call, because one model response is capped at about 8k output tokens.";
  }
  const base = promptText + reportLine + FOOTER + readonlyFooter + visionFooter + fenceFooter + smallEditFooter
    + (codex ? "\n- " + codexFooter(a.agent) : "");
  const cliFor = (session, message) => {
    if (codex) {
      const readOnly = READONLY_AGENT_RE.test(a.agent);
      const workspace = ["-C", dir, "-s", readOnly ? "read-only" : "workspace-write"];
      // workspace-write covers only -C: a report dir outside the worktree (the main checkout's .opencode/reports)
      // must be added, or the writer cannot save its report. Never .git: oc-worker commits for codex writers.
      if (codexReportDir) workspace.push("--add-dir", codexReportDir);
      const options = ["--json", "--skip-git-repo-check"];
      const pin = model === "codex-default" ? [] : ["-m", model];
      // resume accepts the session and prompt, but -C and -s belong to exec.
      if (session) return ["exec", ...workspace, "resume", ...options, ...pin, session, safe(message)];
      return ["exec", ...options, ...workspace, ...pin, safe(message)];
    }
    if (isCc) {
      // The prompt comes right after -p: --tools and --allowedTools are variadic and would swallow a later positional.
      // --settings disableAllHooks: the owner's Stop hooks must not keep a finished run alive or dirty the worktree.
      // Writers keep cc-worker's argv byte-for-byte; readers swap the tool/permission flags (ccToolArgs) and get their
      // role contract with --append-system-prompt-file, placed before the variadic --tools so it cannot be swallowed.
      const contractArgs = contractFile ? ["--append-system-prompt-file", contractFile] : [];
      const cc = ["-p", safe(message), "--model", model, "--settings", CC_SETTINGS, ...contractArgs, ...ccToolArgs(a.agent), "--permission-prompts", "none", "--output-format", "stream-json", "--verbose"];
      if (session) cc.push("--resume", session);
      return cc;
    }
    // --standalone: a private opencode server on the run's stdio, so killTree ends the session (the server
    // exits when its pipe closes; the proc-tree sweep is the backstop) instead of leaving it writing in the
    // worktree via the shared service (ticket killed-run-stops-agent). Needs opencode >= 2.4 (--standalone).
    const cli = ["run", "--standalone", "--format", "json", "--auto", "--agent", a.agent, "--title", title];
    if (a.model) cli.push("--model", a.model);
    if (session) cli.push("--session", session);
    cli.push(safe(message));
    return cli;
  };

  // One spawn of opencode. Stdout activity (not stderr) is what keeps a run from counting as stalled.
  const attempt = (cli) =>
    new Promise((resolve, reject) => {
      const lines = [];
      let stderr = "";
      let killReason = null;
      let lastOut = Date.now();      // stall watchdog (updated by stdout + host-sleep hack)
      let stallSince = lastOut;      // stall decision clock: stdout AND an idle exemption restart it
      let lastRealOutput = null;     // real opencode stdout output only — used for the grace window
      let lastTick = Date.now();
      let maxSilence = 0;            // longest real stdout silence (receipt max_silence_s): exemptions never shrink it
      let cpuPrev = new Map();       // idle-exemption CPU baseline, one entry per test-matching tracked pid
      let lastLiveTest = null;       // newest liveTestChild result, sampled every watchdog tick
      const attemptStart = Date.now();
      let hungToolChild = null; // a descendant tool child killed because it outlived the idle window
      const childEnv = isReadOnly ? { ...workerEnv(), ORCH_SCRATCH: scratchDir, ...visionEnv } : { ...workerEnv(), ...visionEnv };
      // Only our watchdog can see suite-lock waits and live test children.
      if (!isCc && !codex) childEnv.ORCH_HEADLESS_OPENCODE = "1";
      if (isCc) childEnv.PEER_WAKE_MAX_MIN = "0"; // backstop for the hook-free flag: no peer-mail wake keeps the run alive
      // Opt-in OpenCode edit fence: merge per-run edit permissions into OPENCODE_CONFIG_CONTENT.
      // --kaggle-slot <s>: point the `kaggle` provider at host kaggle-<s> for this run only.
      const slotCfg = slotConfigOverride(a.kaggleSlot);
      if (slotCfg) {
        let cur = {};
        try { cur = JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT || "{}"); } catch {}
        childEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...cur, provider: { ...(cur.provider || {}), ...slotCfg.provider } });
      }
      if (process.env.ORCH_EDIT_FENCE === "1") {
        const existing = childEnv.OPENCODE_CONFIG_CONTENT;
        childEnv.OPENCODE_CONFIG_CONTENT = mergeEditFence(existing, dir, out);
      }
      const child = spawn(bin.cmd, [...(bin.pre || []), ...cli], { cwd: dir, env: childEnv, stdio: ["ignore", "pipe", "pipe"], shell: bin.shell, windowsHide: true, detached: process.platform !== "win32" });
      if (process.platform !== "win32") {
        try { prio.set(child.pid, 10); } catch {
          if (!prioWarned) { prioWarned = true; console.error(`oc-worker: could not set priority 10 on pid ${child.pid}: continuing at default niceness`); }
        }
      }
      if (sig.name) { killTree(child); } // signalled between the loop check and the spawn
      else sig.current = { child, hard: null };
      const tree = child.pid ? watch(child.pid, { since: attemptStart, everyMs: Number(process.env.ORCH_PROCTREE_MS) || 5000 }) : null;
      // Find a tracked descendant that has outlived the idle window (a hung tool child: node --test, npm, ...).
      // Only pids from this run's opencode tree are ever killed — never by name pattern. Exactly one live
      // candidate is the hung command; with more than one (a hung tool next to MCP servers / a pty daemon) the
      // pid cannot be identified and is not guessed — the normal stall kill of opencode runs instead.
      // `t.start` (from ps lstart via toISOString) is wall-clock time, so compare directly against the
      // wall-clock cutoff without skew (proc-tree already applies skew internally for its `since` checks).
      const findHungTool = () => {
        if (!tree) return null;
        const cutoff = Date.now() - idleMin * 60000;
        const candidates = [];
        for (const t of tree.tracked()) {
          const start = Date.parse(t.start);
          if (!Number.isFinite(start) || start >= cutoff) continue;
          if (!alive(t.pid)) continue; // tracked entries stay after death; never target a dead/recycled pid
          candidates.push(t);
        }
        return candidates.length === 1 ? candidates[0] : null;
      };
      let buf = "";
      // OpenCode retries a 429 itself (up to ~11 times) before an attempt fails, so a saturated key can throttle a run
      // for hours without one failed attempt. Feed those retries to the machine-wide Nvidia cap, throttled per run.
      const nvRun = isNvidiaRun;
      const retryRecordMs = Number(process.env.ORCH_NVIDIA_RETRY_RECORD_MS ?? 60_000);
      let retryRecordedAt = -Infinity;
      child.stdout.on("data", (d) => {
        lastOut = Date.now();
        stallSince = lastOut; // real output restarts both the silence measure and the stall decision
        lastRealOutput = Date.now(); // real opencode output, not the host-sleep hack
        events.write(d);
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          lines.push(line);
          if (codex) captureCodexUsage(line);
          if (nvRun && line.includes('"retry"') && line.includes("429") && Date.now() - retryRecordedAt >= retryRecordMs) {
            let ev = null;
            try { ev = JSON.parse(line); } catch {}
            if (ev?.type === "retry" && (ev.error?.status === 429 || /HTTP 429/.test(ev.error?.message || ""))) {
              retryRecordedAt = Date.now();
              try { recordNvidia429(slotDir()); } catch {}
            }
          }
          // Live progress: one stderr line per agent event, never the prompt body.
          if (progressOn && line.trim().startsWith("{")) {
            let ev = null;
            try { ev = JSON.parse(line); } catch {}
            const pl = ev && progressLine(ev, { elapsedMs: Date.now() - started, agentKind: isCc ? "claude" : "opencode" });
            if (pl) {
              process.stderr.write(pl + "\n"); // line-buffered: one write per progress line
              progressAt.lastPrint = Date.now();
            }
          }
        }
      });
      child.stderr.on("data", (d) => (stderr += d));
      // Grace: an active run at the deadline gets one extension instead of a kill.
      const GRACE_WINDOW_MS = 5 * 60000; // output within the last 5 minutes counts as active
      const arm = () => {
        clearTimeout(timer); // never leave a stale deadline timer pending when re-arming
        timer = setTimeout(() => {
          const active = lastRealOutput != null && Date.now() - lastRealOutput <= GRACE_WINDOW_MS;
          if (!graceUsed && graceMin > 0 && active) {
            graceUsed = true;
            effectiveDeadline += graceMin * 60000;
            run.touch({ timeoutMin: Math.round((effectiveDeadline - started) / 60000) });
            extendedMin = graceMin;
            arm(); // re-arm for the extended deadline
          } else {
            killReason = "timeout";
            killTree(child);
          }
        }, Math.max(0, effectiveDeadline - Date.now()));
      };
      let timer;
      arm();
      const watchdog = setInterval(() => {
        const now = Date.now();
        if (now - lastTick > 30_000) {
          // The host slept: never call that a stall, and give the stolen time back to the
          // deadline (capped at 2 h total). Re-arm so oc-worker active shows the new limit.
          const slept = sleepGapMs(lastTick, now, WATCHDOG_MS);
          if (slept > 0) {
            const { add, total } = sleepExtensionMs(totalSleptMs, slept, MAX_SLEEP_EXTENSION_MS);
            if (add > 0) {
              totalSleptMs = total;
              effectiveDeadline += add;
              run.touch({ timeoutMin: Math.round((effectiveDeadline - started) / 60000) });
              arm(); // re-arm for the extended deadline
            }
          }
          lastOut = now; // the host slept: never call that a stall
          stallSince = now;
        }
        lastTick = now;
        maxSilence = Math.max(maxSilence, Date.now() - lastOut);
        // Idle-exemption CPU baseline: sampled every tick. liveTestChild reads /proc only for
        // tracked test-matching pids and their tracked descendants (nothing at all when no test
        // command is in the tree); the stall branch below consumes lastLiveTest.
        try {
          if (tree) {
            const live = tree.tracked().filter((t) => {
              try {
                return alive(t.pid);
              } catch {
                return false;
              }
            });
            lastLiveTest = liveTestChild(live, { prev: cpuPrev });
          }
        } catch {
          lastLiveTest = null;
        }
        // Progress heartbeat: nothing printed for the quiet window — at most one line per window.
        if (progressOn && progressQuietMs > 0 && !killReason) {
          const sincePrint = now - (progressAt.lastPrint || started);
          if (sincePrint >= progressQuietMs && now - progressAt.lastBeat >= progressQuietMs) {
            progressAt.lastBeat = now;
            progressAt.lastPrint = now;
            process.stderr.write(progressFormat(now - started, `waiting (no output ${progressMinutes(now - lastOut)}m)`) + "\n");
          }
        }
        if (idleMin > 0 && !killReason && Date.now() - stallSince > idleMin * 60000) {
          // Idle exemption (suite lock / live test): the run is waiting, not stuck — kill nothing.
          // The lock dir is read only here, when the stall rule would otherwise fire, never every tick.
          let exempt = null;
          try {
            const live = new Set();
            if (Number.isInteger(child.pid)) live.add(child.pid);
            if (tree) {
              for (const t of tree.tracked()) {
                try {
                  if (alive(t.pid)) live.add(t.pid);
                } catch {}
              }
            }
            const lock = suiteLockState(live);
            if (lock) exempt = { kind: "lock", holder: lock.holder };
            else if (lastLiveTest) exempt = { kind: "test", cmd: String(lastLiveTest.cmd || "test").slice(0, 60) };
          } catch {}
          if (exempt) {
            stallSince = Date.now(); // waiting is progress for the stall decision; maxSilence still measures real stdout silence
            progressEmit(exempt.kind === "lock"
              ? `waiting on suite lock (holder: ${(exempt.holder || "unknown").slice(0, 80)})`
              : `test run still working (${exempt.cmd || "test"})`);
          } else {
            const hung = findHungTool();
            if (hung) {
              // Kill only the hung tool child; opencode survives and is nudged by the tool failure. Never
              // resolve while `child` is alive: a second opencode on the same session/worktree is exactly the
              // bug killed-run-stops-agent fixed. If it stays silent for another idle window, the normal stall
              // path below kills opencode, and the resume message carries `hungToolChild` into the nudge line.
              hungToolChild = hung;
              try { process.kill(hung.pid, "SIGKILL"); } catch {}
              lastOut = Date.now(); // the tool kill is progress: restart the silence clock
              stallSince = lastOut;
            } else {
              killReason = "stalled";
              killTree(child);
            }
          }
        }
      }, WATCHDOG_MS);
      child.on("error", (e) => {
        if (sig.current?.child === child) { clearTimeout(sig.current.hard); sig.current = null; }
        clearTimeout(timer);
        clearInterval(watchdog);
        tree?.stop();
        reject(e);
      });
      child.on("close", async (code) => {
        clearTimeout(timer);
        clearInterval(watchdog);
        if (sig.current?.child === child) { clearTimeout(sig.current.hard); sig.current = null; }
        if (buf.trim()) lines.push(buf);
        let orphans = [];
        try {
          orphans = (await tree?.sweep()) || [];
        } catch {} // a watcher failure never changes a run's outcome
        tree?.stop();
        resolve({ code, lines, stderr, killReason, maxSilence, orphans, hungToolChild });
      });
    });

    const resumed = [];
    const alls = [];
    const tokens = { input: 0, output: 0, reasoning: 0, cache_read: 0 };
    let cost = 0;
    let maxSilenceMs = 0;
    let attempts = 0;
    const orphansKilled = [];
    let r;
    let sum;
    let errors;
    let classifyErrors;
    let receiptExitOverride;
    let stall = null; // "done-no-commit" when a writer worker's clean DONE left HEAD unchanged and the tree clean
    // Read-only guard pre-snapshot (inside try so errors is in scope)
    if (isReadOnly) {
      try {
        preDiff = installedState(diff());
      } catch (e) {
        guardErrors.push(`readonly guard skipped: ${e.message}`);
      }
      try {
        wtHeadBefore = gitOut(dir, ["rev-parse", "HEAD"]);
        wtStatusBefore = gitOut(dir, ["status", "--porcelain"]);
      } catch (e) {
        guardErrors.push(`readonly guard skipped: ${e.message}`);
      }
    }
    let cli = cliFor(a.session, base);
    r = { code: null, lines: [], stderr: "", killReason: null, maxSilence: 0, orphans: [] }; // stands in if signalled before any attempt
    sum = summarize([]);
    errors = [];
    classifyErrors = [];
    for (;;) {
      if (sig.name) break;
      attempts++;
      // Each attempt gets its own --timeout-min window: there is no total retry/time budget for default
      // Nvidia recovery, so the deadline is restarted on every resume.
      effectiveDeadline = Date.now() + a.timeoutMin * 60000;
      const t0 = Date.now();
      // Every attempt restarts the per-attempt clock: the registry's OVERDUE check uses it instead of the
      // run's first start, so an unlimited Nvidia recovery that is healthy between attempts is never
      // OVERDUE (there is still no total retry/time budget).
      run.touch({ attemptStarted: t0 });
      r = await attempt(cli);
      // Worktree fence: scan this attempt's events for exact escapes; check main for suspected dirt.
      try {
        foldEscapes(fenceState, { lines: r.lines, roots: fenceRoots, dir, main: fenceMain, beforeStatus: fenceBefore, out });
      } catch (e) {
        fenceState.notes.push(`worktree fence scan failed: ${e.message}`);
      }
      for (const o of r.orphans) orphansKilled.push({ pid: o.pid, cmd: String(o.cmd || "").slice(0, 120) });
      if (r.hungToolChild) orphansKilled.push({ pid: r.hungToolChild.pid, cmd: String(r.hungToolChild.cmd || "").slice(0, 120) });
      sum = codex ? summarizeCodex(r.lines) : isCc ? summarizeClaude(r.lines) : summarize(r.lines);
      maxSilenceMs = Math.max(maxSilenceMs, r.maxSilence);
      for (const k of Object.keys(tokens)) tokens[k] += sum.tokens[k];
      cost += sum.cost;
      if (sum.all.trim()) alls.push(sum.all);
      errors = sum.errors.slice();
      if (codex && /stream disconnected|connection (?:lost|dropped)/i.test([...errors, r.stderr].join(" ")) && r.code) {
        errors.push("ECONNRESET: Codex stream dropped");
      }
      if (codex && !sum.all) {
        const detail = [...errors, r.stderr].join(" ");
        if (/unauthorized|not logged in|codex login|unauthenticated|\b401\b/i.test(detail)) errors.push("authentication_error");
        else if ([429, 429 % 256].includes(r.code) || /too many requests|usage_limit_reached/i.test(detail)) errors.push("Codex quota exceeded");
      }
      if (r.killReason === "stalled") errors.push(`stalled — no output for ${idleMin} min`);
      // stderr is always shown in the receipt, but it is pool/drop evidence only when the attempt did not finish cleanly
      const clean = !r.killReason && r.code === 0 && Boolean(sum.final);
      classifyErrors = errors.slice();
      if (r.stderr.trim()) {
        errors.push(r.stderr.slice(-500));
        if (!clean) classifyErrors.push(r.stderr.slice(-500));
      }
      // A stall or an attempt timeout is retryable: resume the same session after backoff. A pool-side
      // error (rate-limit/429, drop, provider 5xx/overload) with no killReason is also retryable.
      // Deterministic config/auth/invalid-request/not-in-plan failures are not (resumeReason stays null).
      let resumeReason;
      if (!clean && !r.killReason) {
        resumeReason = resumableReason(classifyErrors, wanted || (isNvidiaAgent(a.agent) ? `nvidia/${a.agent}` : null));
      } else if (r.killReason === "stalled") {
        resumeReason = "stalled";
      } else if (r.killReason === "timeout" && (isNvidiaModel(wanted) || isNvidiaAgent(a.agent))) {
        // Timeout/resume is resumable for Nvidia (same session, unlimited backoff). Non-Nvidia timeouts
        // keep their original behavior: exit 4, no second spawn (non-Nvidia behavior unchanged).
        resumeReason = "timeout";
      } else {
        resumeReason = null;
      }
      const interrupted = resumeReason != null;
      const nvidiaRun = isNvidiaModel(wanted) || isNvidiaAgent(a.agent);
      // An Nvidia rate limit shrinks the machine-wide Nvidia cap for the next admissions (slots.mjs nvidiaCap).
      if (nvidiaRun && (resumeReason === "quota" || resumeReason === "rate-limit")) {
        try { recordNvidia429(slotDir()); } catch {}
      }
      // Capped exponential backoff over the number of prior resumes, so the unlimited loop never
      // hammers Nvidia. baseMs defaults to ORCH_RESUME_WAIT_MS (30 s); rate-limit/quota also honors
      // ORCH_RATE_LIMIT_WAIT_MS as a floor. No provider retry-after is extracted here yet; the env
      // floor is the operator's retry-after when no per-error value is available.
      const baseWaitMs = Number(process.env.ORCH_RESUME_WAIT_MS ?? 30_000);
      const rateLimitFloorMs = (resumeReason === "quota" || resumeReason === "rate-limit")
        ? Number(process.env.ORCH_RATE_LIMIT_WAIT_MS ?? 60_000)
        : 0;
      const waitMs = Math.max(resumeBackoffMs(resumed.length, { baseMs: baseWaitMs }), rateLimitFloorMs);
      // If a session id exists, same-session recovery for a retryable Nvidia failure must not depend on
      // prior text output: the resume message carries the Mandate context (git status/diff). Stalled runs
      // (any agent) may also be resumed silently with a session. A pre-output non-Nvidia retryable failure
      // (e.g. quota) falls back through the chain instead of resuming.
      const canResumeSilent = r.killReason === "stalled" || (nvidiaRun && Boolean(sum.session));
      // A retryable Nvidia failure with NO session at all (a pre-output 429, drop, provider error or
      // timeout) cannot resume in place: rerun the ORIGINAL prompt on the SAME agent, with the same
      // capped backoff and the same unlimited default. It never hops to another pool. When a session id
      // DOES exist it is preserved: the normal same-session resume path below runs instead, so a 429 that
      // arrives before any output still continues that session rather than restarting it.
      const freshRetry = !sig.name && nvidiaRun && Boolean(resumeReason) && !sum.session
        && (resumeMax === Infinity || resumed.length < resumeMax);
      if (freshRetry) {
        const whyFresh = resumeReason === "rate-limit" || resumeReason === "quota"
          ? "nvidia 429 before output — fresh retry"
          : `nvidia ${resumeReason} before any session — fresh retry`;
        resumed.push({ session: null, reason: whyFresh, waitMs, seconds: Math.round((Date.now() - t0) / 1000) });
        progressEmit(`retry ${a.agent} (${maskSecrets(whyFresh)}, waiting ${Math.round(waitMs / 1000)} s)`);
        if (waitMs > 0) await new Promise((res) => { const t = setTimeout(res, waitMs); sig.wake = () => { clearTimeout(t); res(); }; });
        sig.wake = null;
        cli = cliFor(a.session, base); // the original prompt (a.session is only the caller's --session, if any)
        continue;
      }
      // No total retry/time budget: only owner interruption, a non-retryable failure, missing output/session,
      // or an explicit --resume cap stops recovery. Each attempt keeps its own --timeout-min window.
      if (sig.name || !interrupted || (!sum.all.trim() && !canResumeSilent) || !sum.session || (resumeMax !== Infinity && resumed.length >= resumeMax)) break;
      const why = r.killReason === "stalled" ? `no output for ${idleMin} min`
        : resumeReason === "truncated" ? "output token limit"
        : (classifyErrors.find((e) => classify([e])?.reason === resumeReason) || errors[0] || "dropped").slice(0, 80);
      resumed.push({ session: sum.session, reason: why, waitMs, seconds: Math.round((Date.now() - t0) / 1000) });
      progressEmit(`retry ${a.agent} (${maskSecrets(why)})`);
      if (waitMs > 0) await new Promise((res) => { const t = setTimeout(res, waitMs); sig.wake = () => { clearTimeout(t); res(); }; });
      sig.wake = null;
      // The resume message: commits since the run's base (ticket.json `base`, passed through from
      // streamPreflight without re-reading the file; otherwise `git merge-base HEAD origin/main`),
      // then status and diff stat. The log is bounded (-n 30); an empty or unresolvable log prints
      // `(no commits yet)` and never throws or blocks the resume.
      let log = null;
      const ticketBase = a.base;
      if (ticketBase) {
        // The ticket base resolves: show commits since it. When base..HEAD is empty leave log
        // null so the message prints (no commits yet) — do NOT fall back to merge-base, that
        // would show commits the worker never made on this ticket branch.
        const out = gitOut(dir, ["log", "--oneline", "-n", "30", `${ticketBase}..HEAD`]);
        if (out && out !== "(clean)" && out !== "(git unavailable)") {
          log = `git log --oneline ${ticketBase}..HEAD:\n${out}`;
        }
      } else {
        // No ticket base (non-stream run): fall back to merge-base HEAD origin/main.
        const mergeBase = gitOut(dir, ["merge-base", "HEAD", "origin/main"]);
        if (mergeBase && mergeBase !== "(clean)" && mergeBase !== "(git unavailable)") {
          const out = gitOut(dir, ["log", "--oneline", "-n", "30", `${mergeBase}..HEAD`]);
          if (out && out !== "(clean)" && out !== "(git unavailable)") {
            log = `git log --oneline ${mergeBase}..HEAD:\n${out}`;
          }
        }
      }
      const msg = resumeMessage({
        why,
        status: gitOut(dir, ["status", "--short"]),
        diffStat: gitOut(dir, ["diff", "--stat"]),
        log,
        hungToolChild: r.hungToolChild,
        idleMin,
        truncated: resumeReason === "truncated",
        readOnly: isReadOnly,
        agent: a.agent,
      });
      cli = cliFor(sum.session, msg);
    }
    postAttempt = true; // A2: the attempt loop finished; a signal now lands after the last attempt
    events.end();
    // Worktree fence: finalize the escape check.
    const { escaped } = finalizeEscapes(fenceState);
    // Any escaped path with a completed write means this run wrote outside its
    // worktree: fail the run so the desk escalates instead of sending it to a
    // critic. Suspected-only or attempted-but-not-completed writes are just a
    // warning in the receipt; exit unchanged.
    if (fenceState.paths.length > 0) {
      errors.push(...fenceState.notes);
      const anyCompleted = Array.from(fenceState.eventsByPath.values()).some(hasCompletedWrite);
      if (anyCompleted) {
        receiptExitOverride = "escaped-worktree";
        errors.push(`escaped-worktree: ${fenceState.paths.length} path(s) written outside the worktree`);
      }
    }
    // Suspected-only (main went dirty, no tool event of ours): `escaped.suspected` in the receipt is the warning;
    // no errors[] entry, exit unchanged. Main is often busy with other sessions.
    const killedBySignal = sig.name && signalPreSettle; // A2: "killed" only if the signal landed before the loop settled
    const killReason = killedBySignal ? "killed" : r.killReason;
    if (killedBySignal) errors.push(`killed by ${sig.name}`);
    // Landed work: a timed-out or stalled run whose commit made it in counts as done.
    // HEAD moved, tree is clean, and the --report file's status line says DONE.
    let landed;
    if (killReason === "timeout" || killReason === "stalled") {
      try {
        const headAfter = gitOut(dir, ["rev-parse", "HEAD"]);
        const status = gitOut(dir, ["status", "--porcelain"]);
        const headMoved = wtHeadBefore != null && wtHeadBefore !== "(git unavailable)"
          && headAfter !== "(git unavailable)" && headAfter !== wtHeadBefore;
        const clean = status === "" || status === "(clean)";
        const report = a.report ? statusLine(readText(path.resolve(dir, a.report))) : "";
        const reportDone = report.startsWith("RESULT: DONE");
        if (headMoved && clean && reportDone) landed = { head_before: wtHeadBefore, head_after: headAfter };
      } catch {}
    }
    const all = alls.join("\n\n");
    if (killReason && all.trim()) {
      // Partial work survives a timeout or stall; the status line makes it impossible to mistake for a finished run.
      const why = killReason === "killed" ? `killed by ${sig.name}` : killReason === "stalled" ? `stalled — no output for ${idleMin} min` : `timeout after ${a.timeoutMin} min (current attempt window)`;
      fs.writeFileSync(out, `RESULT: BLOCKED: ${why} — partial output below\n\n${all}\n`);
      sum.final = "";
    } else if (sum.final) fs.writeFileSync(out, sum.final.endsWith("\n") ? sum.final : sum.final + "\n");
    // ORCH_TEST_POSTRUN_PAUSE_MS: test-only pause once <out> has been written, so a test can land a
    // SIGTERM after a clean attempt and assert the receipt stays clean (default 0: no pause).
    const postRunPauseMs = Number(process.env.ORCH_TEST_POSTRUN_PAUSE_MS || 0);
    if (postRunPauseMs > 0) await new Promise((res) => setTimeout(res, postRunPauseMs));
    const code = r.code;

    // Read-only guard: compare with the pre-run snapshot. Never changes status/exit.
    const tampered = [];
    let worktreeChanged = null;
    if (isReadOnly && preDiff) {
      try {
        const postDiff = diff();
        const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-tampered";
        for (const c of postDiff.changes) {
          if (preDiff.get(c.target) === fileSha(c.target)) continue; // drift that existed before the run is the owner's
          try {
            let backupPath = null;
            if (fs.existsSync(c.target)) {
              const home = homeDir();
              const rel = path.relative(home, c.target).replace(/^(\.\.[\\/])+/, "outside/");
              backupPath = path.join(home, ".config", "orchestrator", "backups", stamp, rel);
              fs.mkdirSync(path.dirname(backupPath), { recursive: true });
              fs.copyFileSync(c.target, backupPath);
            }
            fs.mkdirSync(path.dirname(c.target), { recursive: true });
            fs.writeFileSync(c.target, c.content);
            tampered.push({ target: c.target, backup: backupPath, restored: true });
            guardErrors.push(`read-only role modified installed file ${c.target} (restored)`);
          } catch (e) {
            guardErrors.push(`readonly guard restore failed for ${c.target}: ${e.message}`);
          }
        }
      } catch (e) {
        guardErrors.push(`readonly guard skipped: ${e.message}`);
      }
    }
    if (isReadOnly && wtHeadBefore !== null) {
      try {
        const head = gitOut(dir, ["rev-parse", "HEAD"]);
        const status = gitOut(dir, ["status", "--porcelain"]);
        if (head !== wtHeadBefore || status !== wtStatusBefore) {
          worktreeChanged = { head_before: wtHeadBefore, head_after: head, status_before: wtStatusBefore, status_after: status };
          guardErrors.push("read-only role changed the worktree");
        }
      } catch (e) {
        guardErrors.push(`readonly guard skipped: ${e.message}`);
      }
    }
    errors.push(...guardErrors);
    const writer = isWriterWorkerAgent(a.agent, a.role);
    const firstLine = (sum.final.split("\n").find(l => l.trim()) || "").slice(0, 200);
    let verdict = statusLine(sum.final) || (a.report ? statusLine(readText(path.resolve(a.report))) : "") || null;
    const done = !killReason && code === 0 && (/^RESULT:/.test(verdict) ? verdict : firstLine).startsWith("RESULT: DONE");
    // Branch fence: a writer worker must finish on the branch it started on. A worker that created or
    // switched to its own branch instead of the worktree's branch (e.g. worker-nvidia's own
    // feat/<ticket> instead of worktree/<ticket>) is a failed run — receipt exit `branch-switched`,
    // error line naming both branches; oc-worker never switches it back automatically.
    // The check runs for clean finishes (below) and for timed-out / stalled / killed writer runs:
    // when the branch differs, `landed` is cleared so a timed-out run whose commit landed on the
    // wrong branch is not honoured as `done` and sent to the critic.
    if (writer) {
      const branchAfter = gitOut(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const branchReal = wtBranchBefore != null && wtBranchBefore !== "(git unavailable)";
      const branchChanged = branchReal && branchAfter !== "(git unavailable)" && branchAfter !== wtBranchBefore;
      if (branchChanged && !receiptExitOverride) {
        receiptExitOverride = "branch-switched";
        stall = "branch-switched";
        errors.push(`branch-switched: worker started on ${wtBranchBefore} but finished on ${branchAfter}`);
        landed = null;
      }
    }
    // The Codex sandbox cannot update the worktree index. Checkpoint timeouts without
    // promoting partial work to landed, and never retry or re-pool a rejected commit.
    let commitSha, fallbackNote;
    const sandboxBlock = codex && writer && !killReason && code === 0 && codexSandboxBlock(verdict);
    if (!receiptExitOverride && codex && writer && (done || killReason === "timeout" || sandboxBlock)) {
      try {
        commitSha = commitCodexWork(dir, out, a, sandboxBlock);
        if (sandboxBlock && commitSha) {
          fallbackNote = `Codex sandbox commit fallback: ${verdict}`;
          verdict = "RESULT: DONE";
        }
      } catch (e) {
        receiptExitOverride = "blocked";
        verdict = "RESULT: BLOCKED: oc-worker could not commit Codex work";
        errors.push(String(e.stderr || e.message).trim());
        classifyErrors = [];
      }
    }
    // done-no-commit / done-uncommitted: a writer worker's clean RESULT: DONE that left HEAD unchanged (for a
    // codex writer, after commitCodexWork above). runChain breaks on both (no fallback hop, no pool-health
    // down-mark); workerOutcome maps both to "error", so desk.mjs escalates them as `worker-error`.
    if (!receiptExitOverride && writer && done) {
      const headAfter = gitOut(dir, ["rev-parse", "HEAD"]);
      const tree = gitOut(dir, ["status", "--porcelain"]);
      const clean = tree === "" || tree === "(clean)";
      const headReal = wtHeadBefore != null && wtHeadBefore !== "(git unavailable)";
      const headSame = headReal && headAfter !== "(git unavailable)" && headAfter === wtHeadBefore;
      if (headReal && headSame) {
        if (clean) {
          receiptExitOverride = "done-no-commit";
          stall = "done-no-commit";
          errors.push(`done-no-commit: RESULT: DONE but HEAD unchanged (${headAfter}) and tree clean`);
        } else {
          receiptExitOverride = "done-uncommitted";
          stall = "done-uncommitted";
          errors.push(`done-uncommitted: RESULT: DONE but HEAD unchanged (${headAfter}) and tree dirty`);
        }
      }
    }
    const readonlyViolation = tampered.length > 0 || worktreeChanged !== null;
    let gateResult = VERDICT_AGENT_RE.test(a.agent) && sum.final
      ? gate(sum.final, { free: gateFree(a) })
      : null;
    if (readonlyViolation && gateResult) gateResult = { ...gateResult, effective: "INVALID", reasons: [...gateResult.reasons, "readonly_violation"] };
    const receipt = {
      agent: a.agent,
      model: codex ? sum.model || model : model,
      ...(codex ? { harness: "codex" } : {}),
      session: sum.session,
      exit: receiptExitOverride ?? killReason ?? code,
      seconds: Math.round((Date.now() - started) / 1000),
      tokens,
      cost: Number(cost.toFixed(6)),
      first_line: receiptExitOverride === "blocked" || fallbackNote ? verdict : firstLine,
      verdict,
      ...(fallbackNote ? { notes: [fallbackNote] } : {}),
      ...(commitSha ? { committed_by: "oc-worker", commit_sha: commitSha } : {}),
      out: sum.final || (killReason && all.trim()) ? out : null,
      partial: Boolean(killReason && all.trim()),
      errors,
      max_silence_s: Math.round(maxSilenceMs / 1000),
      queued_s: Math.round(queuedMs / 1000), // seconds spent waiting for a slot (nvidia + worker together)
      resumed,
      attempts,
      ...(providerSlot && !isCc && !codex ? { provider_slot: `nvidia ${providerSlot.index}/${providerSlot.cap}` } : {}),
      ...(orphansKilled.length ? { orphans_killed: orphansKilled } : {}),
      ...(landed ? { landed } : {}),
      ...(stall ? { stall } : {}),
      ...(extendedMin !== undefined ? { extended_min: extendedMin } : {}),
      slept_ms: totalSleptMs, // host-sleep time given back to the deadline (0 when none, capped at 2 h)
      // An orchestrator's own events do not include the subagents it spawned; price the whole tree.
      tree: sum.session && !isCc && !codex ? sessionTree(sum.session) : null,
      // Read-only guard fields
      ...(tampered.length ? { tampered } : {}),
      ...(worktreeChanged ? { worktree_changed: worktreeChanged } : {}),
      ...(readonlyViolation ? { readonly_violation: true } : {}),
      // Worktree fence: only present when something escaped or was suspected.
      ...(escaped ? { escaped } : {}),
      // Claude Code weekly pace at launch (M4): read once per launch, never fails the run.
      cc_pace: a.ccPace ?? ccPaceRecord(null, false, a.role ?? null),
      // Go pace at launch (G4b shadow): read once per launch, never fails the run. G5b wires routing.
      go_pace: a.goPace ?? goPaceRecord(null),
      // The stream's pool profile (auto | claude | codex | opencode): which pool harness this run was pinned to.
      pool_profile: a.poolProfile,
      ...(a.kaggle ? { kaggle: a.kaggle } : {}),
      // Critics: the mechanical decision, not the critic's own claim (free critics find, then approve).
      gate: gateResult,
      // Vision metadata
      vision: a.autoVision
        ? { auto_detected: true, images_detected: a.autoVisionImages.length, total_bytes: a.autoVisionTotalSize, images: a.autoVisionImages.map(img => ({ type: img.type, path: img.path || img.url || img.mime, size: img.size || img.estimatedSize })) }
        : a.vision
          ? { auto_detected: false, explicit: true }
          : undefined,
    };
    atomicWrite(out + ".receipt.json", JSON.stringify(receipt, null, 2) + "\n");
    Object.defineProperty(receipt, "classifyErrors", { value: classifyErrors, enumerable: false }); // for runWithFallback; not serialized
    receipt.status = killedBySignal ? sig.code : killReason ? 4 : code ? 5 : sum.final ? 0 : 3;
    // A run with at least one completed escaped write is a failed run (non-zero
    // exit) so the desk escalates instead of sending it to a critic. Status 5 is
    // set for escaped-worktree (a completed write), blocked and done-no-commit;
    // an attempted-only escape (path recorded, no completed write) leaves exit
    // and status unchanged — it is a warning, not a failure.
    if (receipt.exit === "escaped-worktree" && !killedBySignal) receipt.status = 5;
    if ((receipt.exit === "done-no-commit" || receipt.exit === "blocked") && !killedBySignal) receipt.status = 5;
    if (receipt.exit === "done-uncommitted" && !killedBySignal) receipt.status = 5;
    if (receipt.exit === "branch-switched" && !killedBySignal) receipt.status = 5;
    return receipt;
  } finally {
    clearInterval(kickTimer);
    run.end();
    release();
    for (const [n, h] of handlers) process.off(n, h);
    if (contractFile) {
      try { fs.rmSync(contractFile, { force: true }); } catch {} // a delete error is ignored
    }
    // Clean up scratch dir for read-only roles
    if (scratchDir && fs.existsSync(scratchDir)) {
      try {
        fs.rmSync(scratchDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function fileSha(p) {
  let c = "";
  try { c = fs.readFileSync(p, "utf8").replace(/\r\n/g, "\\n"); } catch {}
  return crypto.createHash("sha256").update(c).digest("hex");
}
// target -> sha256 of what is on disk now (or "") for every target install.diff() says differs from the repo.
function installedState(d) {
  if (process.env.ORCH_TEST_GUARD_FAULT) throw new Error("injected guard fault"); // test hook: simulate install.diff() failing
  return new Map(d.changes.map((c) => [c.target, fileSha(c.target)]));
}

function codexBlocked(a, reason) {
  const verdict = `RESULT: BLOCKED: ${reason}`;
  const receipt = {
    agent: a.agent, harness: "codex", model: modelFor(a.agent, a, a.model), session: a.session ?? null,
    exit: "blocked", verdict, first_line: verdict, seconds: 0, tokens: null, cost: 0, attempts: 0,
    out: null, partial: false, errors: [reason], pool_profile: a.poolProfile, cc_pace: a.ccPace, go_pace: a.goPace,
  };
  atomicWrite(path.resolve(a.out) + ".receipt.json", JSON.stringify(receipt, null, 2) + "\n");
  return { ...receipt, status: 5 };
}

function codexDirtyReason(dir) {
  try {
    const status = gitTimed(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], 10000);
    if (!status) return;
    const paths = [...parseStatusZ(status).keys()].slice(0, 5).map(p => p.replace(/[\r\n]/g, " "));
    return `worktree not clean before codex run: ${paths.join(", ")}`;
  } catch (e) {
    // Plain scratch directories have no index and commitCodexWork skips them.
    if (!fs.existsSync(path.join(dir, ".git")) && /not a git repository/i.test(e.stderr)) return;
    return "worktree not clean before codex run: git status failed";
  }
}

// Resolve missing report directories from their nearest existing ancestor. A dangling
// symlink is not a missing directory: its eventual target cannot be verified.
function canonicalReportDir(dir) {
  const missing = [];
  while (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    missing.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  const ancestor = fs.realpathSync(dir);
  return { canonical: path.join(ancestor, ...missing), ancestor };
}

// Check the actual grant, including nested repositories. Stream entries to bound
// the work even for a single huge directory. Never descend through symlinks.
function checkReportSubtree(root) {
  const pending = [root];
  let remaining = 2000;
  while (pending.length) {
    const current = pending.pop();
    const handle = fs.opendirSync(current);
    try {
      for (let entry; (entry = handle.readSync()); ) {
        if (--remaining === 0 || entry.name === ".git") throw new Error("unsafe report directory");
        if (entry.isDirectory()) pending.push(path.join(current, entry.name));
      }
    } finally {
      handle.closeSync();
    }
  }
}

function codexExtraDir(dir, reportDir) {
  const { canonical, ancestor } = canonicalReportDir(reportDir);
  const contains = (parent, child) => {
    const rel = path.relative(parent, child);
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
  };
  const gitDirs = gitTimed(dir, ["rev-parse", "--absolute-git-dir", "--git-common-dir"], 10000).split("\n");
  if (gitDirs.length !== 2 || [reportDir, canonical].some(p => p.split(path.sep).includes(".git"))) {
    throw new Error("unsafe report directory");
  }
  for (const entry of gitDirs) {
    const metadata = fs.realpathSync(path.resolve(dir, entry));
    if (contains(canonical, metadata) || contains(metadata, canonical)) throw new Error("unsafe report directory");
  }
  if (contains(fs.realpathSync(dir), canonical)) return;

  // A missing report path still inherits its nearest existing parent's checkout.
  let top;
  try {
    top = gitTimed(ancestor, ["rev-parse", "--show-toplevel"], 10000);
  } catch (e) {
    if (!/not a git repository/i.test(e.stderr)) throw e;
  }
  if (top) {
    // Git lists the main checkout first. A sibling worktree or a foreign
    // checkout pointing at the same metadata must not inherit this exception.
    const first = gitTimed(dir, ["worktree", "list", "--porcelain", "-z"], 10000).split("\0", 1)[0];
    if (!first.startsWith("worktree ") || fs.realpathSync(top) !== fs.realpathSync(first.slice("worktree ".length))) {
      throw new Error("unsafe report directory");
    }
  }
  if (canonical === ancestor) checkReportSubtree(canonical);
  return canonical;
}

function codexSandboxBlock(verdict) {
  const reason = /^RESULT: BLOCKED:\s*(.+)$/.exec(verdict)?.[1];
  // statusLine caps the verdict at 200 characters. A clipped reason could hide
  // a second blocker or a hook rejection. Never retry a policy decision.
  if (!reason || verdict.length >= 200 || /^question\b/i.test(reason)) return false;
  if (/\b(public[- ]?guard|hooks?|pre-commit|commit-msg|policy|refused|rejected)\b/i.test(reason)) return false;

  // Require a whole diagnostic, including any cause after a colon. Unknown
  // clauses stay blocked even when another clause names a sandbox error.
  const diagnostic = reason.replace(/^(?:fatal|error):\s*/i, "")
    .replace(/\.$/, "").replace(/ and escalation failed$/i, "");
  return diagnostic.split(/\s*(?:[:,;]|\band\b)\s*/i).every(part =>
    /^(?:git (?:add|commit|stage|staging) (?:failed|failure|blocked)|(?:cannot|could not|unable to|failed to) (?:run )?git (?:add|commit|stage))$/i.test(part)
    || /^(?:(?:git (?:worktree )?metadata|\.git|(?:worktree |git )?index|filesystem|file system) (?:is )?)?read-only(?: file ?system)?$/i.test(part)
    || /^(?:(?:cannot|could not|unable to|failed to) (?:create|write|open) )?['"]?(?:\S+\/)?index\.lock['"]?(?: (?:is )?(?:read-only|unwritable))?$/i.test(part)
    || /^(?:(?:cannot|could not|unable to|failed to) (?:take|acquire) )?(?:the )?(?:shared )?suite[ -]lock(?: (?:is )?(?:read-only|unavailable|unwritable))?$/i.test(part)
    || /^(?:EPERM|EROFS)(?: (?:on|opening) (?:child[- ]process )?(?:pipes?|loopback(?: sockets?)?))?$/i.test(part)
  );
}

// Run in the supervisor, with normal Git hooks and inherited author identity.
// Do not stage the launcher’s output or report when they live inside the worktree.
function commitCodexWork(dir, out, a, requireTracked = false) {
  if (!fs.existsSync(path.join(dir, ".git"))) return; // scratch, non-repository launch
  const git = (...args) => execFileSync("git", args, {
    cwd: dir, encoding: "utf8", timeout: 120000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const root = fs.realpathSync(dir);
  const paths = ["."];
  for (const file of [out, out + ".events.jsonl", out + ".receipt.json", out + ".detached.log", out + ".detached.out", a.report]) {
    if (!file) continue;
    const { canonical } = canonicalReportDir(path.dirname(path.resolve(file)));
    const rel = path.relative(root, path.join(canonical, path.basename(file)));
    if (rel && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) paths.push(`:(exclude,literal)${rel}`);
  }
  if (!git("status", "--porcelain", requireTracked ? "--untracked-files=no" : "--untracked-files=normal", "--", ...paths)) return;
  const round = path.basename(out).match(/-r(\d+)\b/)?.[1] ?? "1";
  git("add", "-A", "--", ...paths);
  git("commit", "-m", `${a.ticket || ticketIdOf(out)}: codex-worker r${round}`);
  return git("rev-parse", "HEAD");
}

function gitOut(dir, argv) {
  try {
    return execFileSync("git", ["-C", dir, ...argv], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim() || "(clean)";
  } catch {
    return "(git unavailable)";
  }
}

export function runsDir() {
  return path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "runs");
}

// The dashboard script, if installed: kicking it rebuilds the HTML in the background when stale.
function kickDashboard() {
  const dash = path.join(process.env.ORCH_HOME || os.homedir(), ".claude", "hooks", "cross-harness-statusline.js");
  if (process.env.ORCH_NO_DASH || !fs.existsSync(dash)) return;
  if (fs.existsSync(path.join(process.env.ORCH_HOME || os.homedir(), ".config", "orchestrator", "dashboard.off"))) return;
  try {
    spawn(process.execPath, [dash, "--kick"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {}
}

/** Register a running oc-worker so the dashboard can show it live; touch() refreshes + kicks, end() removes. */
export function registerRun(info) {
  const dir = runsDir();
  const file = path.join(dir, `${process.pid}-${info.started}.json`);
  const write = (extra = {}) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, ...info, ...extra, heartbeat: new Date().toISOString() }));
    } catch {}
  };
  write();
  kickDashboard();
  return {
    touch(extra) {
      // An override (e.g. the grace-extended timeoutMin) sticks: later heartbeats call touch() with no argument.
      if (extra) Object.assign(info, extra);
      write();
      kickDashboard();
    },
    end() {
      try {
        fs.rmSync(file, { force: true });
      } catch {}
      kickDashboard();
    },
  };
}

/** Compact duration for the active list: 45s, 26m, 3h12m, 2d5h. */
export function fmtDur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? `${m % 60}m` : ""}`;
  return `${Math.floor(h / 24)}d${h % 24 ? `${h % 24}h` : ""}`;
}

function readRunFiles() {
  let files = [];
  try {
    files = fs.readdirSync(runsDir()).filter((f) => f.endsWith(".json"));
  } catch { return []; }
  const out = [];
  for (const f of files) {
    try {
      out.push({ file: path.join(runsDir(), f), ...JSON.parse(fs.readFileSync(path.join(runsDir(), f), "utf8")) });
    } catch { /* corrupt entry: skip, never crash the list */ }
  }
  return out;
}

/** Newest mtime of the run's output files (events log first, then the report itself). */
function lastOutMs(run) {
  for (const p of [`${run.out}.events.jsonl`, run.out]) {
    if (typeof p !== "string") continue;
    try { return fs.statSync(p).mtimeMs; } catch { /* missing yet */ }
  }
  return null;
}

/**
 * One status row per registered run. States: RUNNING (producing), STARTING (no
 * output yet), QUIET (silent past its idle limit — the killer should fire on its
 * next poll), OVERDUE (alive past its current attempt's timeout budget — the
 * wrapper should have exited; a resumed run's clock restarts each attempt, so an
 * unlimited Nvidia recovery is only overdue when the attempt it is in overruns),
 * HEARTBEAT-STALE (wrapper alive but not ticking its 20s heartbeat),
 * STALE (wrapper pid gone — a crash that skipped end()), QUEUED (registered, waiting for a slot:
 * never OVERDUE/QUIET, since its clock has not started). Read-only.
 */
export function activeRuns(now = Date.now()) {
  return readRunFiles().map((r) => {
    const pidAlive = Number.isInteger(r.pid) ? alive(r.pid) : false;
    const hbAge = r.heartbeat ? now - Date.parse(r.heartbeat) : null;
    const outMs = lastOutMs(r);
    const outAge = outMs == null ? null : now - outMs;
    const idleMin = Number.isInteger(r.idleMin) ? r.idleMin : null;
    const timeoutMin = Number.isInteger(r.timeoutMin) ? r.timeoutMin : null;
    // OVERDUE measures the CURRENT attempt: a resumed run (unlimited Nvidia recovery by default) restarts its
    // timeout window and touches `attemptStarted` on every attempt, so total elapsed time never marks a healthy
    // long-lived recovery overdue. Older registry rows without `attemptStarted` keep the start-based check.
    const attemptStart = Number.isFinite(r.attemptStarted) ? r.attemptStarted : r.started;
    let state = "RUNNING";
    let detail = "";
    if (!pidAlive) {
      state = "STALE";
      detail = "wrapper pid gone (crashed without end())";
    } else if (r.state === "queued") {
      // Waiting for a slot (Nvidia and/or machine-wide): no output yet and not yet on the clock,
      // so it is never OVERDUE/QUIET — the wait itself is the expected state.
      state = "QUEUED";
      detail = `waiting for a slot since ${fmtDur(now - (r.queuedSince || r.started || now))}`;
    } else if (timeoutMin != null && timeoutMin > 0 && Number.isFinite(attemptStart) && now - attemptStart > timeoutMin * 60000) {
      state = "OVERDUE";
      detail = `over timeout-min ${timeoutMin}m budget${r.attemptStarted ? " (current attempt)" : ""}`;
    } else if (hbAge != null && hbAge > 120000) {
      state = "HEARTBEAT-STALE";
      detail = `no heartbeat for ${fmtDur(hbAge)} (ticks every 20s)`;
    } else if (outMs == null) {
      state = "STARTING";
    } else if (idleMin != null && idleMin > 0 && outAge != null && outAge > idleMin * 60000) {
      state = "QUIET";
      detail = `silent ${fmtDur(outAge)} past idle-min ${idleMin}m`;
    }
    return {
      ...r,
      pidAlive,
      elapsed: Number.isFinite(r.started) ? fmtDur(now - r.started) : "?",
      outAge: outAge == null ? null : fmtDur(outAge),
      out_age_ms: outAge,
      state,
      detail,
    };
  }).sort((a, b) => (a.started || 0) - (b.started || 0));
}

// ORCH_PACE_DECISION (set by detachRun for its child): { cc_pace, chain }. Unreadable → null (the child reads itself).
export function paceDecision(text) {
  if (!text) return null;
  try {
    const d = JSON.parse(text);
    if (!d || typeof d !== "object" || !d.cc_pace || typeof d.cc_pace !== "object") return null;
    const chain = Array.isArray(d.chain) && d.chain.every((x) => typeof x === "string") ? d.chain : null;
    const goPaceRec = d.go_pace && typeof d.go_pace === "object" ? goPaceRecord(d.go_pace) : goPaceRecord(null); // absent/junk => unknown record, still valid
    const kaggle = d.kaggle && typeof d.kaggle === "object" ? d.kaggle : null; // the launcher's Kaggle decision, if it made one
    return { cc_pace: ccPaceRecord(d.cc_pace, d.cc_pace.prepended === true, d.cc_pace.role), go_pace: goPaceRec, chain, kaggle };
  } catch {
    return null;
  }
}

// Kaggle routing decision for one launch (main block, before detach): `--kaggle` wakes a cold box first
// (bin/kaggle-wake.mjs), then a `--role worker|critic` launch probes the box and, when it answers, gets the
// Kaggle agent inserted (withKaggleAgent in chains.mjs). Never throws and never blocks a launch on a down
// box: a failed wake or a refused probe leaves today's chain untouched and is recorded on a.kaggle.
export async function prepareKaggleRouting(a) {
  const slot = a.kaggleSlot || process.env.KAGGLE_SLOT || "qwen";
  const eligible = Boolean(
    a.role && KAGGLE_AGENTS[a.role] && !a.session && a.poolProfile !== "claude" && a.poolProfile !== "codex" && !a.vision && !a.kaggleDisabled
    && [a.agent, ...(a.fallback || [])].filter(Boolean).length,
  );
  if (!a.kaggleWake && !eligible) return null;
  const record = { slot, routed: false };
  if (a.kaggleWake && !a.kaggleDisabled) {
    console.error(`oc-worker: --kaggle: waking kaggle box (slot ${slot}); waiting for it to answer…`);
    const wake = await ensureKaggleUp({ slot: a.kaggleSlot, model: a.model });
    record.wake = { up: wake.up, started: wake.started, waited_ms: wake.waitedMs, reason: wake.reason || null };
    record.up = wake.up; record.why = wake.why; record.base = wake.base;
    if (!wake.up) { a.kaggle = record; return record; }
  }
  if (!eligible) { a.kaggle = record; return record; }
  const k = await probeKaggle({ slot: a.kaggleSlot });
  record.up = k.up; record.why = k.why; record.base = k.base;
  if (!k.up) { a.kaggle = record; return record; }
  const chain = withKaggleAgent(a.role, [a.agent, ...(a.fallback || [])], true);
  record.routed = true; record.agent = KAGGLE_AGENTS[a.role]; record.chain = chain;
  a.agent = chain[0]; a.fallback = chain.slice(1);
  if (chain[0] === record.agent) {
    if (!a.idleMinSet) a.idleMin = 40; // the box swaps models in on the first request (minutes of silence)
    if (!a.resumeSet) a.resume = 1;
  }
  a.kaggle = record;
  return record;
}

// Survive the launcher: re-spawn this script in its own session (setsid) and wait for it, relaying its output and exit
// code; a signal to the launcher ends only the launcher. Returns false when this process should do the run itself:
// it is the detached child (marker set), detach is off (--no-detach, or a non-cc agent without --detach), or Windows.
export function detachRun(a, argv) {
  if (process.env.ORCH_DETACHED_CHILD === "1") {
    delete process.env.ORCH_DETACHED_CHILD; // the run's own children (claude, a nested oc-worker) must not inherit it
    return false;
  }
  if (process.platform === "win32" || !(a.detach ?? isCcAgent(a.agent))) return false;
  const out = path.resolve(a.out);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const log = out + ".detached.log"; // the child's stderr
  const stdoutFile = out + ".detached.out"; // the child's stdout (the receipt JSON line)
  const errFd = fs.openSync(log, "w");
  const outFd = fs.openSync(stdoutFile, "w");
  // The pace decision travels to the child (ORCH_PACE_DECISION): one read, one chain, one receipt value.
  const decision = a.ccPace ? { ORCH_PACE_DECISION: JSON.stringify({ cc_pace: a.ccPace, go_pace: a.goPace, kaggle: a.kaggle || null, chain: a.role ? [a.agent, ...(a.fallback || [])] : null }) } : {};
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...argv], { detached: true, stdio: ["ignore", outFd, errFd], env: { ...process.env, ORCH_DETACHED_CHILD: "1", ...decision }, windowsHide: true });
  fs.closeSync(errFd);
  fs.closeSync(outFd);
  const SIGNALS = { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 };
  for (const [name, code] of Object.entries(SIGNALS)) process.on(name, () => process.exit(code)); // never signal the child
  child.on("error", (e) => {
    console.error(`oc-worker: detached run failed to start: ${e.message}`);
    process.exit(5);
  });
  if (!child.pid) return true; // the error handler exits
  console.error(`oc-worker: detached run pid ${child.pid}, log ${log}`);
  // Live relay: follow <out>.detached.log while the child runs (poll ~1 s with an fd + offset)
  // and write new bytes to our stderr, so a background panel shows progress live. On child exit
  // only the unseen remainder is written, then .detached.out to stdout — exit code and signal
  // behaviour (a launcher signal never touches the child) are unchanged.
  const relayMs = (() => {
    const n = Number(process.env.ORCH_DETACHED_POLL_MS ?? 1000);
    return Number.isFinite(n) && n > 0 ? n : 1000;
  })();
  let relayFd = null;
  let relayOff = 0;
  try { relayFd = fs.openSync(log, "r"); } catch {}
  const relayRead = () => {
    if (relayFd == null) return null;
    try {
      const size = fs.fstatSync(relayFd).size;
      if (size <= relayOff) return null;
      const buf = Buffer.alloc(size - relayOff);
      fs.readSync(relayFd, buf, 0, buf.length, relayOff);
      relayOff = size;
      return buf;
    } catch {
      return null;
    }
  };
  const relayClose = () => {
    if (relayFd != null) { try { fs.closeSync(relayFd); } catch {} relayFd = null; }
  };
  const relay = setInterval(() => {
    const buf = relayRead();
    if (buf && buf.length) process.stderr.write(buf);
  }, relayMs);
  if (typeof relay.unref === "function") relay.unref(); // the child handle keeps the launcher alive, not the poll
  child.on("error", () => {
    clearInterval(relay);
    relayClose();
  });
  child.on("exit", (code, signal) => {
    clearInterval(relay);
    const tail = relayRead(); // only the unseen remainder — already-relayed bytes are never repeated
    const followed = relayFd != null; // false only when the log open failed and nothing was relayed
    relayClose();
    const status = code ?? (signal ? 128 + (os.constants.signals[signal] || 0) : 5);
    const done = () => process.exit(status);
    process.stdout.on("error", done); // a closed caller pipe must not change the exit code
    process.stderr.on("error", done);
    const flushTail = tail && tail.length ? (next) => process.stderr.write(tail, next) : (next) => next();
    if (!followed) {
      // The log could not be followed (open failed): fall back to the whole file once.
      process.stderr.write(readText(log), () => process.stdout.write(readText(stdoutFile), done));
    } else {
      flushTail(() => process.stdout.write(readText(stdoutFile), done));
    }
  });
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  // Help wins over everything: no validation, no slot, no launch.
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    process.exit(0);
  }
  // Live status, no launch: which headless runs exist, how long each has run,
  // when each last produced output, and the watchdog limits watching it.
  if (argv[0] === "active") {
    const rows = activeRuns();
    if (argv.includes("--json")) {
      console.log(JSON.stringify(rows, null, 2));
      process.exit(0);
    }
    if (!rows.length) console.log("oc-worker: no registered runs");
    for (const r of rows) {
      const what = r.title || (r.out ? path.basename(r.out) : path.basename(r.file));
      const limits = `idle-min ${r.idleMin == null ? "?" : r.idleMin === 0 ? "off" : r.idleMin + "m"} timeout-min ${r.timeoutMin == null ? "?" : r.timeoutMin + "m"}`;
      console.log(`${r.state} ${r.agent} ${what} | elapsed ${r.elapsed} | out ${r.outAge ?? "none yet"} | ${limits} | pid ${r.pid ?? "?"}${r.stream ? ` | stream ${r.stream}` : ""}`);
    }
    process.exit(0);
  }
  // Pace (M4 + go-pacing G4b shadow): read at most once per launch. A detached child takes the launcher's decision instead.
  const inherited = process.env.ORCH_DETACHED_CHILD === "1" ? paceDecision(process.env.ORCH_PACE_DECISION) : null;
  delete process.env.ORCH_PACE_DECISION; // the run's own children (a nested oc-worker) decide for themselves
  let paceRead;
  let goPaceRead;
  const pace = () => (paceRead ??= readPace());
  const goPace = () => (goPaceRead ??= readGoPace());
  let a;
  try {
    a = inherited ? args(argv, { chain: inherited.chain }) : args(argv, { pace, goPace });
  } catch (e) {
    console.error(`oc-worker: ${e.message}`);
    process.exit(2);
  }
  a.ccPace = inherited ? inherited.cc_pace : ccPaceRecord(pace(), a.pacePrepended === true, a.role ?? null);
  a.goPace = inherited ? inherited.go_pace : goPaceRecord(goPace(), a.goRoute); // the launch's one Go pace read, on every receipt
  // Resolve the fixed/dynamic slot decision once at startup; a usage error exits 2.
  let slotCfg;
  try {
    slotCfg = slotConfig(process.env, a.slots);
  } catch (e) {
    console.error(`oc-worker: ${e.message}`);
    process.exit(2);
  }
  a.slotCfg = slotCfg;
  // Persistent mode: drain a Kaggle queue via kq-serve.mjs instead of running a single worker.
  // kq-serve handles wake + per-item routing itself; this just forwards the queue/slot/model.
  if (a.persistent) {
    const serveArgs = [];
    if (a.queue) serveArgs.push("--queue", a.queue);
    if (a.stream) serveArgs.push("--stream", a.stream);
    serveArgs.push("--slot", a.kaggleSlot || "qwen");
    if (a.model) serveArgs.push("--model", a.model);
    if (Number.isFinite(a.maxIdleMin) && a.maxIdleMin > 0) serveArgs.push("--max-idle-min", String(a.maxIdleMin));
    const serve = path.join(path.dirname(fileURLToPath(import.meta.url)), "kq-serve.mjs");
    const r = spawnSync(process.execPath, [serve, ...serveArgs], { encoding: "utf8", stdio: "inherit" });
    process.exit(r.status);
  }
  // Kaggle (wake + dynamic routing): decided once here, before detach, and carried to a detached child
  // in ORCH_PACE_DECISION with the chain. A failure here never blocks the launch on another pool.
  if (inherited?.kaggle) a.kaggle = inherited.kaggle;
  else if (!inherited) {
    try { await prepareKaggleRouting(a); } catch (e) {
      a.kaggle = { slot: a.kaggleSlot || "qwen", up: false, routed: false, reason: `kaggle routing failed: ${String(e?.message || e).slice(0, 200)}` };
      console.error(`oc-worker: kaggle routing skipped (${e.message})`);
    }
  }
  if (!detachRun(a, argv)) runWithFallback(a)
    .then((r) => {
      const { status, ...rest } = r;
      console.log(JSON.stringify(rest));
      process.exit(status);
    })
    .catch((e) => {
      console.error(`oc-worker: ${e.message}`);
      process.exit(e instanceof StreamRefused ? e.code : e instanceof AttachRefused ? 7 : 5);
    });
}
