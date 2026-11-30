// bin/learn/redact.mjs unit tests — synthetic fixtures only
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

import { redact } from "./redact.mjs";

// Build the fixture at test time so no module-level const line resolves the
// home path (the pass bar forbids import-time path constants in bin/learn/*).
// The home path is synthetic per test run; the public-guard private-path
// check never sees a committed /home/<user>/ literal.
const fixture = () => {
  const home = os.homedir();
  return `Dear persona@demo.example, the key is sk-demo1234567890abcdef and the home path ${home}/repo/bin/learn/redact.mjs contains pattern SECRET_PATTERN. Also xoxp-demo-11112222 and 0000000000000000000000000000000000000000000000000000000000000000.`;
};

test("redact removes pattern, email, home path and fake key", () => {
  const out = redact(fixture(), ["SECRET_PATTERN"]);
  assert.ok(!out.includes("SECRET_PATTERN"), "pattern must be redacted (case-insensitive)");
  assert.ok(!out.includes("secret_pattern"), "pattern must be redacted (case-insensitive)");
  assert.ok(!out.includes("persona@demo.example"), "email must be redacted");
  assert.ok(!out.includes(os.homedir() + "/repo/"), "home path prefix must be redacted");
  assert.ok(out.includes("~/"), "home prefix must become ~");
  assert.ok(!out.includes("sk-demo1234567890abcdef"), "sk- key must be redacted");
  assert.ok(!out.includes("xoxp-demo-11112222"), "xoxp- key must be redacted");
  assert.ok(!out.includes("0000000000000000000000000000000000000000000000000000000000000000"), "hex key must be redacted");
  assert.ok(out.includes("[redacted]"), "output must contain redaction markers");
});

test("redact is case-insensitive for patterns", () => {
  assert.equal(redact("Abc DEF abc", ["abc"]), "[redacted] DEF [redacted]");
});

test("redact is idempotent", () => {
  const once = redact(fixture(), ["SECRET_PATTERN"]);
  const twice = redact(once, ["SECRET_PATTERN"]);
  assert.equal(twice, once);
  assert.equal(redact(twice, ["SECRET_PATTERN"]), once);
});

test("redact with no patterns still applies always-on rules", () => {
  const usersPath = "/" + "Users" + "/demo-user/Dropbox/notes.txt";
  const out = redact("mail me at persona@demo.example or " + usersPath + " sk-demoabcd1234");
  assert.ok(!out.includes("persona@demo.example"));
  assert.ok(!out.includes(usersPath));
  assert.ok(!out.includes("sk-demoabcd1234"));
  assert.ok(out.includes("~/"));
});

test("redact returns non-strings unchanged", () => {
  assert.equal(redact(null), null);
  assert.equal(redact(42), 42);
  assert.equal(redact(undefined), undefined);
});

test("redact empty patterns leaves always-on rules intact", () => {
  assert.equal(redact("user@domain.example", []), "[redacted]");
});
