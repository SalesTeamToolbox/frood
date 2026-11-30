// ---------------------------------------------------------------------------
// Redaction helper — pure, no file system, no denylist loader.
//
// Replaces every case-insensitive literal occurrence of each pattern in
// `patterns` with `[redacted]`, plus always:
//   * email addresses
//   * /home/<user>/ and /Users/<user>/ path prefixes -> `~/`
//   * API-key-shaped strings (sk-..., ghp_..., xox[p|b]-..., 32+ hex or
//     base64 runs) -> `[redacted]`
//
// It does NOT load the public-guard denylist (owner decision pending on how
// agents may read it; M6 --narrate, its only consumer, will add the loader).
// ---------------------------------------------------------------------------

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const HOME_PREFIX_RE = /\/(?:home|Users)\/[^/]+\//g;
// sk-…, ghp_…, xox[b|p]-… prefixed keys, or bare 32+ hex / base64 runs.
const KEY_RE = /sk-[A-Za-z0-9]+|ghp_[A-Za-z0-9]+|xox[b,p]-[A-Za-z0-9]+|[0-9a-fA-F]{32,}|[A-Za-z0-9+\/=]{32,}/g;

function escapeRegExp(s) {
  return String(s).replace(/[\\^$*+?.()|[\]{}]/g, "\\$&");
}

// Replace every case-insensitive literal occurrence of pattern with `[redacted]`.
function replaceLiteral(text, pattern) {
  if (pattern === "") return text;
  return text.replace(new RegExp(escapeRegExp(pattern), "gi"), "[redacted]");
}

// Apply the always-on redactions (emails, home prefixes, API keys).
function alwaysRedact(text) {
  return text
    .replace(EMAIL_RE, "[redacted]")
    .replace(HOME_PREFIX_RE, "~/")
    .replace(KEY_RE, "[redacted]");
}

// Pure: returns a new string; never throws; never touches the public-guard
// denylist. Idempotent: redact(redact(x)) === redact(x) because every
// sensitive run becomes `[redacted]` or `~/`, neither of which re-matches.
export function redact(text, patterns = []) {
  if (typeof text !== "string") return text;
  let out = text;
  // Literal patterns first, longest first so a longer pattern wins over a
  // prefix of it (case-insensitive literal match).
  for (const p of [...patterns].sort((a, b) => b.length - a.length)) {
    out = replaceLiteral(out, p);
  }
  out = alwaysRedact(out);
  return out;
}
