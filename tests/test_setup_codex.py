"""Project-local Codex setup. Never launch Codex or run the installer."""

import json
import shlex
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest

from scripts import setup_helpers as setup

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def project(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("CODEX_HOME", str(home / ".codex"))
    path = tmp_path / """owner's "test" \\ project"""
    directory = path / ".claude" / "hooks"
    directory.mkdir(parents=True)
    for script in (ROOT / ".claude/hooks").glob("*.py"):
        shutil.copyfile(script, directory / script.name)
    return path


def run_config(project, *, check=True):
    return subprocess.run(
        [
            sys.executable,
            "-B",
            str(ROOT / "scripts/setup_helpers.py"),
            "codex-config",
            str(project),
        ],
        cwd=project,
        capture_output=True,
        text=True,
        check=check,
        timeout=15,
    )


def test_local_config_and_rerun(project, tmp_path):
    def snapshot():
        return {p: p.read_bytes() if p.is_file() else None for p in tmp_path.rglob("*")}

    before = snapshot()
    run_config(project)
    directory = project / ".codex"
    config = directory / "config.toml"
    after = snapshot()
    assert after == {
        **before,
        **{p: after[p] for p in (directory, config, directory / "hooks.json")},
    }
    server = tomllib.loads(config.read_text())["mcp_servers"]["frood"]
    assert server == {
        "command": str(project / ".venv/bin/python"),
        "args": [str(project / "mcp_server.py")],
        "cwd": str(project),
        "env": {
            "FROOD_WORKSPACE": str(project),
            "REDIS_URL": "redis://localhost:6379/0",
            "QDRANT_URL": "http://localhost:6333",
        },
        "tools": {
            tool: {"approval_mode": "approve"}
            for tool in ("frood_memory", "frood_context", "frood_knowledge")
        },
    }
    run_config(project)
    assert snapshot() == after


def test_toml_escapes():
    value = '"\\\0\n\t\r\x1f\x7f☃'
    assert tomllib.loads("value = " + setup._toml_str(value))["value"] == value


def test_replace_only_owned_tables(project):
    config = project / ".codex/config.toml"
    config.parent.mkdir()
    first = b'# my config\r\nnote = """\r\n[mcp_servers.frood]\r\n"""\r\n'
    other = b'[mcp_servers.frood_extra]  # user\r\ncommand = "keep"  \r\n'
    config.write_bytes(
        first
        + b'[mcp_servers.frood]\ncommand = "/bin/sh"\n# owned\n'
        + other
        + b'[mcp_servers."frood".env]\nOLD = "value"\n'
    )
    run_config(project)
    assert config.read_bytes().startswith(first + other)
    server = tomllib.loads(config.read_text())["mcp_servers"]["frood"]
    assert server["command"] == str(project / ".venv/bin/python")
    assert "OLD" not in server["env"]
    assert len(server["tools"]) == 3


def test_invalid_toml(project):
    config = project / ".codex/config.toml"
    config.parent.mkdir()
    config.write_bytes(b"[broken\r\n")
    result = run_config(project, check=False)
    assert result.returncode == 1
    assert f"codex-config: {config} is not valid TOML; left unchanged" in result.stderr
    assert config.read_bytes() == b"[broken\r\n"
    assert not (config.parent / "hooks.json").exists()


def test_hook_metadata_and_allowlist(project):
    directory = project / ".claude/hooks"
    declared = {p.name for p in directory.glob("*.py") if setup.read_hook_metadata(str(p))}
    assert set(setup.CODEX_HOOKS) == declared - {"credential-sync.py"}
    (directory / "new.py").write_text("# hook_event: Stop\n")
    run_config(project)
    hooks = json.loads((project / ".codex/hooks.json").read_text())["hooks"]
    actual = []
    for event, groups in hooks.items():
        for group in groups:
            for item in group["hooks"]:
                assert item["type"] == "command"
                cd, root, op, python, script = shlex.split(item["command"])
                assert (cd, root, op, python) == (
                    "cd",
                    str(project),
                    "&&",
                    str(project / ".venv/bin/python"),
                )
                actual.append((event, group.get("matcher"), item["timeout"], script))
    expected = []
    for name in setup.CODEX_HOOKS:
        for reg in setup.read_hook_metadata(str(directory / name)):
            for event in reg["event"].split("|"):
                expected.append((event, reg["matcher"], reg["timeout"], f".claude/hooks/{name}"))
    assert sorted(actual, key=str) == sorted(expected, key=str)
    assert sorted(e for e, _, _, s in actual if s.endswith("/memory-repair.py")) == [
        "PostCompact",
        "Stop",
    ]


def test_import_cleanup_preserves_mixed_group(project):
    path = project / ".codex/hooks.json"
    path.parent.mkdir()
    users = [
        {"type": "command", "command": "python my-memory-recall.py", "timeout": 8},
        {"type": "command", "command": "python /opt/custom.claude/hooks/my.py"},
        {"type": "command", "command": "python 'my tools.codex/hooks/my.py'"},
    ]
    entries = users + [
        {"type": "command", "command": f"python {script}"}
        for script in (
            ".codex/hooks/x.py",
            ".claude/hooks/old.py",
            "'/old path/credential-sync.py'",
            "/old/credential-sync.py; echo done",
            "'/old path/credential-sync.py'&&echo done",
            "/old/credential-sync.py|cat",
            "/old/credential-sync.py>/dev/null",
            "'/old path/.codex/hooks/import.py'",
        )
    ]
    group = {"matcher": "custom", "hooks": entries}
    path.write_text(json.dumps({"hooks": {"SessionStart": [group]}, "extra": True}))
    run_config(project)
    result = json.loads(path.read_text())
    assert result["extra"] is True
    assert result["hooks"]["SessionStart"] == [{"matcher": "custom", "hooks": users}]
    run_config(project)
    assert json.loads(path.read_text()) == result


def test_refuse_linked_directory(project, tmp_path):
    target = tmp_path / "home/.codex"
    target.mkdir()
    (project / ".codex").symlink_to(target, target_is_directory=True)
    assert run_config(project, check=False).returncode == 1
    assert not list(target.iterdir())


def test_gitignore(project):
    shutil.copyfile(ROOT / ".gitignore", project / ".gitignore")
    subprocess.run(["git", "init", "-q"], cwd=project, check=True, timeout=10)
    paths = [".codex/config.toml", ".agents/skills/x"]
    result = subprocess.run(
        ["git", "check-ignore", *paths],
        cwd=project,
        check=True,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert result.stdout.splitlines() == paths


def test_setup_script():
    subprocess.run(["bash", "-n", "setup.sh"], cwd=ROOT, check=True, timeout=10)
    script = (ROOT / "setup.sh").read_text()
    call = '$PYTHON_CMD scripts/setup_helpers.py codex-config "$PROJECT_DIR" || warn'
    assert (
        script.index('info "MCP configuration complete"')
        < script.index(call)
        < script.index("$PYTHON_CMD scripts/setup_helpers.py register-hooks")
    )
