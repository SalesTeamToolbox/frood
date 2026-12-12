"""Tests for persona tool."""

import pytest

from tools.persona_tool import BUILTIN_PERSONAS, PersonaTool

# =============================================================================
# Persona Tool Tests
# =============================================================================


class TestPersonaTool:
    """Test PersonaTool actions and built-in personas."""

    @pytest.fixture
    def tool(self):
        return PersonaTool()

    @pytest.mark.asyncio
    async def test_list(self, tool):
        result = await tool.execute(action="list")
        assert result.success
        assert "startup-founder" in result.output
        assert "enterprise-buyer" in result.output
        assert "developer" in result.output
        assert "marketing-manager" in result.output

    @pytest.mark.asyncio
    async def test_show(self, tool):
        result = await tool.execute(action="show", name="developer")
        assert result.success
        assert "Software Developer" in result.output
        assert "Goals" in result.output
        assert "Pain Points" in result.output
        assert "Preferred Tone" in result.output

    @pytest.mark.asyncio
    async def test_show_not_found(self, tool):
        result = await tool.execute(action="show", name="nonexistent")
        assert not result.success
        assert "not found" in result.error

    @pytest.mark.asyncio
    async def test_create(self, tool):
        result = await tool.execute(
            action="create",
            name="small-biz-owner",
            title="Small Business Owner",
            demographics="Age 30-55, non-technical",
            goals=["Grow revenue", "Save time"],
            pain_points=["Limited budget", "Wearing many hats"],
            preferred_tone="Simple, practical, no jargon",
        )
        assert result.success
        assert "small-biz-owner" in result.output

        # Verify it shows up in list
        list_result = await tool.execute(action="list")
        assert "small-biz-owner" in list_result.output

    @pytest.mark.asyncio
    async def test_create_requires_name(self, tool):
        result = await tool.execute(action="create", title="Test")
        assert not result.success
        assert "name is required" in result.error

    @pytest.mark.asyncio
    async def test_create_requires_title(self, tool):
        result = await tool.execute(action="create", name="test")
        assert not result.success
        assert "title is required" in result.error

    @pytest.mark.asyncio
    async def test_delete_custom(self, tool):
        await tool.execute(action="create", name="temp-persona", title="Temporary")
        result = await tool.execute(action="delete", name="temp-persona")
        assert result.success
        assert "deleted" in result.output

    @pytest.mark.asyncio
    async def test_delete_builtin_fails(self, tool):
        result = await tool.execute(action="delete", name="developer")
        assert not result.success
        assert "Cannot delete built-in" in result.error

    @pytest.mark.asyncio
    async def test_apply(self, tool):
        result = await tool.execute(
            action="apply",
            name="startup-founder",
            task_context="Writing a landing page for our SaaS product",
        )
        assert result.success
        assert "Startup Founder" in result.output
        assert "Tone:" in result.output
        assert "goals" in result.output.lower()
        assert "pain points" in result.output.lower()

    @pytest.mark.asyncio
    async def test_apply_not_found(self, tool):
        result = await tool.execute(action="apply", name="nonexistent")
        assert not result.success
        assert "not found" in result.error

    def test_builtin_personas_structure(self):
        """Verify all built-in personas have required fields."""
        required_fields = {
            "name",
            "title",
            "demographics",
            "goals",
            "pain_points",
            "preferred_tone",
        }
        for name, persona in BUILTIN_PERSONAS.items():
            for field in required_fields:
                assert field in persona, f"Persona '{name}' missing field '{field}'"
            assert len(persona["goals"]) >= 2, f"Persona '{name}' needs at least 2 goals"
            assert len(persona["pain_points"]) >= 2, (
                f"Persona '{name}' needs at least 2 pain points"
            )
