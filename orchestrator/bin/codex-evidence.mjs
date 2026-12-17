// Read local Codex history without starting a turn. Thread defaults are observed
// metadata only. They do not qualify a reviewer for model-based signoff.
import "./no-window.mjs";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gate } from "./verdict-gate.mjs";

const SELF = fileURLToPath(import.meta.url);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_HISTORY = 16 * 1024 * 1024;
const MAX_REPLY = 1024 * 1024;

function requireField(ok, reason) {
  if (!ok) throw new Error(`Codex evidence refused: ${reason}`);
}

function present(value) {
  return typeof value === "string" && value.trim() !== "";
}

function gitDir(cwd, option) {
  // Git hooks may inherit a repository unrelated to the directory being checked.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const out = execFileSync("git", ["rev-parse", "--path-format=absolute", option], {
    cwd, env, timeout: 2000, maxBuffer: 16384, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  return realpathSync(out.replace(/\r?\n$/, ""));
}

function verifyRepo(repo, cwd, worktree) {
  try {
    if (!path.isAbsolute(cwd) || gitDir(repo, "--show-toplevel") !== repo) return false;
    const common = gitDir(repo, "--git-common-dir");
    if (gitDir(cwd, "--git-common-dir") !== common) return false;
    return worktree === undefined || (gitDir(worktree, "--show-toplevel") === worktree &&
      gitDir(worktree, "--git-common-dir") === common);
  } catch {
    return false;
  }
}

// Keep stdio open through initialize and thread/read. Bound raw bytes before
// decoding (even an unterminated line), and discard diagnostics and notifications.
async function readThread(session, includeTurns) {
  const server = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
  const stop = () => server.kill("SIGKILL");
  const timer = setTimeout(stop, 10000);
  server.on("error", stop);
  server.stdin.on("error", stop);
  const send = (message) => server.stdin.write(JSON.stringify(message) + "\n");
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "frood", version: "1" } } });
    let expected = 1;
    let bytes = 0;
    let pending = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const chunk of server.stdout) {
      bytes += chunk.length;
      requireField(bytes <= MAX_HISTORY, "history too large");
      const lines = decoder.decode(chunk, { stream: true }).split("\n");
      lines[0] = pending + lines[0];
      pending = lines.pop();
      for (const line of lines) {
        const reply = JSON.parse(line);
        if (reply.id === undefined && present(reply.method)) continue;
        requireField(reply.id === expected && !reply.error && reply.result, "invalid RPC response");
        if (expected === 2) return reply.result.thread;
        send({ method: "initialized" });
        send({ id: ++expected, method: "thread/read", params: { threadId: session, includeTurns } });
      }
    }
    throw new Error("No thread response");
  } finally {
    clearTimeout(timer);
    stop();
  }
}

function extract(thread, { session, owner, ticket, role, repo, worktree, sha, since }) {
  const { modelProvider: provider, model, turns } = thread;
  requireField(present(provider) && present(model), "missing model metadata");
  requireField(Array.isArray(turns) && turns.length === 1, "expected one dedicated turn");
  const [turn] = turns;
  requireField(present(turn?.id) && turn.status === "completed" && turn.error === null &&
    turn.itemsView === "full" && Array.isArray(turn.items), "incomplete turn");
  const { startedAt, completedAt } = turn;
  const claimed = Date.parse(since);
  requireField(Number.isFinite(claimed) && new Date(claimed).toISOString() === since &&
    Number.isSafeInteger(startedAt) && Number.isSafeInteger(completedAt) &&
    startedAt >= Math.ceil(claimed / 1000) && completedAt >= startedAt &&
    completedAt <= Date.now() / 1000, "invalid or stale turn timestamps");

  const finals = turn.items.filter(item => item.type === "agentMessage" && item.phase === "final_answer");
  requireField(finals.length === 1 && present(finals[0].text), "expected one final answer");
  const footer = "FROOD-CODEX " + JSON.stringify({ ticket, role, repo, worktree, sha });
  const text = finals[0].text.replace(/\n$/, "");
  requireField(text.endsWith("\n" + footer) && !text.includes("\r") && text.isWellFormed(), "job binding mismatch");
  const body = text.slice(0, -footer.length);
  requireField(!body.includes("\nFROOD-CODEX "), "ambiguous job binding");
  if (role === "worker") {
    requireField(/^RESULT: DONE\n\s*\S/.test(body), "invalid report");
  } else {
    requireField(/^VERDICT: *(APPROVED|CHANGES_REQUESTED)\b/.test(body) &&
      gate(body).effective !== "INVALID", "invalid findings");
  }
  const sha256 = createHash("sha256").update(body).digest("hex");
  return { receipt: {
    source: "codex", session, owner, turn: turn.id, provider, model, ticket, role, repo, worktree, sha, sha256,
  }, body };
}

// Board and handoff are synchronous CLIs. Only the selected evidence leaves
// this helper process. Never propagate raw JSON parser or subprocess errors.
async function main() {
  try {
    const job = JSON.parse(readFileSync(0, "utf8"));
    const thread = await readThread(job.session, job.includeTurns);
    requireField(thread?.id === job.session && present(thread.cwd), "thread identity mismatch");
    if (job.includeTurns || job.owner !== undefined) {
      requireField(present(job.owner) && present(job.role) && thread.agentRole === job.role &&
        thread.parentThreadId === job.owner, "agent assignment mismatch");
    }
    const evidence = job.includeTurns ? extract(thread, job) : null;
    process.stdout.write(JSON.stringify({ cwd: thread.cwd, evidence }));
  } catch (error) {
    const reason = error.message?.startsWith("Codex evidence refused: ") ? error.message : "Codex app-server unavailable or invalid response";
    process.stdout.write(JSON.stringify({ reason }));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) void main();

function verify(job) {
  requireField(typeof job.session === "string" && UUID.test(job.session), "invalid session");
  let result;
  try {
    result = JSON.parse(execFileSync(process.execPath, [SELF], {
      input: JSON.stringify(job), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
      timeout: 12000, killSignal: "SIGKILL", maxBuffer: MAX_REPLY,
    }));
  } catch {
    throw new Error("Codex evidence unavailable or over limit");
  }
  if (result.reason) throw new Error(result.reason);
  requireField(verifyRepo(job.repo, result.cwd, job.worktree), "repository mismatch");
  return result.evidence;
}

export function assertCodexOwner(session, repo) {
  requireField(session === process.env.CODEX_THREAD_ID, "CODEX_THREAD_ID does not match owner");
  verify({ session, repo, includeTurns: false });
}

// Child bookkeeping needs assignment metadata only, including for a running turn.
export function assertCodexChild({ session, owner, repo, role }) {
  requireField(session !== owner && present(role), "invalid child");
  assertCodexOwner(owner, repo);
  verify({ session, owner, repo, role, includeTurns: false });
}

export function codexEvidence({ session, owner, repo, worktree, ticket, role, sha, since }) {
  requireField(typeof owner === "string" && UUID.test(owner) && owner !== session, "invalid owner");
  requireField(present(ticket) && present(worktree) && ["worker", "critic"].includes(role) &&
    typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha), "invalid job");
  return verify({ session, owner, repo, worktree, ticket, role, sha, since, includeTurns: true });
}
