"""Tests for advanced tools: python_exec, security_analyzer."""

import os
import tempfile

import pytest


# ---------------------------------------------------------------------------
# SecurityAnalyzerTool
# ---------------------------------------------------------------------------
class TestSecurityAnalyzerTool:
    """Tests for security risk analysis."""

    def setup_method(self):
        self.tmpdir = tempfile.mkdtemp()
        from tools.security_analyzer import SecurityAnalyzerTool

        self.tool = SecurityAnalyzerTool(self.tmpdir)

    def test_tool_metadata(self):
        assert self.tool.name == "security_analyze"

    @pytest.mark.asyncio
    async def test_scan_clean_code(self):
        result = await self.tool.execute(
            action="scan_code",
            code="def hello():\n    return 'world'\n",
        )
        assert result.success is True
        assert "CLEAN" in result.output

    @pytest.mark.asyncio
    async def test_scan_eval(self):
        result = await self.tool.execute(
            action="scan_code",
            code="result = eval(user_input)\n",
        )
        assert result.success is False
        assert "CRITICAL" in result.output

    @pytest.mark.asyncio
    async def test_scan_hardcoded_secret(self):
        result = await self.tool.execute(
            action="scan_code",
            code='SECRET = "my_api_key_12345"\n',
        )
        assert "SECRET" in result.output or "secret" in result.output.lower()

    @pytest.mark.asyncio
    async def test_scan_command_safe(self):
        result = await self.tool.execute(
            action="scan_command",
            command="git status",
        )
        assert result.success is True
        assert "CLEAN" in result.output

    @pytest.mark.asyncio
    async def test_scan_command_dangerous(self):
        result = await self.tool.execute(
            action="scan_command",
            command="rm -rf /",
        )
        assert result.success is False
        assert "CRITICAL" in result.output

    @pytest.mark.asyncio
    async def test_scan_file(self):
        filepath = os.path.join(self.tmpdir, "safe.py")
        with open(filepath, "w") as f:
            f.write("x = 1 + 2\nprint(x)\n")
        result = await self.tool.execute(action="scan_file", path="safe.py")
        assert result.success is True


# ---------------------------------------------------------------------------
# PythonExecTool
# ---------------------------------------------------------------------------
class TestPythonExecTool:
    """Tests for sandboxed Python execution."""

    def setup_method(self):
        self.tmpdir = tempfile.mkdtemp()
        from tools.python_exec import PythonExecTool

        self.tool = PythonExecTool(self.tmpdir)

    def test_tool_metadata(self):
        assert self.tool.name == "python_exec"

    @pytest.mark.asyncio
    async def test_simple_execution(self):
        result = await self.tool.execute(code="print('hello world')")
        assert result.success is True
        assert "hello world" in result.output

    @pytest.mark.asyncio
    async def test_math(self):
        result = await self.tool.execute(code="print(2 ** 10)")
        assert result.success is True
        assert "1024" in result.output

    @pytest.mark.asyncio
    async def test_syntax_error(self):
        result = await self.tool.execute(code="def broken(\n")
        assert result.success is False

    @pytest.mark.asyncio
    async def test_empty_code(self):
        result = await self.tool.execute(code="")
        assert result.success is False

    @pytest.mark.asyncio
    async def test_multiline(self):
        code = "for i in range(3):\n    print(f'item {i}')"
        result = await self.tool.execute(code=code)
        assert result.success is True
        assert "item 0" in result.output
        assert "item 2" in result.output
