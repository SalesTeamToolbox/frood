#!/usr/bin/env python3
"""Codex hook-payload compatibility helpers.

Codex (codex-cli 0.177) sends hook events whose payload differs from Claude
Code's: edits arrive as ``tool_name: "apply_patch"`` with the patch text in
``tool_input.command`` (no ``file_path``), and the command runs with cwd = the
session cwd, which is carried in the payload as ``cwd``.

Shared by edit and Stop hooks. Keep imports stdlib-only.
"""

import json
import os
import re
import shlex
import stat
from collections import deque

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


_TAIL_BYTES = 2 * 1024 * 1024


def _records(path):
    """Read a single bounded snapshot. Skip a cut first line and torn records."""
    if not isinstance(path, str) or not stat.S_ISREG(os.stat(path).st_mode):
        return
    with open(path, "rb") as stream:
        start = max(0, os.fstat(stream.fileno()).st_size - _TAIL_BYTES - 1)
        stream.seek(start)
        data = stream.read(_TAIL_BYTES + 1)
    if start:
        data = data.partition(b"\n")[2]
    for line in data.splitlines():
        try:
            record = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if isinstance(record, dict):
            yield record


def _message(message, tools, messages):
    role = message.get("role")
    if role not in ("assistant", "user"):
        return
    content = message.get("content")
    if isinstance(content, str):
        content = [{"type": "text", "text": content}]
    if not isinstance(content, list):
        return
    parts = []
    for block in content:
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if kind == "tool_use" and role == "assistant":
            _append_tool(tools, block.get("name"), block.get("input"))
        elif kind in ("text", "input_text", "output_text") and isinstance(block.get("text"), str):
            parts.append(block["text"])
    if parts:
        messages.append({"role": role, "content": "\n".join(parts)[:4096]})


def _append_tool(tools, name, args):
    if not isinstance(name, str) or not name or not isinstance(args, dict):
        return
    for key in ("file_path", "path"):
        value = args.get(key, "")
        if not isinstance(value, str) or len(value) > 4096:
            return
    if name == "Bash" and not isinstance(args.get("command"), str):
        return
    tools.append({"tool_name": name, "tool_input": args})


def _codex_call(item, cwd, tools):
    name = item.get("name")
    args = item.get("arguments", item.get("input", {}))
    if name == "apply_patch" and isinstance(args, str) and args.startswith("*** "):
        args = {"command": args}
    elif item["type"] == "function_call" and isinstance(args, str):
        try:
            args = json.loads(args)
        except (ValueError, RecursionError):
            return
    if name == "apply_patch":
        patch = args.get("command", args.get("patch")) if isinstance(args, dict) else args
        if isinstance(patch, str):
            for path in patch_paths(patch, cwd):
                _append_tool(tools, "Edit", {"file_path": path})
    elif name == "exec_command" and isinstance(args, dict):
        _append_tool(tools, "Bash", {"command": args.get("cmd", args.get("command"))})
    elif name != "exec":  # Wrapped calls are recorded separately as completed items.
        _append_tool(tools, name, args)


def _completed_item(item, cwd, tools):
    if item.get("status") != "completed":
        return
    if item.get("type") == "CommandExecution":
        command = item.get("command")
        if isinstance(command, list) and all(isinstance(part, str) for part in command):
            command = shlex.join(command)
        _append_tool(tools, "Bash", {"command": command})
    elif item.get("type") == "FileChange":
        changes = item.get("changes")
        if isinstance(changes, dict):
            for path, change in changes.items():
                move = change.get("move_path") if isinstance(change, dict) else None
                for target in (path, move):
                    if isinstance(target, str) and target:
                        absolute = os.path.abspath(os.path.join(cwd, target))
                        _append_tool(tools, "Edit", {"file_path": absolute})


def load_session(event: dict) -> dict:
    """Recover recent Stop inputs without copying reasoning or tool output."""
    cwd = event.get("project_dir") or event.get("cwd") or "."
    # learning-engine forms all pairs of filenames, so bound fan-out too.
    tools = deque(maxlen=128)
    messages = deque(maxlen=20)
    direct_calls = set()
    try:
        for record in _records(event.get("transcript_path")):
            kind = record.get("type")
            if kind in ("assistant", "user"):
                message = record.get("message")
                if isinstance(message, dict):
                    _message(message, tools, messages)
                continue
            payload = record.get("payload")
            if not isinstance(payload, dict):
                continue
            subtype = payload.get("type")
            if kind == "response_item":
                if subtype == "message":
                    _message(payload, tools, messages)
                elif subtype in ("function_call", "custom_tool_call"):
                    call_id = payload.get("call_id")
                    if isinstance(call_id, str) and payload.get("name") in (
                        "exec_command",
                        "apply_patch",
                    ):
                        direct_calls.add(call_id)
                    _codex_call(payload, cwd, tools)
            elif kind == "event_msg" and subtype == "item_completed":
                item = payload.get("item")
                if isinstance(item, dict) and item.get("id") not in direct_calls:
                    _completed_item(item, cwd, tools)
    except (OSError, TypeError, ValueError, RecursionError):
        tools.clear()
        messages.clear()
    return {"project_dir": cwd, "tool_uses": list(tools), "messages": list(messages)}


def stop_event(event: dict) -> dict:
    """Keep explicit session data authoritative, including empty lists."""
    if not event.get("transcript_path") or any(
        key in event for key in ("tool_uses", "tool_results", "messages")
    ):
        return event
    session = load_session(event)
    # The standalone learning hooks use only the name and input of each result.
    return {**event, **session, "tool_results": session["tool_uses"]}
