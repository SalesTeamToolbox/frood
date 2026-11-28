"""Shared test fixtures for Frood test suite.

Provides reusable fixtures for sandbox, command filter, tool registry,
and mock tools — eliminating duplication across test files.
"""

import atexit
import os
import re
import shutil
import tempfile
import time

import pytest

from core.command_filter import CommandFilter
from core.sandbox import WorkspaceSandbox
from tools.base import Tool, ToolResult
from tools.registry import ToolRegistry

# 2026-11-28: /tmp (tmpfs) ran out of inodes from ~35k stale pytest
# tmpXXXXXXXX dirs. Every pytest session now gets a private temp root
# (_RUN_TMP) via TMPDIR/tempfile.tempdir, removed at exit; roots left by
# killed runs older than 6 h are swept at the next start.
_SWEEP_AGE_S = 6 * 3600
_SWEEP_RE = re.compile(r"^frood-pytest-[A-Za-z0-9_]{8}$")


def _sweep(base, now=None):
    """Remove stale frood-pytest-* session roots older than 6 h. Errors ignored."""
    now = time.time() if now is None else now
    try:
        entries = os.listdir(base)
    except OSError:
        return
    for entry in entries:
        if not _SWEEP_RE.match(entry):
            continue
        p = os.path.join(base, entry)
        try:
            if now - os.stat(p).st_mtime > _SWEEP_AGE_S:
                shutil.rmtree(p, ignore_errors=True)
        except OSError:
            continue


_TMP_BASE = tempfile.gettempdir()
_sweep(_TMP_BASE)
_RUN_TMP = tempfile.mkdtemp(prefix="frood-pytest-", dir=_TMP_BASE)
os.environ["TMPDIR"] = _RUN_TMP
tempfile.tempdir = _RUN_TMP
atexit.register(shutil.rmtree, _RUN_TMP, True)


@pytest.fixture
def tmp_workspace(tmp_path):
    """Provide an isolated workspace directory."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return workspace


@pytest.fixture
def sandbox(tmp_workspace):
    """Provide a WorkspaceSandbox rooted at a temp directory."""
    return WorkspaceSandbox(str(tmp_workspace), enabled=True)


@pytest.fixture
def disabled_sandbox(tmp_workspace):
    """Provide a disabled sandbox for tests that need unrestricted access."""
    return WorkspaceSandbox(str(tmp_workspace), enabled=False)


@pytest.fixture
def command_filter():
    """Provide a default CommandFilter (deny-list mode)."""
    return CommandFilter()


@pytest.fixture
def tool_registry():
    """Provide an empty ToolRegistry."""
    return ToolRegistry()


class _MockTool(Tool):
    """A configurable mock tool for testing."""

    def __init__(self, tool_name="mock_tool", tool_description="Mock tool for testing"):
        self._name = tool_name
        self._description = tool_description

    @property
    def name(self) -> str:
        return self._name

    @property
    def description(self) -> str:
        return self._description

    @property
    def parameters(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "input": {"type": "string", "description": "Input to process"},
            },
        }

    async def execute(self, input: str = "", **kwargs) -> ToolResult:
        return ToolResult(output=f"Processed: {input}")


@pytest.fixture
def mock_tool():
    """Provide a MockTool instance for registry and execution tests."""
    return _MockTool()


@pytest.fixture
def mock_tool_factory():
    """Provide a factory for creating mock tools with custom names."""

    def _create(name="mock_tool", description="Mock tool for testing"):
        return _MockTool(tool_name=name, tool_description=description)

    return _create


@pytest.fixture
def populated_registry(tool_registry, mock_tool):
    """Provide a ToolRegistry with a mock tool already registered."""
    tool_registry.register(mock_tool)
    return tool_registry
