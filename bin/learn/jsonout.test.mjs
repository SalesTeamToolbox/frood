// bin/learn/jsonout.mjs unit tests — synthetic fixtures only.
//
// writeJson writes to the real process.stdout, so each case runs in an
// isolated child process. This keeps the test runner's own stdout handling
// out of the way and exercises genuine pipe backpressure (the child's stdout
// is a pipe whose buffer fills for large output, so writeJson's drain
// handling is exercised for free).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Directory of this test file (used only to locate jsonout.mjs and the golden
// fixture). path.dirname does not trip the "no module-level path.join" lint.
const here = path.dirname(fileURLToPath(import.meta.url));
const stdout = process.stdout;

// Render a JS value as a JS literal (preserves `undefined`, which JSON drops,
// so the "undefined field dropped" behaviour is tested end to end).
function jsLiteral(v) {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (Array.isArray(v)) return "[" + v.map(jsLiteral).join(",") + "]";
  if (typeof v === "object") {
    const pairs = Object.entries(v).map(([k, val]) => JSON.stringify(k) + ":" + jsLiteral(val));
    return "{" + pairs.join(",") + "}";
  }
  if (typeof v === "string") return JSON.stringify(v);
  return String(v); // number | boolean
}

// Run `writeJson(value)` in a child process and return its stdout bytes.
function runWriteJson(value) {
  const dir = mkdtempSync(path.join(tmpdir(), "jsonout-test-"));
  try {
    const jsonout = path.join(here, "jsonout.mjs");
    const script = path.join(dir, "run.mjs");
    fs.writeFileSync(
      script,
      `import { writeJson } from "${jsonout}";\nconst value = ${jsLiteral(value)};\nawait writeJson(value);\n`,
      "utf8",
    );
    const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 60000 });
    assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`);
    assert.equal(result.signal, null, `child killed by ${result.signal}`);
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Run an arbitrary child script (text) that calls writeJson and return stdout.
function runScript(scriptText) {
  const dir = mkdtempSync(path.join(tmpdir(), "jsonout-test-"));
  try {
    const jsonout = path.join(here, "jsonout.mjs");
    const script = path.join(dir, "run.mjs");
    fs.writeFileSync(
      script,
      `import { writeJson } from "${jsonout}";\n${scriptText}\n`,
      "utf8",
    );
    const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 60000 });
    assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`);
    assert.equal(result.signal, null, `child killed by ${result.signal}`);
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("writeJson: output equals JSON.stringify(x, null, 2) + \"\\n\"", () => {
  const cases = [
    {},
    { a: 1, b: "two", c: null, d: false, e: [1, 2, 3] },
    { empty: {}, arr: [], nested: { deep: [] } },
    { esc: 'a"b\\c\nd\te', uni: "héllo 🎉", emptyStr: "" },
    { n: 42, f: 3.5, neg: -7, big: 1000000000000, bool: true },
    { a: 1, b: undefined, c: 3 },  // undefined object field dropped
    [undefined, 1, null],           // undefined array element -> null
    null,
    42,
    "str",
    [],
  ];
  for (const value of cases) {
    const out = runWriteJson(value);
    assert.equal(out, JSON.stringify(value, null, 2) + "\n", `mismatch for ${JSON.stringify(value)}`);
  }
});

test("writeJson: sweep golden object round-trips byte-identically", () => {
  const goldenPath = path.join(here, "../../tests/fixtures/learn/sweep-golden.json");
  const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8"));
  const out = runWriteJson(golden);
  assert.equal(out, JSON.stringify(golden, null, 2) + "\n");
});

test("writeJson: large output through a pipe (backpressure) stays identical", () => {
  const value = {
    rows: Array.from({ length: 4000 }, (_, i) => ({ id: i, txt: "padding " + "x".repeat(40) })),
  };
  const out = runWriteJson(value);
  assert.equal(out, JSON.stringify(value, null, 2) + "\n");
});

test("writeJson: trailing undefined object field", () => {
  const value = { a: 1, b: undefined };
  const expected = JSON.stringify(value, null, 2) + "\n";
  const out = runScript(`const value = { a: 1, b: undefined };\nawait writeJson(value);`);
  assert.equal(out, expected, `trailing undefined: ${out}`);
});

test("writeJson: all-undefined object -> {}", () => {
  const value = { x: undefined, y: undefined };
  const expected = JSON.stringify(value, null, 2) + "\n";
  const out = runScript(`const value = { x: undefined, y: undefined };\nawait writeJson(value);`);
  assert.equal(out, expected, `all-undefined: ${out}`);
});

test("writeJson: function and symbol members are dropped", () => {
  const value = { a: 1, f: function () {}, s: Symbol("x") };
  const expected = JSON.stringify(value, null, 2) + "\n";
  const out = runScript(
    `const value = { a: 1, f: function () {}, s: Symbol("x") };\nawait writeJson(value);`,
  );
  assert.equal(out, expected, `function/symbol member: ${out}`);
});

test("writeJson: function array element -> null", () => {
  const value = [1, () => 1, 3];
  const expected = JSON.stringify(value, null, 2) + "\n";
  const out = runScript(`const value = [1, () => 1, 3];\nawait writeJson(value);`);
  assert.equal(out, expected, `function array element: ${out}`);
});

test("writeJson: Date calls toJSON", () => {
  const value = { d: new Date(0) };
  const expected = JSON.stringify(value, null, 2) + "\n";
  const out = runScript(`const value = { d: new Date(0) };\nawait writeJson(value);`);
  assert.equal(out, expected, `Date/toJSON: ${out}`);
});

test("writeJson: closed stdout (EPIPE) is a clean exit 0", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "jsonout-test-"));
  try {
    const jsonout = path.join(here, "jsonout.mjs");
    const script = path.join(dir, "run.mjs");
    // Large output so the child is mid-write (buffering past a flush) when
    // stdout's read end is closed; its next write raises EPIPE.
    fs.writeFileSync(
      script,
      `import { writeJson } from "${jsonout}";\nconst value = { rows: Array.from({ length: 40000 }, (_, i) => ({ id: i, txt: "padding " + "x".repeat(100) })) };\nawait writeJson(value);\n`,
      "utf8",
    );
    const node = spawn(process.execPath, [script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Close stdout's read end immediately (mirrors `| head -1` closing the
    // pipe). jsonout turns EPIPE into process.exit(0).
    node.stdout.destroy();
    const code = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 20000);
      node.on("exit", (c) => {
        clearTimeout(t);
        resolve(c);
      });
    });
    assert.equal(code, 0, `expected exit 0 on EPIPE, got ${code}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
