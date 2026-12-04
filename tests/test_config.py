"""
Tests for the security scan interval clamp.

Settings.get_security_scan_interval_seconds clamps to [1 h, 7 d] and warns on
logger ``frood.config`` on every out-of-range call; ScheduledSecurityScanner
__init__ clamps silently as defence for direct callers.
"""

import logging

import pytest

from core.config import settings
from core.security_scanner import ScheduledSecurityScanner


def _config_warnings(caplog):
    return [
        r.getMessage()
        for r in caplog.records
        if r.name == "frood.config" and r.levelname == "WARNING"
    ]


@pytest.mark.parametrize(
    "raw,expected,warns",
    [
        # Below the 1 h floor -> clamped up, one warning.
        ("0", 3600.0, 1),
        ("-5h", 3600.0, 1),
        ("10s", 3600.0, 1),
        ("8", 3600.0, 1),
        # Above the 7 d ceiling -> clamped down, one warning.
        ("30d", 604800.0, 1),
        # Unparseable / non-finite -> 8 h default, one warning.
        ("junk", 28800.0, 1),
        ("nan", 28800.0, 1),
        ("inf", 28800.0, 1),
        ("infh", 28800.0, 1),
        ("1e400", 28800.0, 1),
        # In range -> silent, returned as-is.
        ("8h", 28800.0, 0),
        ("8H", 28800.0, 0),
        (" 8h ", 28800.0, 0),
        ("", 28800.0, 0),
        ("1h", 3600.0, 0),
        ("2d", 172800.0, 0),
        ("7d", 604800.0, 0),
    ],
)
def test_get_security_scan_interval_seconds(raw, expected, warns, caplog):
    caplog.set_level(logging.WARNING, logger="frood.config")
    orig = settings.security_scan_interval
    object.__setattr__(settings, "security_scan_interval", raw)
    try:
        got = settings.get_security_scan_interval_seconds()
    finally:
        object.__setattr__(settings, "security_scan_interval", orig)
    assert got == expected
    warns_actual = _config_warnings(caplog)
    assert len(warns_actual) == warns, warns_actual
    if warns:
        assert warns_actual[0] == (
            f"SECURITY_SCAN_INTERVAL={raw!r} out of range; using {int(expected)}s"
        )


def test_scanner_constructor_interval_clamp():
    """__init__ clamps the interval to [1 h, 7 d] silently (defence for direct callers)."""
    assert ScheduledSecurityScanner(workspace_path="/tmp/wt", interval_seconds=0)._interval == 3600
    assert (
        ScheduledSecurityScanner(workspace_path="/tmp/wt", interval_seconds=float("nan"))._interval
        == 28800.0
    )
    assert (
        ScheduledSecurityScanner(workspace_path="/tmp/wt", interval_seconds=86400.0)._interval
        == 86400.0
    )
    assert (
        ScheduledSecurityScanner(workspace_path="/tmp/wt", interval_seconds=-1e9)._interval == 3600
    )
    assert ScheduledSecurityScanner(workspace_path="/tmp/wt")._interval == 28800.0
