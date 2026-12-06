// Fake ticket-start for desk-start-queue tests. Reads a control JSON file (FAKE_START_CTRL) to
// decide exit code / stdout / stderr / sleep, and logs argv to FAKE_START_ARGV_LOG. Never spawns
// a real worker or touches the board.
import fs from "node:fs";

const ctrl = process.env.FAKE_START_CTRL;
let exit = 0;
let stderr = "";
let stdout = "";
let sleepMs = 0;
try {
  const c = JSON.parse(fs.readFileSync(ctrl, "utf8"));
  exit = c.exit ?? 0;
  stderr = c.stderr ?? "";
  stdout = c.stdout ?? "";
  sleepMs = Number(c.sleep ?? 0);
} catch {}

const log = process.env.FAKE_START_ARGV_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\n");

if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));

process.stdout.write(stdout);
process.stderr.write(stderr);
process.exit(exit);
