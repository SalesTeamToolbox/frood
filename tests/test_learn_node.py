"""Node unit tests for bin/learn/*.mjs (M1a: cc.mjs, util.mjs).

Runs `node --test bin/learn/` from the repo root and asserts exit 0, printing
stdout/stderr on failure. Skipped when `node` is not on PATH.
"""

import shutil
import subprocess

import pytest

REPO = __import__("pathlib").Path(__file__).resolve().parent.parent

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node not on PATH")


def test_learn_node_tests_pass():
    """bin/learn/*.test.mjs must all pass under `node --test`."""
    # Node 26 on this box: a bare directory may not pick up *.test.mjs, so pass
    # the glob explicitly.
    result = subprocess.run(
        ["node", "--test", "bin/learn/*.test.mjs"],
        capture_output=True,
        text=True,
        cwd=str(REPO),
        timeout=300,
    )
    if result.returncode != 0:
        print("STDOUT:\n", result.stdout)
        print("STDERR:\n", result.stderr)
    assert result.returncode == 0, "node --test bin/learn/*.test.mjs failed"
