// Stub for the desk ff-merge chain's install step (see desk.mjs doMerge: ORCH_DESK_BIN_DIR).
// Logs its argv to ORCH_STUB_BIN_LOG and exits ORCH_INSTALL_STUB_EXIT (default 0).
import fs from "node:fs";

const log = process.env.ORCH_STUB_BIN_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(["install", ...process.argv.slice(2)]) + "\n");
process.exit(Number(process.env.ORCH_INSTALL_STUB_EXIT ?? 0));
