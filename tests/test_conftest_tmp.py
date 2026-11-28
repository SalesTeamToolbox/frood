"""Every pytest session runs under a private temp root (see conftest.py)."""

import os
import subprocess
import sys
import tempfile
import time

import pytest

CONFTEST_FILE = os.path.realpath(os.path.join(os.path.dirname(__file__), "conftest.py"))


@pytest.fixture
def conftest_mod(request):
    """The tests/conftest.py module pytest already loaded — never exec it again.

    Re-executing it (e.g. via importlib) would create a second nested
    frood-pytest-* root and rewrite TMPDIR / tempfile.tempdir mid-session.
    """
    for plugin in request.config.pluginmanager.get_plugins():
        if getattr(plugin, "__file__", None) and os.path.realpath(plugin.__file__) == CONFTEST_FILE:
            return plugin
    mod = sys.modules.get("conftest")
    if getattr(mod, "__file__", None) and os.path.realpath(mod.__file__) == CONFTEST_FILE:
        return mod
    raise AssertionError("pytest-loaded tests/conftest.py not found")


def test_session_tmpdir_is_private_run_root(tmp_path, conftest_mod):
    run_tmp = conftest_mod._RUN_TMP
    assert os.path.basename(run_tmp).startswith("frood-pytest-")
    assert tempfile.gettempdir() == run_tmp
    assert os.environ["TMPDIR"] == run_tmp
    assert str(tmp_path).startswith(run_tmp)


def test_only_one_session_root_exists(conftest_mod):
    """This session created exactly one frood-pytest-* root under its base."""
    base = conftest_mod._TMP_BASE
    roots = [e for e in os.listdir(base) if conftest_mod._SWEEP_RE.match(e)]
    assert roots == [os.path.basename(conftest_mod._RUN_TMP)]


def test_child_python_sees_same_tempdir(conftest_mod):
    out = subprocess.run(
        [sys.executable, "-c", "import tempfile; print(tempfile.gettempdir())"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip() == conftest_mod._RUN_TMP


def test_sweep_removes_only_old_matching_dirs(tmp_path, conftest_mod):
    base = str(tmp_path)
    old_match = tmp_path / "frood-pytest-aaaaaaaa"
    fresh_match = tmp_path / "frood-pytest-bbbbbbbb"
    old_keep = tmp_path / "other-old-dir"
    old_match.mkdir()
    fresh_match.mkdir()
    old_keep.mkdir()

    old = time.time() - 7 * 3600
    os.utime(old_match, (old, old))
    os.utime(old_keep, (old, old))
    conftest_mod._sweep(base)
    assert not old_match.exists()
    assert fresh_match.exists()
    assert old_keep.exists()
