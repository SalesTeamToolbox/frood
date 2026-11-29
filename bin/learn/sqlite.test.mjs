// bin/learn/sqlite.mjs unit tests — synthetic fixture dbs in tmp dirs only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { dbQuery } from "./sqlite.mjs";

function makeTmpHome() {
  return mkdtempSync(path.join(tmpdir(), "learn-sqlite-test-"));
}

function writeSqliteDb(dir, name, sql) {
  const db = path.join(dir, name);
  const result = spawnSync("sqlite3", [db], { input: sql, text: true, timeout: 30000 });
  assert.equal(result.status, 0, `sqlite3 build failed: ${result.stderr}`);
  return db;
}

test("dbQuery returns parsed rows from a real db", () => {
  const dir = makeTmpHome();
  try {
    const db = writeSqliteDb(dir, "t.db", "CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (1),(2),(3);");
    const rows = dbQuery(db, "SELECT json_group_array(json_object('x', x)) FROM t");
    assert.deepEqual(rows, [{ x: 1 }, { x: 2 }, { x: 3 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("dbQuery returns null on a missing db", () => {
  const dir = makeTmpHome();
  try {
    assert.equal(dbQuery(path.join(dir, "nope.db"), "SELECT 1"), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("dbQuery returns null for bad sql", () => {
  const dir = makeTmpHome();
  try {
    const db = writeSqliteDb(dir, "t.db", "CREATE TABLE t(x INTEGER);");
    assert.equal(dbQuery(db, "SELECT * FROM no_such_table"), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("dbQuery passes -readonly and mode=ro with a 30 s timeout (argv inspected in source)", () => {
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "sqlite.mjs"), "utf8");
  assert.ok(/spawnSync\(\s*"sqlite3"\s*,\s*\["-readonly"/.test(src), "spawnSync argv must start with sqlite3, -readonly");
  assert.ok(/"-cmd",\s*".timeout 5000"/.test(src), "argv must include -cmd .timeout 5000");
  assert.ok(/\?mode=ro/.test(src), "db URI must carry mode=ro");
  assert.ok(!/immutable=1/.test(src), "never immutable=1");
  // The options object carries the 30 s timeout and utf8 encoding.
  assert.ok(/{[^}]*timeout:\s*30000[^}]*}/.test(src) || /timeout:\s*30000/.test(src), "spawnSync timeout must be 30000");
});

test("dbQuery returns null when sqlite3 exits non-zero (bad sql on a real db)", () => {
  const dir = makeTmpHome();
  try {
    const db = writeSqliteDb(dir, "t.db", "CREATE TABLE t(x INTEGER);");
    assert.equal(dbQuery(db, "SELECT * FROM no_such_table"), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
