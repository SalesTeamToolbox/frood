"""
tests/test_train_marker.py — the train's own pinned test for ticket train-cap-running.

Drives `bash ops/train.sh` against temp git-repo fixtures (the same pattern as
tests/test_train_node_tests.py, copied so this file stays self-contained) and
covers the train-marker lifecycle (ops/train.sh marker block, EGM A-E):

- the marker exists while the gate runs and is gone after exit 0
- the marker is gone after a failing gate (exit 1), a lint failure (exit 2)
  and a no-tests refusal (exit 1)
- SIGTERM mid-gate exits 143 and removes the marker
- the marker lifecycle works with no lock library, FROOD_SUITE_LOCK_HELD=1
  and SUITE_LOCK=0
- from a worktree, the marker lands under the MAIN checkout
- a live same-ticket marker refuses with exit 4 and is left untouched;
  a stale same-ticket marker is replaced and the run proceeds

Every subprocess run is bounded by `timeout=`. No test leaves a process
behind: children this file starts are killed by pid (never pkill/killall).
"""

import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

FIXTURE_TRAIN_SH = Path(__file__).resolve().parents[1] / "ops" / "train.sh"
FIXTURE_LOCK_LIB = (
    FIXTURE_TRAIN_SH.parents[1] / "orchestrator" / "ops" / "workstation" / "suite-lock.sh"
)

PASS_PY = "def test_passes():\n    assert True\n"
SLOW_PASS_PY = "import time\n\ndef test_slow_pass():\n    time.sleep(3)\n"
SLOW_FAIL_PY = "import time\n\ndef test_slow_fail():\n    time.sleep(2)\n    assert False\n"
SLEEP_PY = "import time\n\ndef test_sleeps():\n    time.sleep(30)\n"


def _write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)


def _git(repo: Path, *args, **kwargs):
    kwargs.setdefault("cwd", repo)
    kwargs.setdefault("capture_output", True)
    kwargs.setdefault("text", True)
    kwargs.setdefault("check", True)
    return subprocess.run(["git", *args], **kwargs)


def make_stub_ruff(bin_dir: Path, exit_code: int = 0) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    stub = bin_dir / "ruff"
    stub.write_text(f"#!/bin/bash\nexit {exit_code}\n")
    stub.chmod(0o755)
    return stub


def make_fixture(
    tmp_path: Path, ticket: str, tracked_files=None, untracked_files=None, copy_lock_lib=False
):
    tracked_files = tracked_files or {}
    untracked_files = untracked_files or {}
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "t@t")
    _git(repo, "config", "user.name", "t")
    (repo / "ops").mkdir()
    shutil.copy(FIXTURE_TRAIN_SH, repo / "ops" / "train.sh")
    (repo / "ops" / "train.sh").chmod(0o755)
    shutil.copy(FIXTURE_TRAIN_SH.parent / "gate-check.sh", repo / "ops" / "gate-check.sh")
    (repo / "ops" / "gate-check.sh").chmod(0o755)
    if copy_lock_lib:
        dest = repo / "orchestrator" / "ops" / "workstation" / "suite-lock.sh"
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(FIXTURE_LOCK_LIB, dest)
    for rel, content in tracked_files.items():
        _write(repo / rel, content)
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "fixture")
    for rel, content in untracked_files.items():
        _write(repo / rel, content)
    return repo


def _train_env(repo: Path, bin_dir: Path, reports_root: Path, env_extra=None) -> dict:
    env = os.environ.copy()
    env.pop("FROOD_SUITE_LOCK_HELD", None)
    env.pop("SUITE_LOCK", None)
    env["PATH"] = str(bin_dir) + os.pathsep + env["PATH"]
    env["FROOD_REPORTS_ROOT"] = str(reports_root)
    env["SUITE_LOCK_ROOT"] = str(repo.parent / "slroot")
    if env_extra:
        env.update(env_extra)
    return env


def run_train(repo: Path, ticket: str, bin_dir: Path, reports_root: Path, env_extra=None):
    return subprocess.run(
        ["bash", "ops/train.sh", ticket],
        cwd=repo,
        env=_train_env(repo, bin_dir, reports_root, env_extra),
        capture_output=True,
        text=True,
        timeout=120,
    )


def popen_train(repo: Path, ticket: str, bin_dir: Path, reports_root: Path, env_extra=None):
    """Start train.sh in the background; the caller owns the Popen (wait/kill)."""
    return subprocess.Popen(
        ["bash", "ops/train.sh", ticket],
        cwd=repo,
        env=_train_env(repo, bin_dir, reports_root, env_extra),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def marker_path(main_repo: Path, ticket: str) -> Path:
    return main_repo / ".opencode" / "board" / "trains" / f"{ticket}.json"


def real_home() -> str:
    """The account's home from the passwd database (not $HOME)."""
    try:
        import pwd

        return pwd.getpwuid(os.getuid()).pw_dir
    except Exception:  # pragma: no cover - no passwd entry (unusual containers)
        return os.path.expanduser("~")


def wait_for(path: Path, timeout: float = 20.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            return True
        time.sleep(0.1)
    return False


def proc_starttime(pid: int):
    """Field 22 of /proc/<pid>/stat, or None (mirrors the dispatch reader)."""
    try:
        with open(f"/proc/{pid}/stat") as fh:
            data = fh.read()
        rest = data[data.rindex(")") + 1 :].split()
        if not rest or len(rest[0]) != 1 or not rest[0].isalpha():
            return None
        return int(rest[19])
    except Exception:
        return None


def write_marker(main_repo: Path, ticket: str, pid: int, starttime) -> Path:
    m = marker_path(main_repo, ticket)
    m.parent.mkdir(parents=True, exist_ok=True)
    m.write_text(
        json.dumps(
            {
                "ticket": ticket,
                "pid": pid,
                "starttime": starttime,
                "started": "2026-11-28T00:00:00Z",
                "host": "test",
            }
        )
        + "\n"
    )
    return m


class TestMarkerPass:
    def test_marker_present_during_pass_and_gone_after(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": SLOW_PASS_PY},
            copy_lock_lib=True,
        )
        marker = marker_path(repo, ticket)
        proc = popen_train(repo, ticket, bin_dir, reports_root)
        try:
            assert wait_for(marker), "marker never appeared while the gate ran"
            data = json.loads(marker.read_text())
            assert data["ticket"] == ticket
            assert data["pid"] == proc.pid, "the marker must carry this run's pid"
            assert data["starttime"] == proc_starttime(proc.pid)
            assert "started" in data and "host" in data
            rc = proc.wait(timeout=60)
            _, err = proc.communicate(timeout=10)
            assert rc == 0, err
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=30)
        assert not marker.exists(), "marker left behind after exit 0"

    def test_marker_gone_after_failing_gate(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": SLOW_FAIL_PY},
            copy_lock_lib=True,
        )
        marker = marker_path(repo, ticket)
        proc = popen_train(repo, ticket, bin_dir, reports_root)
        try:
            assert wait_for(marker), "marker never appeared while the gate ran"
            rc = proc.wait(timeout=60)
            _, err = proc.communicate(timeout=10)
            assert rc == 1, err
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=30)
        assert not marker.exists(), "marker left behind after exit 1"

    def test_marker_gone_after_lint_failure(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir, exit_code=1)  # lint failure
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": PASS_PY},
            copy_lock_lib=True,
        )
        res = run_train(repo, ticket, bin_dir, reports_root)
        assert res.returncode == 2, res.stderr
        assert not marker_path(repo, ticket).exists(), "marker left behind after exit 2"

    def test_marker_gone_after_no_tests(self, tmp_path):
        ticket = "ghost-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(tmp_path, ticket, copy_lock_lib=True)
        res = run_train(repo, ticket, bin_dir, reports_root)
        assert res.returncode == 1, res.stderr
        assert not marker_path(repo, ticket).exists(), "marker left behind after exit 1"


class TestMarkerSignals:
    def test_sigterm_while_test_runs_exits_143_and_removes_marker(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": SLEEP_PY},
            copy_lock_lib=True,
        )
        marker = marker_path(repo, ticket)
        proc = popen_train(repo, ticket, bin_dir, reports_root)
        try:
            assert wait_for(marker), "marker never appeared while the gate ran"
            assert proc_starttime(proc.pid) is not None
            proc.terminate()  # SIGTERM to the one bash pid this test started
            rc = proc.wait(timeout=30)
            proc.communicate(timeout=10)
            assert rc == 143, f"expected exit 143, got {rc}"
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=30)
        assert not marker.exists(), "marker left behind after SIGTERM"


class TestMarkerLockModes:
    """The marker lifecycle must not depend on the lock library."""

    def test_no_lock_lib_marker_lifecycle(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        fake_home = tmp_path / "home"
        fake_home.mkdir()
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": PASS_PY},
            copy_lock_lib=False,
        )
        res = run_train(repo, ticket, bin_dir, reports_root, env_extra={"HOME": str(fake_home)})
        assert res.returncode == 0, res.stderr
        assert "suite-lock.sh not found" in res.stderr
        assert not marker_path(repo, ticket).exists()

    def test_pytest_child_runs_with_the_accounts_real_home(self, tmp_path):
        """A redirected HOME must not hide pytest from the test gate.

        The system interpreter resolves the user site-packages (where pytest is
        installed) from $HOME, so a train run with a temporary HOME would fail with
        "No module named pytest". The pytest child therefore runs with the account's
        real home, taken from the passwd database. The probe file lives in the temp
        dir and is named by its own env var — never under $HOME, so nothing is written
        into the real home.
        """
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        fake_home = tmp_path / "home"
        fake_home.mkdir()
        probe = tmp_path / "seen-home.txt"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={
                "tests/test_marker-ticket.py": (
                    "import os\n"
                    "\n"
                    "def test_passes():\n"
                    "    assert True\n"
                    "\n"
                    "def test_records_home():\n"
                    "    path = os.environ['TRAIN_HOME_PROBE']\n"
                    "    with open(path, 'w', encoding='utf-8') as fh:\n"
                    "        fh.write(os.environ.get('HOME', ''))\n"
                )
            },
            copy_lock_lib=False,
        )
        res = run_train(
            repo,
            ticket,
            bin_dir,
            reports_root,
            env_extra={"HOME": str(fake_home), "TRAIN_HOME_PROBE": str(probe)},
        )
        assert res.returncode == 0, res.stderr
        seen = probe.read_text(encoding="utf-8").strip() if probe.exists() else ""
        assert seen, "the pytest child never ran"
        assert seen != str(fake_home), "the pytest child inherited the redirected HOME"
        assert seen == real_home(), "the pytest child did not run with the account's real home"

    def test_suite_lock_held_marker_lifecycle(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": PASS_PY},
            copy_lock_lib=True,
        )
        res = run_train(
            repo, ticket, bin_dir, reports_root, env_extra={"FROOD_SUITE_LOCK_HELD": "1"}
        )
        assert res.returncode == 0, res.stderr
        assert not marker_path(repo, ticket).exists()

    def test_suite_lock_zero_marker_lifecycle(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": PASS_PY},
            copy_lock_lib=True,
        )
        res = run_train(repo, ticket, bin_dir, reports_root, env_extra={"SUITE_LOCK": "0"})
        assert res.returncode == 0, res.stderr
        assert not marker_path(repo, ticket).exists()


class TestMarkerWorktree:
    def test_worktree_run_marks_main_checkout(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": SLOW_PASS_PY},
            copy_lock_lib=True,
        )
        wt = tmp_path / "wt"
        _git(repo, "worktree", "add", "--detach", str(wt), "HEAD")
        try:
            main_marker = marker_path(repo, ticket)
            wt_marker = marker_path(wt, ticket)
            proc = popen_train(wt, ticket, bin_dir, reports_root)
            try:
                assert wait_for(main_marker), "marker never landed under the MAIN checkout"
                assert not wt_marker.exists(), "marker must not be written into the worktree"
                rc = proc.wait(timeout=60)
                _, err = proc.communicate(timeout=10)
                assert rc == 0, err
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=30)
            assert not main_marker.exists(), "marker left behind after exit 0"
        finally:
            _git(repo, "worktree", "remove", "--force", str(wt))


class TestMarkerSameTicket:
    def test_live_same_ticket_marker_exits_4_untouched(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": PASS_PY},
            copy_lock_lib=True,
        )
        sleeper = subprocess.Popen(["sleep", "30"])
        try:
            assert proc_starttime(sleeper.pid) is not None
            marker = write_marker(repo, ticket, sleeper.pid, proc_starttime(sleeper.pid))
            before = marker.read_bytes()
            res = run_train(repo, ticket, bin_dir, reports_root)
            assert res.returncode == 4, res.stderr
            assert f"train: {ticket} already running (pid {sleeper.pid})" in res.stderr
            assert marker.read_bytes() == before, "the live marker must be left untouched"
        finally:
            sleeper.kill()  # the one sleep pid this test started
            sleeper.wait(timeout=30)

    def test_stale_same_ticket_marker_replaced(self, tmp_path):
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": PASS_PY},
            copy_lock_lib=True,
        )
        finished = subprocess.Popen(["true"])  # reaped below: its pid is dead
        finished.wait(timeout=30)
        dead_pid = finished.pid
        try:
            os.kill(dead_pid, 0)
            raise AssertionError("test setup: the true pid must be dead")
        except ProcessLookupError:
            pass
        write_marker(repo, ticket, dead_pid, 12345)
        res = run_train(repo, ticket, bin_dir, reports_root)
        assert res.returncode == 0, res.stderr
        assert not marker_path(repo, ticket).exists(), "stale marker was not replaced/removed"


class TestMarkerSuiteLockWait:
    def test_marker_present_while_waiting_on_suite_lock(self, tmp_path):
        # EGM F: a train waiting on the suite lock counts as running — its
        # marker is already held while it queues behind a live holder.
        ticket = "marker-ticket"
        bin_dir = tmp_path / "bin"
        make_stub_ruff(bin_dir)
        reports_root = tmp_path / "reports"
        repo = make_fixture(
            tmp_path,
            ticket,
            tracked_files={"tests/test_marker-ticket.py": PASS_PY},
            copy_lock_lib=True,
        )
        slroot = tmp_path / "slroot"
        held = slroot / "held"
        held.mkdir(parents=True)
        (held / "owner").write_text(
            "train: fake live holder\npid 999, since now\ntoken fake-token\n"
        )
        stop = threading.Event()

        def beat():
            while not stop.is_set():
                try:
                    os.utime(held / "owner", None)
                except FileNotFoundError:
                    return
                time.sleep(0.2)

        beater = threading.Thread(target=beat, daemon=True)
        beater.start()
        proc = popen_train(
            repo,
            ticket,
            bin_dir,
            reports_root,
            env_extra={"SUITE_LOCK_POLL": "1", "SUITE_LOCK_STALE": "3"},
        )
        try:
            marker = marker_path(repo, ticket)
            assert wait_for(marker), "marker never appeared while queued on the lock"
            time.sleep(1.0)
            assert proc.poll() is None, "train must still be waiting on the live holder"
        finally:
            stop.set()
            beater.join(timeout=5)
            shutil.rmtree(held, ignore_errors=True)
        try:
            rc = proc.wait(timeout=60)
            _, err = proc.communicate(timeout=10)
            assert rc == 0, err
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=30)
        assert not marker_path(repo, ticket).exists(), "marker left behind after exit 0"
