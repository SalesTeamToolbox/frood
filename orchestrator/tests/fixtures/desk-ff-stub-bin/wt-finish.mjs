// Stub for the desk ff-merge chain's wt-finish step (see desk.mjs doMerge: ORCH_DESK_BIN_DIR).
// Logs its argv to ORCH_STUB_BIN_LOG and exits 0, unless a failure mode is armed:
//   ORCH_WT_FINISH_FAIL=1    -> print ORCH_WT_FINISH_FAIL_LINE (default below) on STDOUT, exit 1.
//                              wt-finish reports its FAIL line on stdout, never stderr.
//   ORCH_WT_FINISH_STDERR=1  -> print one FAIL line on stderr AND one on stdout, exit 1
//                              (pins step2's first-non-empty-of-stderr/stdout order).
import fs from "node:fs";

const log = process.env.ORCH_STUB_BIN_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(["wt-finish", ...process.argv.slice(2)]) + "\n");
if (process.env.ORCH_WT_FINISH_FAIL === "1") {
  console.log(process.env.ORCH_WT_FINISH_FAIL_LINE ?? "FAIL worktree-busy stub marker");
  process.exit(1);
}
if (process.env.ORCH_WT_FINISH_STDERR === "1") {
  console.error("FAIL wt-stderr-marker held by pid 4242");
  console.log("FAIL wt-stdout-marker");
  process.exit(1);
}
process.exit(0);
