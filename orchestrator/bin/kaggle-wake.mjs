// Cold-start wake for the Kaggle Qwen box: `kq start` pushes a new notebook version (Kaggle then
// queues a GPU, builds llama.cpp on first boot and downloads the model), and this module polls the
// tailnet health probe until the router answers or the wake budget runs out. oc-worker calls it only
// for a launch that asked for Kaggle (`--kaggle`); router-health never wakes the box.
// Never throws: every failure comes back as { up: false, reason } so a launch can fall back to its
// normal chain instead of dying on a box that would not wake.
//
//   kq path : ORCH_KAGGLE_KQ, else <home>/projects/kaggle/bin/kq
//   budget  : ORCH_KAGGLE_WAKE_TIMEOUT_MIN (default 240 — the queue alone has waited ~90 min),
//             poll ORCH_KAGGLE_WAKE_POLL_MS (default 20000)
//   no re-push while a version is already QUEUED/RUNNING (kq status says so): just wait for it.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeKaggle, clearKaggleCache } from "./kaggle-probe.mjs";

export function kaggleKqPath(env = process.env) {
  if (env.ORCH_KAGGLE_KQ) return env.ORCH_KAGGLE_KQ;
  const home = env.ORCH_HOME || os.homedir();
  return path.join(home, "projects", "kaggle", "bin", "kq");
}

const defaultExec = (cmd, argsList, opts) => new Promise((resolve) => {
  execFile(cmd, argsList, { timeout: opts.timeoutMs, env: opts.env, windowsHide: true }, (err, stdout, stderr) => {
    resolve({ code: err ? (err.code ?? 1) : 0, out: `${stdout || ""}${stderr || ""}` });
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** -> { up, started, waitedMs, why, base, reason?, kqPath }. Never throws. */
export async function ensureKaggleUp({
  slot,
  model,
  kqPath = kaggleKqPath(),
  timeoutMs,
  pollMs,
  probeTimeoutMs,
  env = process.env,
  probeImpl = probeKaggle,
  execImpl = defaultExec,
  now = Date.now,
} = {}) {
  const t0 = now();
  const budgetMs = timeoutMs ?? Math.max(0, Number(env.ORCH_KAGGLE_WAKE_TIMEOUT_MIN ?? 240) || 240) * 60_000;
  const pollEveryMs = pollMs ?? (Number(env.ORCH_KAGGLE_WAKE_POLL_MS) || 20_000);
  const slotName = slot || env.KAGGLE_SLOT || "qwen"; // kq start takes <slot> <model>: never let the model land in the slot place
  const first = await probeImpl({ slot: slotName, timeoutMs: probeTimeoutMs, now });
  if (first.up) return { up: true, started: false, waitedMs: now() - t0, why: first.why, base: first.base, kqPath };
  if (!fs.existsSync(kqPath)) {
    return { up: false, started: false, waitedMs: now() - t0, why: first.why, base: first.base, kqPath, reason: `kq not found at ${kqPath} (set ORCH_KAGGLE_KQ)` };
  }
  let started = false;
  try {
    const st = await execImpl(kqPath, ["status", slotName], { timeoutMs: 30_000, env });
    const inFlight = /QUEUED|RUNNING/.test(st.out) && !/KernelWorkerStatus\.(COMPLETE|ERROR|CANCEL)/.test(st.out);
    if (!inFlight) {
      const modelId = String(model || "qwen4-35b-a3b").replace(/^kaggle\//, "");
      const startArgs = ["start", slotName, modelId];
      const r = await execImpl(kqPath, startArgs, { timeoutMs: 180_000, env });
      if (r.code) {
        return { up: false, started: false, waitedMs: now() - t0, why: first.why, base: first.base, kqPath, reason: `kq start failed (exit ${r.code}): ${String(r.out).trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300)}` };
      }
      started = true;
    }
  } catch (e) {
    return { up: false, started: false, waitedMs: now() - t0, why: first.why, base: first.base, kqPath, reason: `kq wake failed: ${String(e?.message || e).slice(0, 300)}` };
  }
  let last = first;
  while (now() - t0 < budgetMs) {
    await sleep(Math.min(pollEveryMs, Math.max(0, budgetMs - (now() - t0))));
    clearKaggleCache(); // the 20 s probe cache would otherwise serve the stale "down"
    last = await probeImpl({ slot: slotName, timeoutMs: probeTimeoutMs, now });
    if (last.up) return { up: true, started, waitedMs: now() - t0, why: last.why, base: last.base, kqPath };
    if (now() - t0 >= budgetMs) break;
  }
  return {
    up: false, started, waitedMs: now() - t0, why: last.why, base: last.base, kqPath,
    reason: `kaggle box did not answer within ${Math.round(budgetMs / 60000)} min (${last.why}, ${last.base})`,
  };
}
