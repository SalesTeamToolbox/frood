#!/usr/bin/env node
// kq-serve — persistent Kaggle supervisor.
//
// Drains a queue of Mandates on a Kaggle box, waking it as needed and shutting
// it down on idle. Designed so a batch of Frood tickets can run with no user
// input once the box lands.
//
//   node kq-serve.mjs --queue <queue.jsonl> --slot <slot>
//                     [--max-idle-min <n>] [--model <model>]
//
// Queue file (JSONL), one Mandate run per line:
//   {"ticket":"m6a","owner":"ses_...","stream":"solar-designs",
//    "role":"worker","mandate_path":"/abs/.../mandate.md",
//    "worktree":"/abs/...","model":"qwen4-35b-a3b","slot":"qwen","critic":true}
//
//   ticket, owner, mandate_path are required. role defaults to worker.
//   critic:true runs a critic round after the worker on the same item.
//   slot/model override the global --slot/--model for that item.
//
// The supervisor:
//   1. Wakes the box (kq start + health poll) before each item, unless it's
//      already answering.
//   2. Runs oc-worker --role worker|critic --kaggle ... for every queue item
//      (worker → critic pairs when critic: true).
//   3. Marks each item done/failed in the queue file (crash-safe: rewritten
//      after every item).
//   4. When the queue empties, starts an idle timer (--max-idle-min,
//      default 20). When it fires, runs `kq stop` and exits.
//   5. If the box goes down mid-queue, re-wakes before the next item.
//
// Never blocks another pool: a failed wake or a refused probe marks the item
// failed and moves on. Receipt `kaggle` field records wake/route per item.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { probeKaggle } from "./kaggle-probe.mjs";

const ORCH_ROOT = process.env.ORCH_HOME || os.homedir();
const KQ = process.env.ORCH_KQ_PATH || path.join(ORCH_ROOT, "projects", "kaggle", "bin", "kq");
const FROOD_DIR = process.env.ORCH_FROOD_DIR || path.join(ORCH_ROOT, "projects", "frood");
const OC_WORKER = path.join(FROOD_DIR, "orchestrator", "bin", "oc-worker.mjs");

const DEFAULT_IDLE_MIN = 20;
const DEFAULT_MODEL = "qwen4-35b-a3b";
const POLL_MS = 20_000;

function log(msg) {
  console.error(`[kq-serve ${new Date().toISOString()}] ${msg}`);
}

function parseArgs(argv) {
  const a = { queue: null, stream: null, slot: "qwen", model: DEFAULT_MODEL, maxIdleMin: DEFAULT_IDLE_MIN };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === "--queue") a.queue = v();
    else if (k === "--stream") a.stream = v();
    else if (k === "--slot") a.slot = v();
    else if (k === "--model") a.model = v();
    else if (k === "--max-idle-min") a.maxIdleMin = Number(v());
    else if (k === "--help" || k === "-h") {
      console.log(usage());
      process.exit(0);
    } else throw new Error(`unknown flag ${k}`);
  }
  if (!a.queue && !a.stream) throw new Error("--queue or --stream is required");
  if (a.queue && a.stream) throw new Error("--queue and --stream are mutually exclusive");
  if (!Number.isFinite(a.maxIdleMin) || a.maxIdleMin < 0) throw new Error("--max-idle-min must be >= 0");
  return a;
}

function usage() {
  return [
    "kq-serve — persistent Kaggle supervisor",
    "",
    "  node kq-serve.mjs --queue <queue.jsonl> --slot <slot>",
    "      [--max-idle-min <n>] [--model <model>]",
    "  node kq-serve.mjs --stream <stream> --slot <slot>",
    "",
    "Drains a queue of Mandates on a Kaggle box, waking it as needed.",
    "Queue items are JSONL: {ticket, owner, mandate_path, worktree, role,",
    "model, slot, critic}. ticket/owner/mandate_path required.",
  ].join("\n");
}

function readQueue(queuePath) {
  const text = fs.readFileSync(queuePath, "utf8");
  return text.split(/\r?\n/).filter(Boolean).map((line, idx) => {
    try { return JSON.parse(line); } catch { return { __line: idx + 1, status: "failed", error: "unparseable JSON" }; }
  });
}

function writeQueue(queuePath, items) {
  const tmp = queuePath + ".tmp";
  fs.writeFileSync(tmp, items.map(i => JSON.stringify(i)).join("\n") + "\n");
  fs.renameSync(tmp, queuePath);
}

function pendingItems(items) {
  return items.filter(i => i.status !== "done" && i.status !== "failed");
}

function stopBox(slot) {
  const r = spawnSync(KQ, [slot, "stop"], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) log(`kq stop ${slot}: exit ${r.status} ${(r.stderr || "").trim().slice(0, 200)}`);
}

// Wake the box: probe health; if down, run `kq start` (supersedes any stale
// QUEUED version) and poll health up to the wake budget. Returns { up, reason }.
async function wakeBox({ slot, model, budgetMs }) {
  // Already answering?
  try {
    const probe = await probeKaggle({ slot });
    if (probe.up) return { up: true, reason: null };
  } catch {}

  // Wake it
  const r = spawnSync(KQ, ["start", slot, model], { encoding: "utf8", timeout: 180_000 });
  if (r.status !== 0) {
    return { up: false, reason: `kq start failed (exit ${r.status}): ${(r.stdout || "").trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300)}` };
  }

  // Poll health until up or budget exhausted
  const t0 = Date.now();
  while (Date.now() - t0 < budgetMs) {
    await new Promise((res) => setTimeout(res, POLL_MS));
    try {
      const probe = await probeKaggle({ slot });
      if (probe.up) return { up: true, reason: null };
    } catch {}
  }
  return { up: false, reason: `kaggle box did not answer within ${Math.round(budgetMs / 60000)} min` };
}

function runItem(item, slot, model, runRoot) {
  const role = item.role || "worker";
  const ticket = item.ticket || path.basename(path.dirname(item.mandate_path));
  const runDir = path.join(runRoot, ticket);
  fs.mkdirSync(runDir, { recursive: true });
  const round = item.round || 1;
  const out = path.join(runDir, `${role}-r${round}.md`);

  const args = [
    OC_WORKER,
    "--role", role,
    "--kaggle",
    "--kaggle-slot", slot,
    "--kaggle-model", model,
    "--dir", item.worktree,
    "--prompt", item.mandate_path,
    "--out", out,
  ];
  if (item.ticket) args.push("--ticket", item.ticket, "--owner", item.owner || "kq-serve");
  if (item.stream) args.push("--stream", item.stream);
  if (item.timeout_min) args.push("--timeout-min", String(item.timeout_min));
  if (item.session) args.push("--session", item.session);

  log(`dispatch ${ticket}/${role}-r${round} on ${slot}/${model}`);
  const r = spawnSync(process.execPath, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 0 });
  return { ...r, out, ticket, role, round };
}

export async function main(argv) {
  const a = parseArgs(argv);
  const runRoot = path.join(ORCH_ROOT, ".opencode", "reports", "kq-serve", `${a.stream || "queue"}-${Date.now()}`);
  fs.mkdirSync(runRoot, { recursive: true });

  let items = a.queue ? readQueue(a.queue) : [];
  if (items.length === 0) {
    log("queue empty — nothing to do");
    return { status: "empty", items: 0 };
  }
  log(`queue has ${items.length} item(s), pending: ${pendingItems(items).length}`);

  let lastSlot = a.slot;

  for (let guard = 0; guard < 1000; guard++) {
    const pending = pendingItems(items);
    if (pending.length === 0) break;

    const item = pending[0];
    const slot = item.slot || a.slot;
    const model = item.model || a.model;
    lastSlot = slot;

    // Ensure box is up before this item. Wake budget: ORCH_KAGGLE_WAKE_TIMEOUT_MIN env
    // (default 240 min), overridden by --max-idle-min when set.
    let budgetMs = Math.max(0, Number(process.env.ORCH_KAGGLE_WAKE_TIMEOUT_MIN ?? 240)) * 60_000;
    if (a.maxIdleMin > 0) budgetMs = a.maxIdleMin * 60_000;
    const wake = await wakeBox({ slot, model, budgetMs });
    if (!wake.up) {
      log(`wake failed for ${slot}: ${wake.reason}; marking item ${item.ticket} failed`);
      item.status = "failed";
      item.error = `wake failed: ${wake.reason}`;
      if (a.queue) writeQueue(a.queue, items);
      continue;
    }

    // Run the worker
    const r = runItem(item, slot, model, runRoot);
    const receiptPath = r.out + ".receipt.json";
    let receipt = null;
    try { receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")); } catch {}

    const clean = r.status === 0 && (!receipt || receipt.exit !== "no-healthy-pool" && receipt.exit !== "model-not-allowed");

    if (!item.critic || item.critic_round_done) {
      // Worker round (or critic-only item, no critic requested)
      if (clean) {
        item.status = "done";
        item.worker_out = r.out;
        item.worker_receipt = receipt;
        log(`${item.ticket} ${item.role || "worker"} done (exit ${r.status})`);
        if (item.critic && !item.critic_round_done) {
          item.role = "critic";
          item.critic_round_done = true;
          if (a.queue) writeQueue(a.queue, items);
          continue;
        }
      } else {
        item.status = "failed";
        item.error = r.stderr || r.stdout || `exit ${r.status}`;
        item.worker_out = r.out;
        log(`${item.ticket} ${item.role || "worker"} failed (exit ${r.status}): ${String(r.stderr || r.stdout).slice(0, 200)}`);
      }
      item.role = "worker";
      item.critic_round_done = false;
    } else {
      // Critic round just finished
      item.critic_round_done = false;
      item.role = "worker";
      if (clean) {
        item.status = "done";
        item.critic_out = r.out;
        item.critic_receipt = receipt;
        log(`${item.ticket} critic done (exit ${r.status})`);
      } else {
        item.status = "failed";
        item.error = r.stderr || r.stdout || `exit ${r.status}`;
        item.critic_out = r.out;
        log(`${item.ticket} critic failed (exit ${r.status}): ${String(r.stderr || r.stdout).slice(0, 200)}`);
      }
    }

    if (a.queue) writeQueue(a.queue, items);

    // Check box health before next item
    try {
      const probe = await probeKaggle({ slot });
      if (!probe.up) log(`box ${slot} went down after ${item.ticket}; will re-wake before next item`);
    } catch {}
  }

  // Queue drained — idle shutdown
  log("queue drained");
  if (lastSlot && a.maxIdleMin > 0) {
    log(`waiting ${a.maxIdleMin} min before idle shutdown`);
    const idleStart = Date.now();
    while (Date.now() - idleStart < a.maxIdleMin * 60_000) {
      await new Promise((res) => setTimeout(res, POLL_MS));
      if (a.queue) {
        try {
          const updated = readQueue(a.queue);
          const newPending = updated.filter(i => i.status !== "done" && i.status !== "failed" && !items.some(j => j.ticket === i.ticket));
          if (newPending.length > 0) {
            items.push(...newPending);
            log(`${newPending.length} new item(s) appended to queue; continuing`);
            break; // restart outer loop to process new items
          }
        } catch {}
      }
    }
  }
  stopBox(lastSlot);
  log("idle shutdown complete");

  return { status: items.some(i => i.status === "failed") ? "done-with-failures" : "done", items: items.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((r) => {
    console.log(JSON.stringify(r));
    process.exit(r.status === "empty" || r.status === "done" || r.status === "done-with-failures" ? 0 : 1);
  }).catch((e) => {
    console.error(`kq-serve: ${e.message}`);
    process.exit(2);
  });
}
