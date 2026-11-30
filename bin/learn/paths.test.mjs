// bin/learn/paths.mjs unit tests — lazy getters, no module-level path constants
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { home, orchRoot, opencodeDb, mailboxDb, claudeProjectsDir } from "./paths.mjs";

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-paths-test-"));
}

function withEnv(key, value, fn) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

test("paths resolve from HOME at call time", () => {
  const homeDir = makeTmpHome();
  const got = withEnv("HOME", homeDir, () => ({
    home: home(),
    orchRoot: orchRoot(),
    opencodeDb: opencodeDb(),
    mailboxDb: mailboxDb(),
    claudeProjectsDir: claudeProjectsDir(),
  }));
  assert.equal(got.home, homeDir);
  assert.equal(got.orchRoot, path.join(homeDir, ".config", "orchestrator"));
  assert.equal(got.opencodeDb, path.join(homeDir, ".local", "share", "opencode", "opencode.db"));
  assert.equal(got.mailboxDb, path.join(homeDir, ".local", "share", "opencode-peer-mail", "mailbox.db"));
  assert.equal(got.claudeProjectsDir, path.join(homeDir, ".claude", "projects"));
  rmSync(homeDir, { recursive: true, force: true });
});

test("paths respond to HOME changes (lazy, no import-time constant)", () => {
  const a = makeTmpHome();
  const b = makeTmpHome();
  try {
    const first = withEnv("HOME", a, () => opencodeDb());
    const second = withEnv("HOME", b, () => opencodeDb());
    assert.notEqual(first, second);
    assert.equal(first, path.join(a, ".local", "share", "opencode", "opencode.db"));
    assert.equal(second, path.join(b, ".local", "share", "opencode", "opencode.db"));
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("USERPROFILE is used when HOME is unset", () => {
  const homeDir = makeTmpHome();
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  delete process.env.HOME;
  process.env.USERPROFILE = homeDir;
  try {
    assert.equal(home(), homeDir);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("no module-level path constants in paths.mjs", () => {
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "paths.mjs"), "utf8");
  assert.ok(!/^const [A-Za-z_]+ = path\.join/m.test(src), "no path.join constant");
  assert.ok(!/^const [A-Za-z_]+ = .*(homedir|process\.env\.HOME)/m.test(src), "no home constant");
});
