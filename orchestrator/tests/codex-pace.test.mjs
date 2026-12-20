import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readCodexPace } from "../bin/codex-pace.mjs";

const now = Date.now(), hour = 3600000;
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pace-"));
  const old = { HOME: process.env.HOME, ORCH_HOME: process.env.ORCH_HOME };
  t.after(() => {
    for (const [k, v] of Object.entries(old)) if (v == null) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = process.env.ORCH_HOME = home;
  const file = path.join(home, ".config/orchestrator/codex-usage.jsonl");
  const rollout = path.join(home, ".codex/sessions/2026/12/rollout-test.jsonl");
  for (const f of [file, rollout]) fs.mkdirSync(path.dirname(f), { recursive: true });
  const write = (primary, weekly, at = now) => fs.appendFileSync(file, JSON.stringify({ at: new Date(at), rate_limits: {
    primary: { used_percent: primary }, secondary: { used_percent: weekly, resets_at: (at + 84 * hour) / 1000 } } }) + "\n");
  return { file, rollout, write };
}

test("missing, stale and unreadable data are unknown", t => {
  const { file, write } = fixture(t);
  assert.equal(readCodexPace(now).state, "unknown");
  write(95, 10, now - 7 * hour);
  assert.equal(readCodexPace(now).state, "unknown");
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.equal(readCodexPace(now).state, "unknown");
});
test("primary threshold is inclusive and weekly projection is strict", t => {
  const { write } = fixture(t);
  for (const [primary, weekly, state] of [[95, 1, "over"], [90, 1, "over"], [89, 50, "under"], [10, 51, "over"]]) {
    write(primary, weekly);
    assert.equal(readCodexPace(now).state, state);
  }
});
test("newer rollout beats capture, ignoring null payloads and incomplete lines", t => {
  const { rollout, write } = fixture(t);
  write(10, 10, now - hour);
  fs.writeFileSync(rollout, JSON.stringify({ timestamp: new Date(now), payload: { rate_limits: { primary: { used_percent: 95 } } } }) +
    '\n{"payload":{"rate_limits":null}}\n' + " ".repeat(65540) + "{");
  assert.equal(readCodexPace(now).state, "over");
  write(10, 10, now + 1);
  for (const json of [true, false]) {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/codex-pace.mjs", import.meta.url)), "status", ...(json ? ["--json"] : [])],
      { timeout: 10000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(r.status, 0, r.stderr);
    if (json) assert.equal(JSON.parse(r.stdout).state, "under");
    else assert.match(r.stdout.trim(), /^UNDER .+$/);
  }
});
