"""Tests for pitfall area columns and the CLAUDE.md pitfall count.

Parses the pitfalls archive table and cross-checks rows 126-129 against the
PITFALL_AREAS union in .claude/hooks/context-loader.py. Also verifies
CLAUDE.md documents the corrected range (1-129).
"""

import importlib.util
import os

WORKTREE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _archive_areas():
    """Return {pitfall_number: area} for every numbered row in the archive."""
    path = os.path.join(WORKTREE_ROOT, ".claude/reference/pitfalls-archive.md")
    with open(path) as f:
        text = f.read()
    areas = {}
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped.startswith("|"):
            continue
        parts = [p.strip() for p in stripped.strip("|").split("|")]
        if len(parts) < 2:
            continue
        num = parts[0]
        if num.isdigit():
            areas[int(num)] = parts[1]
    return areas


def _pitfall_areas_values():
    """Union of all PITFALL_AREAS values from context-loader.py."""
    mod_path = os.path.join(WORKTREE_ROOT, ".claude/hooks/context-loader.py")
    spec = importlib.util.spec_from_file_location("context_loader", mod_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    values = set()
    for value_set in mod.PITFALL_AREAS.values():
        values.update(value_set)
    return values


def test_pitfall_rows_126_to_129():
    areas = _archive_areas()
    expected = {
        126: "Providers",
        127: "Providers",
        128: "Subprocess",
        129: "Tests",
    }
    for num, area in expected.items():
        assert num in areas, f"archive has no row {num}"
        assert areas[num] == area, f"row {num}: expected area {area!r}, got {areas[num]!r}"

    allowed = _pitfall_areas_values()
    for num in expected:
        assert areas[num] in allowed, (
            f"row {num} area {areas[num]!r} is not in the PITFALL_AREAS union"
        )


def test_claude_md_range():
    path = os.path.join(WORKTREE_ROOT, "CLAUDE.md")
    with open(path) as f:
        text = f.read()
    assert "(1-129)" in text, "CLAUDE.md should document pitfalls (1-129)"
    assert "1-124" not in text, "CLAUDE.md should no longer say pitfalls (1-124)"
