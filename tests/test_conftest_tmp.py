"""Every pytest session runs under a private temp root (see conftest.py)."""

import importlib.util
import os
import subprocess
import sys
import tempfile

_CONftest_PATH = os.path.join(os.path.dirname(__file__), "conftest.py")
_spec = importlib.util.spec_from_file_location("conftest_tmp_under_test", _CONftest_PATH)
conftest = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = conftest
_spec.loader.exec_module(conftest)


def test_session_tmpdir_is_private_run_root(tmp_path):
    run_tmp = conftest._RUN_TMP
    assert os.path.basename(run_tmp).startswith("frood-pytest-")
    assert tempfile.gettempdir() == run_tmp
    assert os.environ["TMPDIR"] == run_tmp
    assert str(tmp_path).startswith(run_tmp)


def test_child_python_sees_same_tempdir():
    out = subprocess.run(
        [sys.executable, "-c", "import tempfile; print(tempfile.gettempdir())"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip() == conftest._RUN_TMP


def test_sweep_removes_only_old_matching_dirs(tmp_path):
    base = str(tmp_path)
    old_match = tmp_path / "frood-pytest-aaaaaaaa"
    fresh_match = tmp_path / "frood-pytest-bbbbbbbb"
    old_keep = tmp_path / "other-old-dir"
    old_match.mkdir()
    fresh_match.mkdir()
    old_keep.mkdir()
    import time

    old = time.time() - 7 * 3600
    os.utime(old_match, (old, old))
    os.utime(old_keep, (old, old))
    conftest._sweep(base)
    assert not old_match.exists()
    assert fresh_match.exists()
    assert old_keep.exists()
