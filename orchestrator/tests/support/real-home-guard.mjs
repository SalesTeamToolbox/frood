// Preload after run-tmp when present. Nested test runners keep the original
// owner's path for the desk backstop, even though they inherit a scratch HOME.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const env = process.env;
if (env.ORCH_TEST_RUN !== "1" || !env.ORCH_REAL_HOME) env.ORCH_REAL_HOME = os.homedir();
const home = fs.mkdtempSync(path.resolve(os.tmpdir(), "orch-test-home-"));
process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));

env.HOME = home;
if (process.platform === "win32") env.USERPROFILE = home;
// Discard even an explicit inherited ORCH_HOME. Tests can still set their
// own, and a late callback after they delete it falls back to scratch HOME.
env.ORCH_HOME = fs.mkdtempSync(path.join(home, "orch-home-"));
env.ORCH_TEST_RUN = "1";

env.GIT_AUTHOR_NAME ??= "frood-test";
env.GIT_AUTHOR_EMAIL ??= "frood-test@example.invalid";
env.GIT_COMMITTER_NAME ??= "frood-test";
env.GIT_COMMITTER_EMAIL ??= "frood-test@example.invalid";
