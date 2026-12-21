// Fake ticket-start for desk-start-queue tests. Reads a control JSON file (FAKE_START_CTRL) to
// decide exit code / stdout / stderr / sleep, and logs argv to FAKE_START_ARGV_LOG. Never spawns
// a real worker or touches the board.
import fs from "node:fs";

const ctrl = process.env.FAKE_START_CTRL;
let exit = 0;
let stderr = "";
let stdout = "";
let sleepMs = 0;
let byTicket = null;
try {
  const c = JSON.parse(fs.readFileSync(ctrl, "utf8"));
  exit = c.exit ?? 0;
  stderr = c.stderr ?? "";
  stdout = c.stdout ?? "";
  sleepMs = Number(c.sleep ?? 0);
  byTicket = c.byTicket || null;
} catch {}

const log = process.env.FAKE_START_ARGV_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\n");

// Per-ticket override: `byTicket[ticket]` ({exit, stderr, stdout, sleep}) lets one sweep hold
// some rows while freeing others, so a never-tried row can race held older rows on the same tick.
// Anything not overridden falls back to the top-level exit/stdout/stderr/sleep.
if (byTicket && typeof byTicket === "object") {
  const ticket = process.argv.slice(2)[0];
  const ov = byTicket[ticket];
  if (ov && typeof ov === "object") {
    if (Number.isInteger(ov.exit)) exit = ov.exit;
    if (ov.stderr !== undefined) stderr = ov.stderr;
    if (ov.stdout !== undefined) stdout = ov.stdout;
    if (Number.isInteger(ov.sleep)) sleepMs = ov.sleep;
  }
}

if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));

process.stdout.write(stdout);
process.stderr.write(stderr);
process.exit(exit);
