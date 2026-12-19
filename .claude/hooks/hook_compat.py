#!/usr/bin/env python3
"""Codex hook-payload compatibility helpers.

Codex (codex-cli 0.177) sends hook events whose payload differs from Claude
Code's: edits arrive as ``tool_name: "apply_patch"`` with the patch text in
``tool_input.command`` (no ``file_path``), and the command runs with cwd = the
session cwd, which is carried in the payload as ``cwd``.

This module is stdlib-only and is imported by the three Frood hooks that act on
edited files (security-gate.py, format-on-write.py, cc-memory-sync.py) so they
handle apply_patch the same way they handle Write/Edit.
"""

import os
import re

# Codex patch header lines that name a file:
#   *** Add File: <p>
#   *** Update File: <p>
#   *** Delete File: <p>
#   *** Move to: <p>   (after an Update, names the move destination)
_HEADER = re.compile(r"^\*\*\*\s+(Add File|Update File|Delete File|Move to):\s*(.*)$")


def patch_paths(patch_text: str, cwd: str) -> list[str]:
    """Return the absolute file paths named by a Codex apply_patch patch.

    Scans the patch text for header lines (see above). Paths are resolved
    relative to ``cwd`` unless they are already absolute. Results are
    normalized, absolute, de-duplicated (first-seen order kept).

    Parameters
    ----------
    patch_text:
        The ``tool_input.command`` payload of an apply_patch event.
    cwd:
        The payload ``cwd`` (session working directory). When falsy the
        process cwd is used.

    Returns
    -------
    list[str]
        Absolute paths of every file the patch touches.
    """
    base = os.path.abspath(cwd) if cwd else os.getcwd()
    found: list[str] = []
    seen: set[str] = set()
    for line in patch_text.splitlines():
        match = _HEADER.match(line)
        if not match:
            continue
        raw = match.group(2).strip()
        if not raw:
            continue
        if os.path.isabs(raw):
            abs_path = os.path.normpath(raw)
        else:
            abs_path = os.path.normpath(os.path.join(base, raw))
        if abs_path not in seen:
            seen.add(abs_path)
            found.append(abs_path)
    return found


def edited_paths(event: dict) -> list[str]:
    """Return the absolute paths edited by a hook event.

    - Write / Edit / write / edit: ``tool_input.file_path`` (resolved against
      ``cwd`` when relative).
    - apply_patch: every path named by the patch headers.
    - Bash and anything else: ``[]``.

    The result is a list of absolute, normalized paths.
    """
    tool_name = event.get("tool_name", "")
    tool_input = event.get("tool_input", {}) or {}

    if tool_name in ("Write", "Edit", "write", "edit"):
        file_path = tool_input.get("file_path", "")
        if not file_path:
            return []
        base = event.get("cwd") or os.getcwd()
        if os.path.isabs(file_path):
            return [os.path.normpath(file_path)]
        return [os.path.normpath(os.path.join(base, file_path))]

    if tool_name == "apply_patch":
        patch_text = tool_input.get("command", "") or ""
        cwd = event.get("cwd") or os.getcwd()
        return patch_paths(patch_text, cwd)

    return []
