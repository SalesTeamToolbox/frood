// ---------------------------------------------------------------------------
// Claude Code transcript readers — moved from bin/frood-learn.mjs (bodies
// unchanged except path resolution, which is now lazy via claudeProjectsDir()).
// Also exports the sweep `events()` generator (M1a, plan § Schemas).
// ---------------------------------------------------------------------------

import fs from "fs";
import path from "path";
import { isoToMs, msBound } from "./util.mjs";

// Valid child roles, mirrored from handoff.mjs so the two stay in sync.
export const CHILD_ROLES = ["worker", "critic", "scout", "senior", "nested", "orchestrator"];

// Where Claude Code top-level transcripts live, resolved at call time (lazy:
// no import-time path constant in bin/learn/*). Defined in paths.mjs,
// imported for internal use and re-exported so existing importers
// (frood-learn.mjs, tests) keep working.
import { claudeProjectsDir } from "./paths.mjs";
export { claudeProjectsDir };

export function readClaudeCodeJSONL(filePath, { preferAgentId = false } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const messages = [];
  let id = null;
  let agentId = null;
  let title = null;
  let model = null;
  let startedAt = null;
  let updatedAt = null;
  let agentTurns = 0;

  const touch = (t) => {
    const ms = isoToMs(t);
    if (!ms) return;
    if (!startedAt || ms < startedAt) startedAt = ms;
    if (!updatedAt || ms > updatedAt) updatedAt = ms;
  };

  // Tool names whose file_path / notebook_path input names a modified file.
  const MODIFICATION_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

  // assistant tool_use id -> { name, input }, used to recover the command behind a
  // denied tool_result (which carries only tool_use_id).
  const toolUses = new Map();
  // Denied tool calls found in this transcript: { tool, command, reason, ts }.
  const denials = [];

  // File targets a tool_use input may address. Only `file_path` / `notebook_path`
  // count (never a Bash `command`), and only from modification tools (never Read,
  // Grep, Glob, ...).
  const toolTargets = (input) => {
    if (!input || typeof input !== "object") return [];
    const out = [];
    for (const k of ["file_path", "notebook_path"]) {
      if (typeof input[k] === "string" && input[k] && !out.includes(input[k])) out.push(input[k]);
    }
    return out;
  };

  // Coerce message content (string or list of items) into a list of items.
  const contentItems = (content) => {
    if (content == null) return [];
    if (Array.isArray(content)) return content;
    return [{ type: "text", text: String(content) }];
  };

  // Text content of a tool_result block: a string, or the joined text of its list items.
  const toolResultText = (c) => {
    if (typeof c.content === "string") return c.content;
    if (Array.isArray(c.content)) {
      return c.content
        .filter((item) => item && item.type === "text" && typeof item.text === "string")
        .map((item) => item.text)
        .join("\n");
    }
    return String(c.content || "");
  };

  // A tool_result block is a denial when it is an error and its text starts with
  // the classifier/permission refusal phrase, or the user-rejection text Claude
  // Code writes when a tool is declined. Matching on startsWith (after trimming
  // leading whitespace) avoids false positives where the phrase appears mid-text
  // of a command's output (e.g. cat/grep/Read printing the refusal text).
  const isDenial = (text, isError) => {
    if (isError !== true) return false;
    const t = String(text || "").trimStart();
    return (
      t.startsWith("Permission for this action was denied") ||
      t.startsWith("The user doesn't want to proceed with this tool use")
    );
  };

  // Reason inside the first `Reason: [ … ]` brackets; whitespace and literal \n
  // collapsed to one space. Null when absent.
  const reasonOf = (text) => {
    const m = text.match(/Reason:\s*\[([^\]]*)\]/);
    if (!m) return null;
    return String(m[1]).replace(/\s+/g, " ").trim() || null;
  };

  // Collapse whitespace and cut to 160 chars.
  const collapseCut = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 160);

  // Recover the command behind a denied tool_use_id: Bash -> input.command;
  // any other tool -> "<name> <first string input value>" or just "<name>".
  const recoverCommand = (toolUseId) => {
    const rec = toolUses.get(toolUseId);
    if (!rec) return null;
    const { name, input } = rec;
    if (name === "Bash") {
      return input && typeof input.command === "string" ? input.command : name;
    }
    if (input && typeof input === "object") {
      for (const k of Object.keys(input)) {
        if (typeof input[k] === "string" && input[k]) return `${name} ${input[k]}`;
      }
    }
    return name;
  };

  // Real Claude Code transcript: one JSON object per line, top-level keys
  // type/message/timestamp/sessionId/agentId. Only assistant and user lines are
  // read; everything else (attachment, api-request, ...) is ignored.
  //
  // `preferAgentId` is set for subagent transcripts (agent-*.jsonl): there
  // `sessionId` is the PARENT session's id, so the subagent's own id comes from
  // `agentId` (falling back to the filename without `agent-`). A nested top-level
  // `<id>.jsonl` uses `sessionId` (default).
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let v;
    try { v = JSON.parse(line); } catch { continue; }
    if (!v || typeof v !== "object") continue;
    const msg = v.message;
    const ts = v.timestamp;
    agentId = agentId || v.agentId;
    touch(ts);

    // The last non-empty customTitle line wins as the session title.
    if (v.type === "custom-title" && typeof v.customTitle === "string" && v.customTitle.trim()) {
      title = v.customTitle.trim();
    }

    if (v.type === "assistant" && msg && typeof msg === "object") {
      model = msg.model || model;
      id = id || (preferAgentId ? v.agentId || v.sessionId : v.sessionId || v.agentId);
      const items = contentItems(msg.content);
      let turnText = "";
      const files = [];
      let shellCommands = 0;
      let backgroundShellCommands = 0;
      let hadContent = false;
      for (const c of items) {
        if (!c || typeof c !== "object") continue;
        if (c.type === "text" && typeof c.text === "string") {
          turnText += c.text;
          hadContent = true;
        } else if (c.type === "tool_use") {
          hadContent = true;
          const name = c.name;
          const input = c.input;
          toolUses.set(c.id, { name, input });
          if (MODIFICATION_TOOLS.has(name)) {
            for (const t of toolTargets(input)) {
              if (!files.includes(t)) files.push(t);
            }
          }
          if (name === "Bash") {
            shellCommands++;
            if (input && input.run_in_background === true) backgroundShellCommands++;
          }
        }
      }
      if (!hadContent) continue;
      agentTurns++;
      messages.push({
        type: "assistant",
        data: {
          content: turnText ? [{ text: turnText }] : [],
          finish: "stop",
          snapshot: files.length ? { files } : null,
          shellCommands,
          backgroundShellCommands,
        },
        time_created: ts,
      });
    } else if (v.type === "user" && msg && typeof msg === "object") {
      id = id || (preferAgentId ? v.agentId || v.sessionId : v.sessionId || v.agentId);
      const items = contentItems(msg.content);
      const textParts = [];
      const toolResults = [];
      let hadText = false;
      for (const c of items) {
        if (!c || typeof c !== "object") continue;
        if (c.type === "text" && typeof c.text === "string") {
          textParts.push(c.text);
          hadText = true;
        } else if (c.type === "tool_result") {
          toolResults.push(c);
          // Denial detection: a tool_result whose text names a permission refusal.
          // Real classifier denials are is_error true and start with the phrase.
          const text = toolResultText(c);
          if (isDenial(text, c.is_error)) {
            const id_ = c.tool_use_id || "";
            const rec = toolUses.get(id_);
            const toolName = rec ? rec.name : "<unknown tool>";
            denials.push({
              tool: toolName,
              command: collapseCut(rec ? recoverCommand(id_) : toolName),
              reason: reasonOf(text),
              ts,
            });
          }
          if (c.is_error) {
            textParts.push(`[tool_result error for ${c.tool_use_id || ""}]`);
            textParts.push(String(c.content || ""));
          }
        }
      }
      // A user line carrying only tool_result blocks (no text) is not a typed
      // prompt: record it as tool_result so analyzeSessionData never counts it as
      // a prompt. Error tool_results still feed error-patterns via data.toolResults.
      // A line with neither text nor tool_result (e.g. image-only) stays "user".
      if (hadText || toolResults.length === 0) {
        messages.push({
          type: "user",
          data: { text: textParts.join("\n"), toolResults },
          time_created: ts,
        });
      } else {
        messages.push({
          type: "tool_result",
          data: {
            text: toolResults
              .filter((r) => r.is_error)
              .map((r) => String(r.content || ""))
              .join("\n"),
            toolResults,
          },
          time_created: ts,
        });
      }
    }
  }

  if (!id) id = path.basename(filePath, ".jsonl");
  if (!startedAt) startedAt = null;
  if (!updatedAt) updatedAt = null;

  return { id, agentId, title, messages, model, denials, startedAt, updatedAt, agentTurns };
}

// Orchestrator session id -> Claude Code subagent transcripts
// (~/.claude/projects/<repo-slug>/<session-id>/subagents/agent-*.jsonl).
export function readClaudeCodeSubagents(orchSessionId) {
  const projectsDir = claudeProjectsDir();
  const out = [];
  if (!fs.existsSync(projectsDir)) return out;
  let projectFolders;
  try {
    projectFolders = fs.readdirSync(projectsDir);
  } catch {
    return out;
  }
  for (const project of projectFolders) {
    const subagentsDir = path.join(projectsDir, project, orchSessionId, "subagents");
    let files;
    try {
      files = fs.readdirSync(subagentsDir);
    } catch {
      continue;
    }
    for (const f of files.sort()) {
      if (!/^agent-.*\.jsonl$/.test(f)) continue;
      const filePath = path.join(subagentsDir, f);
      const parsed = readClaudeCodeJSONL(filePath, { preferAgentId: true });
      if (!parsed) continue;
      // A subagent's own id is agentId (sessionId is the parent's). Fall back to
      // the filename without `agent-` when neither is present.
      const agentId = parsed.agentId || path.basename(f, ".jsonl").replace(/^agent-/, "");
      // Role (+ model hint) from the sibling agent-<id>.meta.json, which real
      // subagent folders carry next to each transcript. A missing or bad meta
      // must never crash.
      let role = "subagent";
      let metaModel = null;
      const metaPath = path.join(subagentsDir, f.replace(/\.jsonl$/, ".meta.json"));
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        const agentType = meta && meta.agentType ? String(meta.agentType).toLowerCase() : "";
        if (CHILD_ROLES.includes(agentType)) role = agentType;
        else if (agentType) role = agentType; // Explore, general-purpose, Plan, learn-* → lowercased agentType
        metaModel = meta && meta.model ? String(meta.model) : null;
      } catch {}
      out.push({
        ...parsed,
        session: agentId,
        role,
        harness: "claude-code",
        filePath,
        model: parsed.model || metaModel,
      });
    }
  }
  return out;
}

// The Claude desktop app's per-session metadata folder (<root>/<account>/<org>/local_<uuid>.json).
// CLAUDE_DESKTOP_SESSIONS_DIR overrides it (tests); otherwise the platform's app-data folder.
export function desktopSessionsDir() {
  const env = (process.env.CLAUDE_DESKTOP_SESSIONS_DIR || "").trim();
  if (env) return env;
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude", "claude-code-sessions");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "Claude", "claude-code-sessions");
}

// Shared directory walk for the desktop metadata file. `accept` is called with
// the raw (untrimmed) field value; the first file whose value passes accept wins
// and its trimmed string is returned. Validation happens inside the walk so a
// failing file continues to the next account/org file. Never throws.
export function desktopMetaString(localId, field, accept) {
  if (!/^local_[A-Za-z0-9-]{1,64}$/.test(String(localId))) return null;
  const root = desktopSessionsDir();
  const file = `${localId}.json`;
  try {
    for (const account of fs.readdirSync(root)) {
      let orgs;
      try {
        orgs = fs.readdirSync(path.join(root, account));
      } catch {
        continue;
      }
      for (const org of orgs) {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(root, account, org, file), "utf8"));
          const v = meta && typeof meta[field] === "string" ? meta[field] : "";
          if (accept(v)) return v.trim();
        } catch {}
      }
    }
  } catch {}
  return null;
}

// A desktop-app session id (`local_<uuid>`, what start_session returns and /frood-ticket records) is not the
// transcript's id: the app's metadata file carries that as `cliSessionId`. Returns it, or null. Never throws.
// The raw (untrimmed) cliSessionId is validated inside the walk; a failing file is skipped.
export function resolveDesktopSessionId(localId) {
  return desktopMetaString(localId, "cliSessionId", (v) =>
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v)
  );
}

// The desktop app's metadata `title` for a `local_` child session, used as the
// session title when the transcript carries no custom-title line. Never throws.
export function resolveDesktopSessionTitle(localId) {
  return desktopMetaString(localId, "title", (v) => v.trim() !== "") || null;
}

// Nested Claude Code session recorded on the stream: a top-level
// ~/.claude/projects/<repo-slug>/<session-id>.jsonl file. A desktop `local_` id is mapped to its
// transcript id first (resolveDesktopSessionId).
export function findClaudeCodeNestedSession(sessionId) {
  if (String(sessionId).startsWith("local_")) {
    const cli = resolveDesktopSessionId(sessionId);
    return cli ? findClaudeCodeTranscript(cli) : null;
  }
  return findClaudeCodeTranscript(sessionId);
}

export function findClaudeCodeTranscript(sessionId) {
  const projectsDir = claudeProjectsDir();
  if (!fs.existsSync(projectsDir)) return null;
  let projectFolders;
  try {
    projectFolders = fs.readdirSync(projectsDir);
  } catch {
    return null;
  }
  for (const project of projectFolders) {
    const candidate = path.join(projectsDir, project, `${sessionId}.jsonl`);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

// Denial rule is a COPY of readClaudeCodeJSONL's isDenial/toolResultText (that
// body is byte-unchanged, so it cannot be imported here). ccIsDenial/ccToolResultText
// above mirror it and are kept in step by a test feeding identical tool_result
// fixtures to both paths and asserting they agree (finding 5). Module-private.
function ccToolResultText(c) {
  if (typeof c.content === "string") return c.content;
  if (Array.isArray(c.content)) {
    return c.content
      .filter((item) => item && item.type === "text" && typeof item.text === "string")
      .map((item) => item.text)
      .join("\n");
  }
  return String(c.content || "");
}

// Coerce message content (string or list of items) into a list of items. A
// plain-string content is the owner's text and becomes a single text item,
// mirroring readClaudeCodeJSONL's contentItems so prompt detection is identical
// across the two paths (finding 2).
function contentItems(content) {
  if (content == null) return [];
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content;
  return [];
}

function ccIsDenial(text, isError) {
  if (isError !== true) return false;
  const t = String(text || "").trimStart();
  return (
    t.startsWith("Permission for this action was denied") ||
    t.startsWith("The user doesn't want to proceed with this tool use")
  );
}

// Time-window sweep over Claude Code transcripts. Yields Event rows exactly per
// the plan schema (§ Schemas):
//   {at, source:"cc", session, harness:"claude-code", repo, stream:null, kind, data, ref:{file, line}}
// `data` never carries message text or tool inputs (privacy).
// Each file is streamed line by line: a running last-valid timestamp resolves a
// custom-title line from the last valid earlier line, and a pending-title buffer
// resolves it from the first valid later line (else the file mtime). Never
// throws; a missing projectsDir yields nothing.
export function* events({ projectsDir = claudeProjectsDir(), since = null, until = null, skip = () => false } = {}) {
  const sinceMs = msBound(since);
  const untilMs = msBound(until);
  if (!projectsDir) return;
  if (!fs.existsSync(projectsDir)) return;

  // Collect candidate files: top-level sessions (<dir>/*/*.jsonl) and subagents
  // (<dir>/*/<id>/subagents/agent-*.jsonl).
  const files = [];
  try {
    for (const project of fs.readdirSync(projectsDir)) {
      const projDir = path.join(projectsDir, project);
      if (skip(projDir)) continue;
      let projStat;
      try { projStat = fs.statSync(projDir); } catch { continue; }
      if (!projStat.isDirectory()) continue;

      try {
        for (const f of fs.readdirSync(projDir)) {
          if (!f.endsWith(".jsonl")) continue;
          files.push({ file: path.join(projDir, f), subagent: false, base: f });
        }
      } catch {}

      for (const id of fs.readdirSync(projDir)) {
        const subDir = path.join(projDir, id, "subagents");
        let sFiles;
        try { sFiles = fs.readdirSync(subDir); } catch { continue; }
        for (const f of sFiles) {
          if (!/^agent-.*\.jsonl$/.test(f)) continue;
          files.push({ file: path.join(subDir, f), subagent: true, base: f });
        }
      }
    }
  } catch { return; }

  // Sorted path order.
  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  for (const { file, subagent, base } of files) {
    if (skip(file)) continue;
    // Skip a file whose mtime < since.
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (sinceMs != null && stat.mtimeMs < sinceMs) continue;

    let content;
    try { content = fs.readFileSync(file, "utf8"); } catch { continue; }
    const fileMtimeMs = stat.mtimeMs;
    const rawLines = content.split(/\r?\n/);

    // Running last valid timestamp in this file.
    let lastValidTs = null;
    // Custom-title lines without a timestamp, awaiting their first-valid-later
    // timestamp (or the file mtime at end of file).
    const pending = [];

    // Build a title row, window-filtered. Returns null when the row is outside
    // [since, until].
    const titleRow = (v, lineNo, atMs, rowSession, rowCwd) => {
      const at = new Date(atMs).toISOString();
      if (sinceMs != null && atMs < sinceMs) return null;
      if (untilMs != null && atMs > untilMs) return null;
      return {
        at,
        source: "cc",
        session: rowSession,
        harness: "claude-code",
        repo: rowCwd || null,
        stream: null,
        kind: "title",
        data: { title: v.customTitle.trim() },
        ref: { file, line: lineNo },
      };
    };

    function* flushPending(atMs) {
      while (pending.length) {
        const { lineNo: pLineNo, v: pV, session: pSession, cwd: pCwd } = pending.shift();
        const row = titleRow(pV, pLineNo, atMs, pSession, pCwd);
        if (row) yield row;
      }
    }

    for (let i = 0; i < rawLines.length; i += 1) {
      const rawLine = rawLines[i];
      const lineNo = i + 1;
      let v = null;
      let atMs = null;
      if (rawLine.trim()) {
        try { v = JSON.parse(rawLine); } catch {}
        if (v && typeof v === "object") atMs = isoToMs(v.timestamp);
      }
      if (!v || typeof v !== "object") continue;

      const type = v.type;
      const msg = v.message && typeof v.message === "object" ? v.message : null;
      const sessionId = v.sessionId;
      const agentId = v.agentId;
      const cwd = v.cwd;

      const session = subagent
        ? (agentId || base.replace(/\.jsonl$/, "").replace(/^agent-/, "") || null)
        : (sessionId || path.basename(base, ".jsonl"));

      const isTitle = type === "custom-title" && typeof v.customTitle === "string" && v.customTitle.trim();

      // A custom-title line carries no timestamp on real transcripts: resolve
      // `at` from the last valid earlier line, else buffer for the first valid
      // later line.
      if (isTitle && !atMs) {
        if (lastValidTs !== null) {
          const row = titleRow(v, lineNo, lastValidTs, session, cwd);
          if (row) yield row;
        } else {
          pending.push({ lineNo, v, session, cwd });
        }
        continue;
      }

      if (atMs !== null) lastValidTs = atMs;
      // First valid later timestamp resolves any buffered titles (they precede
      // this line in the file, so emitting them here keeps path order).
      yield* flushPending(atMs);

      if (isTitle) {
        // Title line with its own timestamp: at is that timestamp.
        const row = titleRow(v, lineNo, atMs, session, cwd);
        if (row) yield row;
        continue;
      }

      // Lines without a valid timestamp are skipped.
      if (!atMs) continue;
      const at = new Date(atMs).toISOString();

      // Drop rows with `at` outside [since, until] when given.
      if (sinceMs != null && atMs < sinceMs) continue;
      if (untilMs != null && atMs > untilMs) continue;

      if (type === "assistant" && msg) {
        const items = Array.isArray(msg.content) ? msg.content : [];
        for (const c of items) {
          if (!c || typeof c !== "object" || c.type !== "tool_use") continue;
          const name = c.name;
          const id_ = c.id;
          let kind = "tool_call";
          if (name && (name.endsWith("peer_send") || name.endsWith("peer_inbox") || name.endsWith("peer_ack"))) {
            kind = name.endsWith("peer_send") ? "peer_send" : name.endsWith("peer_inbox") ? "peer_inbox" : "peer_ack";
          }
          yield {
            at,
            source: "cc",
            session,
            harness: "claude-code",
            repo: cwd || null,
            stream: null,
            kind,
            data: { name, id: id_ },
            ref: { file, line: lineNo },
          };
        }
        continue;
      }

      if (type === "user" && msg) {
        const items = contentItems(msg.content);
        // prompt: user line whose content is the owner's text (a text item),
        // not a tool_result-only line.
        let hadText = false;
        for (const c of items) {
          if (c && typeof c === "object" && c.type === "text" && typeof c.text === "string") {
            hadText = true;
            break;
          }
        }
        if (hadText) {
          yield {
            at,
            source: "cc",
            session,
            harness: "claude-code",
            repo: cwd || null,
            stream: null,
            kind: "prompt",
            data: {},
            ref: { file, line: lineNo },
          };
        }
        // tool_denied: a tool_result the isDenial rule treats as a denial.
        for (const c of items) {
          if (!c || typeof c !== "object" || c.type !== "tool_result") continue;
          if (ccIsDenial(ccToolResultText(c), c.is_error)) {
            yield {
              at,
              source: "cc",
              session,
              harness: "claude-code",
              repo: cwd || null,
              stream: null,
              kind: "tool_denied",
              data: { tool_use_id: c.tool_use_id || "" },
              ref: { file, line: lineNo },
            };
          }
        }
        continue;
      }
    }

    // Titles never resolved: file mtime as `at`.
    if (fileMtimeMs) {
      while (pending.length) {
        const { lineNo: pLineNo, v: pV, session: pSession, cwd: pCwd } = pending.shift();
        const row = titleRow(pV, pLineNo, fileMtimeMs, pSession, pCwd);
        if (row) yield row;
      }
    }
  }
}
