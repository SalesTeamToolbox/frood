// Stub board.mjs for the desk zombie-sweep tests. Logs argv to STUB_BOARD_LOG; on `watch` it blocks the
// ticket file named by STUB_BOARD_BLOCK (as two missed sweeps would). Never touches a real board.
import fs from "node:fs";

if (process.env.STUB_BOARD_LOG) fs.appendFileSync(process.env.STUB_BOARD_LOG, JSON.stringify(process.argv.slice(2)) + "\n");
const f = process.env.STUB_BOARD_BLOCK;
if (process.argv[2] === "watch" && f) {
  const t = JSON.parse(fs.readFileSync(f, "utf8"));
  t.stage = "blocked";
  t.blocked = { reason: "stale", note: "no live worker pid, output or heartbeat on 2 sweeps", at: "2026-12-16T00:00:00.000Z" };
  t.assignment = null;
  fs.writeFileSync(f, JSON.stringify(t));
}
process.exit(0);
