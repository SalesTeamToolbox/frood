import fs from "node:fs";
const args = process.argv.slice(2);
const send = event => console.log(JSON.stringify(event));
if (process.env.FAKE_CODEX_ARGS) fs.writeFileSync(process.env.FAKE_CODEX_ARGS, JSON.stringify(args));
const resume = args.indexOf("resume");
if (resume >= 0 && args.slice(resume + 1).some(arg => arg === "-C" || arg === "-s")) {
  throw new Error("-C and -s belong before resume");
}
send({ type: "thread.started", thread_id: resume >= 0 ? args.at(-2) : "thread-1" });
if (process.env.FAKE_CODEX_WRITE) fs.writeFileSync(process.env.FAKE_CODEX_WRITE, "fake edit\n");
if (process.env.FAKE_CODEX_REPORT) fs.writeFileSync(process.env.FAKE_CODEX_REPORT, "RESULT: DONE\n");
if (process.env.FAKE_CODEX_HANG) await new Promise(resolve => setTimeout(resolve, 15000));
if (process.env.FAKE_CODEX_ERROR) {
  send({ type: "turn.failed", error: { message: process.env.FAKE_CODEX_ERROR } });
  process.exitCode = 1;
} else if (process.env.FAKE_CODEX_EXIT) {
  process.exitCode = Number(process.env.FAKE_CODEX_EXIT);
} else {
  send({ type: "token_count", info: { count: 12 }, rate_limits: { primary: { used_percent: 35 } } });
  for (const text of ["Working", process.env.FAKE_CODEX_TEXT || "RESULT: DONE"]) {
    send({ type: "item.completed", item: { type: "agent_message", text } });
  }
  send({ type: "turn.completed", model: process.env.FAKE_CODEX_MODEL, usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 4 } });
}
