"""Replay scrubbed Stop events without launching providers, workers or Codex."""

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
HOOKS = ROOT / ".claude/hooks"
FIXTURES = ROOT / "tests/fixtures/transcripts"
SPEC = importlib.util.spec_from_file_location("hook_compat", HOOKS / "hook_compat.py")
compat = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(compat)
SETTINGS = json.loads((ROOT / ".claude/settings.json").read_text())
TIMEOUTS = {
    Path(hook["command"].split()[-1]).stem: hook["timeout"]
    for group in SETTINGS["hooks"]["Stop"]
    for hook in group["hooks"]
}


@pytest.fixture(params=["claude", "codex"])
def event(request, tmp_path):
    data = json.loads((FIXTURES / f"{request.param}-stop.json").read_text())
    data["cwd"] = str(tmp_path)
    data["transcript_path"] = str(FIXTURES / data["transcript_path"])
    return data


def run_hook(name, event):
    project = Path(event["cwd"])
    scripts = project / "scripts"
    scripts.mkdir(exist_ok=True)
    # Omit the detached knowledge worker and site packages. Inspect its input on disk.
    for filename in ("hook_compat.py", f"{name}.py"):
        shutil.copyfile(HOOKS / filename, scripts / filename)
    result = subprocess.run(
        [sys.executable, "-S", str(scripts / f"{name}.py")],
        input=json.dumps(event),
        cwd=scripts,
        env={"PATH": os.environ["PATH"], "FROOD_SEARCH_URL": "disabled:"},
        text=True,
        capture_output=True,
        timeout=TIMEOUTS[name],
    )
    assert result.returncode == 0, result.stderr
    assert not result.stdout
    return result.stderr


def test_large_session(event, tmp_path):
    transcript = tmp_path / "large.jsonl"
    with transcript.open("wb") as stream:
        stream.write(b'{"type":"assistant","message":{"role":"assistant","content":"old"}}\n')
        stream.write((b'{"padding":"' + b"x" * 65536 + b'"}\n') * 800)
        stream.write(Path(event["transcript_path"]).read_bytes())
    event["transcript_path"] = str(transcript)
    session = compat.load_session(event)
    assert [m["content"] for m in session["messages"]] == [
        "Placeholder request",
        "Placeholder assistant response.",
    ]
    run_hook("learning-engine", event)
    patterns = json.loads((tmp_path / ".claude/learned-patterns.json").read_text())
    assert patterns["task_type_frequency"] == {"tool_development": 1}
    run_hook("session-handoff", event)
    last = json.loads((tmp_path / ".claude/handoff.json").read_text())["last_session"]
    assert last["files_modified"] == ["tools/example.py"]
    assert last["tools_used"] == {"Bash": 1, "Edit": 1}
    assert "echo placeholder" in last["bash_commands"][0]
    run_hook("memory-learn", event)
    history = (tmp_path / ".frood/memory/HISTORY.md").read_text()
    assert "example.py" in history and "Placeholder assistant response." in history
    run_hook("knowledge-learn", event)
    extract = json.loads(next((tmp_path / ".frood").glob("knowledge-extract-*.json")).read_text())
    assert extract["messages_context"] == session["messages"]
    assert extract["files_modified"] == ["example.py"]
    assert extract["tools_used"] == ["Bash", "Edit"]
    assert extract["session_summary"] == "Placeholder assistant response."
    assert "not installed" in run_hook("effectiveness-learn", event)
    warning = run_hook("test-validator", event)
    assert "run the relevant tests" in warning and len(warning) <= 200
    assert not run_hook("test-validator", dict(event, stop_hook_active=True))
    transcript.unlink()


def test_failed_edits(event, tmp_path):
    source = Path(event["transcript_path"])
    event["transcript_path"] = str(source.with_stem(source.stem + "-failed"))
    tools = compat.load_session(event)["tool_uses"]
    assert [tool["tool_name"] for tool in tools] == ["Bash"]
    assert not run_hook("test-validator", event)
    run_hook("session-handoff", event)
    last = json.loads((tmp_path / ".claude/handoff.json").read_text())["last_session"]
    assert last["files_modified"] == []
    assert "0 file mods" in run_hook("knowledge-learn", event)
    assert "0 file mods" in run_hook("effectiveness-learn", event)
    run_hook("memory-learn", event)
    assert not (tmp_path / ".frood/memory/HISTORY.md").exists()


def test_retry_without_result_survives_prior_failure(event, tmp_path):
    source = Path(event["transcript_path"])
    failed = source.with_stem(source.stem + "-failed").read_text().splitlines()
    retry = failed[1].replace('"call_id":"b"', '"call_id":"retry"')
    if source.stem == "claude":
        retry = failed[0].replace('"id":"b"', '"id":"retry"')
    path = tmp_path / "retry.jsonl"
    path.write_text("\n".join([*failed, retry]))
    tools = compat.load_session(dict(event, transcript_path=str(path)))["tool_uses"]
    edits = [t["tool_input"]["file_path"] for t in tools if t["tool_name"] == "Edit"]
    assert [Path(name).name for name in edits] == ["missing.py"]


def test_explicit_inputs_win(event):
    for key in ("tool_uses", "messages", "tool_results"):
        supplied = {**event, key: []}
        assert compat.stop_event(supplied) == supplied


def test_direct_codex_calls(tmp_path):
    patch = "*** Begin Patch\n*** Update File: one.py\n*** Add File: two.py\n*** End Patch"
    calls = [
        {"type": "function_call", "name": "exec_command", "arguments": '{"cmd":"pytest"}'},
        {"type": "custom_tool_call", "name": "apply_patch", "input": patch, "call_id": "p"},
        {"type": "function_call", "name": "mcp__sample", "arguments": "{}"},
        {
            "type": "function_call",
            "name": "apply_patch",
            "arguments": '{"command":"*** Delete File: old.py"}',
        },
    ]
    records = [{"type": "response_item", "payload": call} for call in calls]
    item = {"id": "p", "type": "FileChange", "status": "completed", "changes": {"one.py": {}}}
    records.append({"type": "event_msg", "payload": {"type": "item_completed", "item": item}})
    path = tmp_path / "rollout.jsonl"
    path.write_text("broken\n" + "\n".join(map(json.dumps, records)))
    data = {"hook_event_name": "Stop", "cwd": str(tmp_path), "transcript_path": str(path)}
    tools = compat.load_session(data)["tool_uses"]
    assert [t["tool_name"] for t in tools] == ["Bash", "Edit", "Edit", "mcp__sample", "Edit"]
    assert tools[0]["tool_input"]["command"] == "pytest"
    assert [t["tool_input"]["file_path"] for t in tools if t["tool_name"] == "Edit"] == [
        str(tmp_path / name) for name in ("one.py", "two.py", "old.py")
    ]
    assert not run_hook("test-validator", data)


def test_unreadable_or_invalid(tmp_path):
    broken = tmp_path / "broken"
    broken.write_bytes(b"\xff\n{")
    for path in (tmp_path, tmp_path / "missing", broken):
        session = compat.load_session({"cwd": ".", "transcript_path": str(path)})
        assert session == {"project_dir": ".", "messages": [], "tool_uses": []}
