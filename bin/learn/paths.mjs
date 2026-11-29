// ---------------------------------------------------------------------------
// Lazy path getters for bin/learn/*.mjs.
// Every getter reads process.env.HOME / os.homedir() at call time, so test HOME
// overrides and real-home relocations take effect. No module-level path
// constants anywhere in bin/learn/.
// ---------------------------------------------------------------------------

import os from "os";
import path from "path";

// The user's home directory, read at call time.
export function home() {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

// ~/.config/orchestrator — orchestrator state (streams, desk daemon, ...).
export function orchRoot() {
  return path.join(home(), ".config", "orchestrator");
}

// ~/.local/share/opencode/opencode.db — OpenCode session database.
export function opencodeDb() {
  return path.join(home(), ".local", "share", "opencode", "opencode.db");
}

// ~/.local/share/opencode-peer-mail/mailbox.db — peer-mail mailbox.
export function mailboxDb() {
  return path.join(home(), ".local", "share", "opencode-peer-mail", "mailbox.db");
}

// ~/.claude/projects — Claude Code top-level transcripts (moved from cc.mjs).
export function claudeProjectsDir() {
  return path.join(home(), ".claude", "projects");
}
