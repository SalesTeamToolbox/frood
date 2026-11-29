// bin/learn/sqlite.mjs unit tests — synthetic fixture dbs in tmp dirs only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { dbQuery, dbQueryArgs } from "./sqlite.mjs";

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

// Inspect the real spawned argv (stub spawnSync) to prove -readonly, mode=ro,
// maxBuffer 256 MiB, 30 s timeout, and never immutable=1.
test("dbQuery spawns sqlite3 with -readonly, mode=ro URI, maxBuffer 256 MiB, 30 s timeout (argv inspected)", () => {
  const [cmd, argv, opts] = dbQueryArgs("/synth/dir #1?/t.db", "SELECT 1");
  assert.equal(cmd, "sqlite3");
  assert.equal(argv[0], "-readonly");
  assert.deepEqual(argv.slice(1, 3), ["-cmd", ".timeout 5000"]);
  assert.equal(argv[3], "file:/synth/dir %231%3F/t.db?mode=ro", "mode=ro URI with ? and # encoded");
  assert.equal(argv[4], "SELECT 1");
  assert.ok(!argv.some((a) => a.includes("immutable")), "no immutable=1");
  assert.deepEqual(opts, { encoding: "utf8", timeout: 30000, maxBuffer: 256 * 1024 * 1024 });
});

// A write through the read-only spawn fails (null) and leaves the db unchanged.
test("dbQuery cannot write: an INSERT returns null and the row count is unchanged", () => {
  const dir = makeTmpHome();
  try {
    const db = writeSqliteDb(dir, "t.db", "CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (1);");
    assert.equal(dbQuery(db, "INSERT INTO t VALUES (2); SELECT json_group_array(x) FROM t"), null);
    assert.deepEqual(dbQuery(db, "SELECT json_group_array(json_object('x', x)) FROM t"), [{ x: 1 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A result far above Node's 1 MiB default must still come back (maxBuffer 256 MiB).
test("dbQuery returns rows when the aggregate exceeds 1 MiB (maxBuffer not capped)", () => {
  const dir = makeTmpHome();
  try {
    // Build a wide result: ~2000 rows each with ~1 KB of data => ~2 MiB aggregate.
    const rowsSql = Array.from({ length: 2000 }, (_, i) => `('r${i}','${"x".repeat(900)}')`).join(",");
    const db = writeSqliteDb(dir, "t.db", `CREATE TABLE t(id TEXT, data TEXT); INSERT INTO t(id, data) VALUES ${rowsSql};`);
    const rows = dbQuery(db, "SELECT json_group_array(json_object('id', id, 'data', data)) FROM t");
    assert.equal(rows.length, 2000);
    assert.equal(rows[0].id, "r0");
    assert.equal(rows[1999].id, "r1999");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
