import fs from "node:fs";
const args = process.argv.slice(2);
const send = event => console.log(JSON.stringify(event));
if (process.env.FAKE_CODEX_ARGS) fs.writeFileSync(process.env.FAKE_CODEX_ARGS, JSON.stringify(args));
send({ type: "thread.started", thread_id: args[1] === "resume" ? args[2] : "thread-1" });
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
