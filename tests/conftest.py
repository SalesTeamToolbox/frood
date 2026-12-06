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

# Hermetic test environment: the provider credentials and base URLs that
# core.config.Settings.from_env() reads are purged from os.environ *before* the
# core/tools imports below build the `settings` singleton (core/config.py:954),
# so no test inherits a real API key or base URL from the surrounding shell
# (board gates / make check run the scrubbed wrapper, but pytest invoked
# directly still sees the real env). Tests that need a key set their own fake
# via monkeypatch.setenv inside the test; the autouse fixture below re-scrubs
# at every test start as a safety net. FROOD_GATEWAY_TOKEN and other *_TOKEN/*
# *_SECRET vars stay untouched (out of scope unless a test proves a leak).
_PROVIDER_BASE_URL_VARS = (
    "ZEN_BASE_URL",
    "OPENAI_BASE_URL",
    "LLM_PROXY_BASE_URL",
    "GATEWAY_GO_BASE_URL",
    "GATEWAY_ZEN_BASE_URL",
    "GATEWAY_NVIDIA_BASE_URL",
    "ANTHROPIC_BASE_URL",
)


def _provider_env_names(environ):
    """Every provider env name Settings.from_env() reads: all names ending
    `_API_KEY` plus the explicit base-URL list above (re-derive with
    `grep -rhn '_BASE_URL' core dashboard providers tools`; add any other
    read)."""
    return [name for name in environ if name.endswith("_API_KEY")] + [
        name for name in _PROVIDER_BASE_URL_VARS if name in environ
    ]


# Pop once at import, before `from core...`/`from tools...`, so the settings
# singleton never sees a real key even for tests that never set one.
for _name in _provider_env_names(os.environ):
    os.environ.pop(_name, None)


@pytest.fixture(autouse=True)
def _hermetic_provider_env(monkeypatch):
    """Del env every provider name present at test start, so a test cannot
    inherit a leaked key from the shell and so a test that touches os.environ
    directly cannot bleed a key into the next test. A test's own
    monkeypatch.setenv runs after this fixture and still works."""
    for _name in _provider_env_names(os.environ):
        monkeypatch.delenv(_name, raising=False)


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
