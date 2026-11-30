// The box-wide suite lock, read-only: where it lives and who is on it.
//
// Resolution mirrors orchestrator/ops/workstation/suite-lock.sh (read, never changed):
// SUITE_LOCK_ROOT (non-empty) is used as the lock directory as-is, otherwise
// $HOME/.local/state/frood-workstation/suite-lock. `suiteLockState` reports whether
// any pid in `pids` (a Set/array of live pids of one run's tree) holds or queues for
// the lock: null or { state: "held" | "waiting", pid, holder }. `held` wins over
// `waiting`. For `waiting`, `holder` is the owner label of whoever holds the lock, or
// "nothing (about to start)". Every fs error is treated as absent (never throws).
//
// Moved here from oc-worker.mjs so board.mjs gates can share the one copy without
// importing oc-worker.mjs; oc-worker.mjs imports and re-exports suiteLockState under
// the same name.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function suiteLockRoot() {
  try {
    const env = process.env.SUITE_LOCK_ROOT;
    if (typeof env === "string" && env !== "") return env;
    const home = (typeof os.homedir === "function" && os.homedir()) || process.env.HOME;
    if (typeof home === "string" && home !== "") return path.join(home, ".local", "state", "frood-workstation", "suite-lock");
  } catch {}
  return null;
}

export function suiteLockState(pids, { root } = {}) {
  try {
    const dir = root || suiteLockRoot();
    if (!dir) return null;
    let set;
    try {
      set = new Set([...pids].map(Number).filter(Number.isFinite));
    } catch {
      return null;
    }
    if (!set.size) return null;
    // The holder: held/owner line 1 is the label, line 2 carries `pid <N>`.
    let holder = "";
    let heldPid = null;
    try {
      const owner = fs.readFileSync(path.join(dir, "held", "owner"), "utf8");
      const lines = String(owner).split("\n");
      holder = (lines[0] || "").trim().slice(0, 80);
      const m = (lines[1] || "").match(/pid\s+(\d+)/);
      heldPid = m ? Number(m[1]) : null;
    } catch {}
    if (heldPid !== null && set.has(heldPid)) return { state: "held", pid: heldPid, holder };
    // Waiters: queue/<epoch-ns>-<pid> (the pid is the text after the last `-`).
    try {
      for (const name of fs.readdirSync(path.join(dir, "queue"))) {
        const m = String(name).match(/-(\d+)$/);
        if (m && set.has(Number(m[1]))) {
          return { state: "waiting", pid: Number(m[1]), holder: holder || "nothing (about to start)" };
        }
      }
    } catch {}
    return null;
  } catch {
    return null;
  }
}
