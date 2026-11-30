import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// agent-permissions.test.mjs — asserts every orchestrator/agents/*.md whose front matter
// carries a `permission.bash` block denies the box-wide suite lock escape hatch:
//
//   "*state/frood-workstation*": deny   — never touch the suite lock / workstation state
//   "*SUITE_LOCK=0*": deny             — never bypass the box-wide suite lock
//
// and asserts the suite-lock Rules line is present in the worker, critic and senior families.
//
// Parsing notes: install.mjs exports no front-matter reader, so this test uses a minimal
// reader instead (resolution C): front matter between the first two `---` lines (strip a
// trailing `  # oc-only` / `# cc-only` before matching); the Rules line is asserted in the
// markdown BODY after the second `---`.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");
const AGENTS = path.join(REPO, "agents");

// Roles whose bodies must carry the suite-lock Rules line (resolution A / B).
const RULES_ROLES = ["worker", "critic", "senior"];
const RULES_LINE =
  "Never read, write, move or remove anything under `~/.local/state/frood-workstation/`";

function readFrontMatter(body) {
  // Minimal YAML-subset reader: front matter between the first two `---` lines.
  const lines = body.split("\n");
  if (lines[0] !== "---") return null;
  const end = lines.findIndex((l, i) => i > 0 && l === "---");
  if (end === -1) return null;
  return lines.slice(1, end).join("\n");
}

function stripComment(line) {
  // Strip a trailing `  # oc-only` / `# cc-only` marker before matching (resolution C).
  // Leading whitespace is preserved: the bash block is detected by its `  bash:` indent.
  return line.replace(/\s+#\s*(?:oc|cc)-only\s*$/, "");
}

function bashLines(fm) {
  // Return the raw `bash:` block lines inside the front matter (order preserved).
  const out = [];
  let inBash = false;
  for (const raw of fm.split("\n")) {
    const line = stripComment(raw);
    if (/^  bash:\s*$/.test(line)) {
      inBash = true;
      continue;
    }
    if (inBash) {
      if (/^\S/.test(line) || line === "") break; // block ended
      out.push(line);
    }
  }
  return out;
}

function hasPermissionBash(fm) {
  return fm.split("\n").some((l) => /^permission:/.test(l)) && bashLines(fm).length > 0;
}

function permissionHas(fm, pattern) {
  // OpenCode is last-match-wins: every deny line after `"*": allow` counts; assert the
  // pattern appears after `"*": allow` (resolution B).
  const lines = bashLines(fm);
  let allowSeen = false;
  for (const line of lines) {
    if (line.includes('"*"')) allowSeen = true;
    if (allowSeen && line.includes(pattern)) return true;
  }
  return false;
}

function listAgents() {
  return fs
    .readdirSync(AGENTS)
    .filter((f) => f.endsWith(".md"))
    .sort();
}

function bodyOf(file) {
  return fs.readFileSync(file, "utf8");
}

test("every agent with permission.bash denies state/frood-workstation", () => {
  for (const name of listAgents()) {
    const file = path.join(AGENTS, name);
    const fm = readFrontMatter(bodyOf(file));
    if (fm === null || !hasPermissionBash(fm)) continue;
    assert.ok(
      permissionHas(fm, "*state/frood-workstation*"),
      `${name}: missing "*state/frood-workstation*": deny after "*": allow`,
    );
  }
});

test("every agent with permission.bash denies SUITE_LOCK=0", () => {
  for (const name of listAgents()) {
    const file = path.join(AGENTS, name);
    const fm = readFrontMatter(bodyOf(file));
    if (fm === null || !hasPermissionBash(fm)) continue;
    assert.ok(
      permissionHas(fm, "*SUITE_LOCK=0*"),
      `${name}: missing "*SUITE_LOCK=0*": deny after "*": allow`,
    );
  }
});

test("worker / critic / senior families carry the suite-lock Rules line", () => {
  for (const name of listAgents()) {
    const family = name.split("-")[0]; // worker/critic/senior/learn/...
    if (!RULES_ROLES.includes(family)) continue;
    const file = path.join(AGENTS, name);
    const body = bodyOf(file);
    const fm = readFrontMatter(body);
    // Only families with a permission.bash block are required to carry the Rules line.
    if (fm === null || !hasPermissionBash(fm)) continue;
    const afterSecondDash = body.split("---").slice(2).join("---");
    assert.ok(
      afterSecondDash.includes(RULES_LINE),
      `${name}: missing suite-lock Rules line in body`,
    );
  }
});

test("a removed deny pattern fails the test (guard is real)", () => {
  // Prove the assertion is not vacuous: strip one deny from worker.md in memory and confirm
  // the matcher reports it absent (we do not modify the file on disk).
  const file = path.join(AGENTS, "worker.md");
  const fm = readFrontMatter(bodyOf(file));
  assert.ok(fm !== null && hasPermissionBash(fm), "worker.md has permission.bash");
  assert.ok(permissionHas(fm, "*state/frood-workstation*"), "baseline: present");
  const stripped = fm.replace(/\n    "\*state\/frood-workstation\*": deny[^\n]*\n/, "");
  assert.ok(!permissionHas(stripped, "*state/frood-workstation*"), "stripped: absent");
});
