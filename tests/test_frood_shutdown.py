"""Tests for frood.py main() SIGTERM/SIGINT shutdown path.

Each test runs ``frood.main()`` in a subprocess driver (never signals the
pytest process). See the ticket mandate for the driver contract. The driver
reads ``FROOD_TEST_MODE`` to decide what its stub ``start()`` does:

* ``wait``     - prints a READY sentinel, then blocks on an Event until a
                 signal cancels it (rc 0, "Frood stopped (signal)").
* ``runtime_error`` - start() raises RuntimeError (rc 1, "Frood crashed").
* ``cancelled`` - start() raises asyncio.CancelledError with no stop signal
                  (rc 1, critical "Frood crashed" log).
"""

import os
import signal
import subprocess
import sys
import textwrap
import threading

import pytest

WORKTREE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

_DRIVER = textwrap.dedent("""
    import asyncio
    import os
    import sys

    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    sys.path.insert(0, "__WRK__")

    import frood

    frood._persist_env_keys_safely = lambda *a, **k: None
    frood._migrate_data_dir = lambda *a, **k: None

    _MODE = os.environ.get("FROOD_TEST_MODE", "wait")


    class StubFrood:
        def __init__(self, *args, **kwargs):
            pass

        async def start(self):
            if _MODE == "wait":
                print("READY", flush=True)
                await asyncio.Event().wait()
            elif _MODE == "runtime_error":
                raise RuntimeError("boom")
            elif _MODE == "cancelled":
                raise asyncio.CancelledError()

        async def shutdown(self):
            current = asyncio.current_task()
            loop = asyncio.get_running_loop()
            for task in asyncio.all_tasks(loop):
                if task is not current:
                    task.cancel()


    frood.Frood = StubFrood

    sys.argv = ["frood.py", "--no-dashboard"]
    frood.main()
""")


def _make_driver(tmp_path):
    driver = tmp_path / "driver.py"
    driver.write_text(_DRIVER.replace("__WRK__", WORKTREE_ROOT))
    return str(driver)


def _run_driver(tmp_path, sig=None, mode="wait"):
    driver = _make_driver(tmp_path)
    env = dict(os.environ)
    env["FROOD_TEST_MODE"] = mode
    proc = subprocess.Popen(
        [sys.executable, driver],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )

    stdout_lines: list[str] = []
    stderr_lines: list[str] = []
    ready_event = threading.Event()

    def _read_stream(stream, sink):
        for line in stream:
            sink.append(line)
            if "READY" in line:
                ready_event.set()

    stdout_reader = threading.Thread(
        target=_read_stream, args=(proc.stdout, stdout_lines), daemon=True
    )
    stderr_reader = threading.Thread(
        target=_read_stream, args=(proc.stderr, stderr_lines), daemon=True
    )
    stdout_reader.start()
    stderr_reader.start()

    try:
        if sig is not None:
            # Wait for the READY sentinel on stdout before signalling.
            # Bounded wait: never block forever on a driver that hangs before
            # printing READY; reap the driver in `finally` either way.
            if not ready_event.wait(timeout=30):
                raise AssertionError("driver never printed READY sentinel")
            proc.send_signal(sig)
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        raise AssertionError("driver did not exit after signal")
    finally:
        # Reap the driver process on every exit path; never leave it behind.
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)
        stdout_reader.join(timeout=10)
        stderr_reader.join(timeout=10)

    out = "".join(stdout_lines)
    err = "".join(stderr_lines)
    return proc.returncode, out, err


@pytest.mark.skipif(sys.platform == "win32", reason="signals not supported on win32")
def test_shutdown_sigterm(tmp_path):
    rc, out, err = _run_driver(tmp_path, signal.SIGTERM, "wait")
    assert rc == 0, f"expected rc 0, got {rc}: {err}"
    assert "Frood stopped (signal)" in out, out
    assert "Traceback" not in out and "Traceback" not in err, (out, err)


@pytest.mark.skipif(sys.platform == "win32", reason="signals not supported on win32")
def test_shutdown_sigint(tmp_path):
    rc, out, err = _run_driver(tmp_path, signal.SIGINT, "wait")
    assert rc == 0, f"expected rc 0, got {rc}: {err}"
    assert "Frood stopped (signal)" in out, out
    assert "Traceback" not in out and "Traceback" not in err, (out, err)


@pytest.mark.skipif(sys.platform == "win32", reason="signals not supported on win32")
def test_shutdown_start_raises(tmp_path):
    # stub start() raises RuntimeError => rc 1, "Frood crashed"
    rc, out, err = _run_driver(tmp_path, sig=None, mode="runtime_error")
    assert rc == 1, f"expected rc 1, got {rc}: {err}"
    assert "Frood crashed" in out or "Frood crashed" in err, (out, err)


@pytest.mark.skipif(sys.platform == "win32", reason="signals not supported on win32")
def test_shutdown_cancelled_no_signal(tmp_path):
    # stub start() raises asyncio.CancelledError with no stop signal => rc 1
    rc, out, err = _run_driver(tmp_path, sig=None, mode="cancelled")
    assert rc == 1, f"expected rc 1, got {rc}: {err}"
    assert "Frood crashed" in out or "Frood crashed" in err, (out, err)
