"""Persist known API keys from the process environment into ``.env``.

Fills missing keys only: a key already present in ``.env`` is never overwritten,
and the conflict is reported by key name only (never the value). The write is
atomic (temp file in the same directory, then :func:`os.replace`), a new file is
created at mode 0600 and an existing file's mode is preserved (never widened).
Nothing is written when nothing changed.

Called from :mod:`frood` ``main()`` in the default "start dashboard +
services" branch (after :func:`dotenv.load_dotenv` has run at import), so keys
present only in the process environment are copied into ``.env`` once while
keys already in ``.env`` are respected.
"""

from __future__ import annotations

import os
import stat
import tempfile
from collections.abc import Mapping
from pathlib import Path

# API keys Frood knows about, in stable, deduplicated order.
API_KEYS = (
    "ZEN_API_KEY",
    "NVIDIA_API_KEY",
    "OPENROUTER_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
)

_NEW_FILE_MODE = 0o600


def _parse_env_line(line: str) -> tuple[str, str] | None:
    """Parse a ``KEY=value`` or ``export KEY=value`` line.

    Returns ``(key, value)`` or ``None`` for blank/comment lines. The value is
    returned verbatim; surrounding quotes are not stripped here.
    """
    stripped = line.strip()
    if not stripped or stripped.startswith("#") or "=" not in stripped:
        return None
    body = stripped
    if body.startswith("export "):
        body = body[len("export ") :].strip()
    key, _, value = body.partition("=")
    key = key.strip()
    if not key:
        return None
    return key, value


def _strip_quotes(value: str) -> str:
    """Remove a single matching pair of surrounding quotes, if present."""
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def _format_line(key: str, value: str) -> str:
    """Render ``KEY=value``, quoting the value when it contains special chars."""
    needs_quote = any(c in value for c in " \t#;\"'\\") or value != value.strip()
    if needs_quote:
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'{key}="{escaped}"'
    return f"{key}={value}"


def persist_env_keys(
    env_file: str | os.PathLike[str],
    environ: Mapping[str, str] | None = None,
) -> dict[str, object]:
    """Copy known API keys from ``environ`` into ``env_file`` (missing keys only).

    Returns ``{"written": bool, "added": [key, ...], "conflicts": [key, ...]}``.

    ``conflicts`` lists keys present both in ``environ`` and in ``.env``. The
    ``.env`` value is kept; only the key name is ever reported (never the
    value, never to a log). If nothing needs to be added the file is not
    rewritten.
    """
    if environ is None:
        environ = os.environ  # type: ignore[assignment]

    env_file = Path(env_file)
    lines: list[str] = []
    present: dict[str, int] = {}  # key -> first line index
    if env_file.exists():
        lines = env_file.read_text(encoding="utf-8").splitlines()
        for index, line in enumerate(lines):
            parsed = _parse_env_line(line)
            if parsed is not None:
                present.setdefault(parsed[0], index)

    added: list[str] = []
    conflicts: list[str] = []
    for key in API_KEYS:
        value = environ.get(key)
        if not value:
            continue
        if key in present:
            # .env already holds this key: keep it, report by key name only.
            conflicts.append(key)
            continue
        added.append(key)
        lines.append(_format_line(key, value))

    if not added:
        # Nothing to change: never rewrite the file.
        return {"written": False, "added": [], "conflicts": conflicts}

    text = "\n".join(lines) + "\n"
    mode = stat.S_IMODE(env_file.stat().st_mode) if env_file.exists() else _NEW_FILE_MODE

    directory = env_file.parent
    directory.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=env_file.name + ".", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, env_file)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

    return {"written": True, "added": added, "conflicts": conflicts}
