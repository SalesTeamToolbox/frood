"""
Tests for the public-repo guard on the security scanner's GitHub reporting.

These tests mock ``asyncio.create_subprocess_exec`` so no real ``gh`` process is
ever spawned and no network request is made.
"""

import json
import logging
import sys
from pathlib import Path

import dotenv
import pytest

from core.security_scanner import ScheduledSecurityScanner


class _FakeProc:
    """A minimal asyncio process stand-in."""

    def __init__(self, returncode, stdout=b"", stderr=b"", exc=None):
        self.returncode = returncode
        self._stdout = stdout
        self._stderr = stderr
        self.pid = 999
        self.killed = False
        self.exc = exc

    async def communicate(self):
        if self.exc is not None:
            raise self.exc
        return self._stdout, self._stderr

    async def wait(self):
        return self.returncode

    def kill(self):
        self.killed = True


class SubprocessMocker:
    """Records subprocess calls and returns programmed responses per subcommand."""

    def __init__(self):
        self.calls = []  # list of (args, kwargs)
        # (returncode, stdout, stderr)
        self.responses = {
            "repo_view": (
                0,
                b'{"visibility": "PUBLIC", "nameWithOwner": "owner/repo"}',
                b"",
            ),
            "issue_create": (0, b"https://github.com/owner/repo/issues/1", b""),
            "issue_comment": (0, b"", b""),
            "issue_close": (0, b"", b""),
            "issue_list": (0, b"[]", b""),
        }
        self._repo_view_exc = None  # if set, communicate() raises it for repo view

    async def __call__(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        cmd = list(args)
        exc = None
        if not cmd or cmd[0] != "gh":
            key = "issue_create"
        elif cmd[1] == "repo":
            key = "repo_view"
            exc = self._repo_view_exc
        elif cmd[1] == "issue":
            op = cmd[2] if len(cmd) > 2 else ""
            key = f"issue_{op}"
        else:
            key = "issue_create"
        if exc is not None:
            return _FakeProc(0, b"", b"", exc=exc)
        returncode, out, err = self.responses.get(key, (0, b"", b""))
        return _FakeProc(returncode, out, err)

    def repo_view_calls(self):
        return [c for c in self.calls if len(c[0]) > 1 and c[0][1] == "repo"]

    def issue_calls(self):
        return [c for c in self.calls if len(c[0]) > 1 and c[0][1] == "issue"]


def _patch_subprocess(monkeypatch, mocker):
    monkeypatch.setattr(
        __import__("core.security_scanner", fromlist=["asyncio"]).asyncio,
        "create_subprocess_exec",
        mocker,
    )


def _make_report(total=3, severity="high"):
    return {
        "timestamp": "2026-11-28T01:06:00+00:00",
        "findings": [
            {
                "severity": "high",
                "category": "Config: x",
                "description": "finding one",
                "detail": "",
            },
        ],
        "counts": {"critical": 0, "high": 3, "medium": 0, "low": 0},
        "overall_severity": severity,
        "total": total,
    }


def _warning_messages(caplog):
    return [r.getMessage() for r in caplog.records if r.levelname == "WARNING"]


def _info_messages(caplog):
    return [r.getMessage() for r in caplog.records if r.levelname == "INFO"]


class TestPublicGuard:
    """The scanner must never post findings to a non-private repo."""

    @pytest.mark.asyncio
    async def test_public_repo_no_writes_and_warning_once(self, monkeypatch, caplog):
        mocker = SubprocessMocker()
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        report = _make_report()

        await scanner._report_to_github(report)

        # No gh issue subcommand at all (fail closed).
        assert mocker.issue_calls() == []
        # gh repo view ran once.
        assert len(mocker.repo_view_calls()) == 1
        # Exactly one WARNING names the repo and visibility.
        warns = _warning_messages(caplog)
        assert len(warns) == 1
        assert "owner/repo" in warns[0]
        assert "PUBLIC" in warns[0]
        assert "never posts findings to a non-private repo" in warns[0]

        # Second scan: warning is not repeated, but gh repo view runs again.
        await scanner._report_to_github(report)
        warns = _warning_messages(caplog)
        assert len(warns) == 1  # not repeated
        assert len(mocker.repo_view_calls()) == 2  # repo view ran again
        assert mocker.issue_calls() == []

    @pytest.mark.asyncio
    async def test_private_repo_proceeds(self, monkeypatch, caplog):
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/repo", "url": "https://github.com/owner/repo"}',
            b"",
        )
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        report = _make_report()

        await scanner._report_to_github(report)

        assert mocker.issue_calls() != []
        # No skip warning for a private repo.
        warns = _warning_messages(caplog)
        assert not any("skipped" in w for w in warns)

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "setup,expected_label",
        [
            # gh repo view exits non-zero -> visibility None -> UNKNOWN (exit 1)
            (
                lambda m: m.responses.__setitem__("repo_view", (1, b"", b"not a repo")),
                "UNKNOWN (exit 1)",
            ),
            # gh repo view times out -> visibility None -> UNKNOWN (timed out)
            (lambda m: setattr(m, "_repo_view_exc", TimeoutError()), "UNKNOWN (timed out)"),
        ],
    )
    async def test_repo_view_fail_closed(self, monkeypatch, caplog, setup, expected_label):
        """gh repo view exit 1 / timeout -> nothing written, UNKNOWN (<reason>) warning."""
        mocker = SubprocessMocker()
        setup(mocker)
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())

        # No gh issue subcommand at all (fail closed).
        assert mocker.issue_calls() == [], f"writes on fail-closed case {expected_label!r}"
        # gh repo view ran once.
        assert len(mocker.repo_view_calls()) == 1
        warns = _warning_messages(caplog)
        assert any(expected_label in w and "skipped" in w for w in warns), warns

    @pytest.mark.asyncio
    async def test_gh_missing_fail_closed(self, monkeypatch, caplog):
        """gh missing (FileNotFoundError) -> nothing written, UNKNOWN (gh not found)."""
        mocker = SubprocessMocker()
        recorded = []

        async def boom(*args, **kwargs):
            recorded.append(args)
            raise FileNotFoundError("gh: not found")

        _patch_subprocess(monkeypatch, boom)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())

        # The first (and only) spawn attempt was gh repo view; it requests
        # visibility,nameWithOwner,url; no issue subcommand.
        assert recorded == [("gh", "repo", "view", "--json", "visibility,nameWithOwner,url")]
        assert mocker.issue_calls() == []
        warns = _warning_messages(caplog)
        assert any("UNKNOWN (gh not found)" in w and "skipped" in w for w in warns), warns


class TestTruthfulLogs:
    """Write methods return True only on gh exit 0; logs reflect outcomes."""

    @pytest.mark.asyncio
    async def test_create_issue_exit1_no_created_log_warning_with_stderr(self, monkeypatch, caplog):
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/repo", "url": "https://github.com/owner/repo"}',
            b"",
        )
        mocker.responses["issue_list"] = (0, b"[]", b"")
        mocker.responses["issue_create"] = (1, b"", b"label 'security-scan' not found")
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())

        assert "Created new security scan GitHub issue" not in _info_messages(caplog)
        warns = _warning_messages(caplog)
        assert any(
            "issue create failed" in w and "label 'security-scan' not found" in w for w in warns
        )

    @pytest.mark.asyncio
    async def test_create_issue_exit0_created_log(self, monkeypatch, caplog):
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/repo", "url": "https://github.com/owner/repo"}',
            b"",
        )
        mocker.responses["issue_list"] = (0, b"[]", b"")
        mocker.responses["issue_create"] = (
            0,
            b"https://github.com/owner/repo/issues/1",
            b"",
        )
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())
        assert any("Created new security scan GitHub issue" in m for m in _info_messages(caplog))

    @pytest.mark.asyncio
    async def test_comment_and_close_logs(self, monkeypatch, caplog):
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/repo", "url": "https://github.com/owner/repo"}',
            b"",
        )
        # existing issue #7
        mocker.responses["issue_list"] = (0, b'[{"number": 7}]', b"")
        mocker.responses["issue_comment"] = (0, b"", b"")
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())
        assert any("Updated security scan issue #7" in m for m in _info_messages(caplog))
        assert len(mocker.issue_calls()) >= 2  # list + comment

        # Clean scan closes the existing issue, "Closed" logged only on exit 0.
        mocker.responses["issue_close"] = (0, b"", b"")
        clean = _make_report(total=0)
        await scanner._report_to_github(clean)
        assert any("Closed security scan issue #7" in m for m in _info_messages(caplog))

        # Close failure -> no "Closed" log.
        caplog.clear()
        # Override close to fail.
        mocker.responses["issue_close"] = (1, b"", b"not found")
        await scanner._report_to_github(clean)
        assert not any("Closed security scan issue #7" in m for m in _info_messages(caplog))


class TestConstructorAndSettings:
    @pytest.mark.asyncio
    async def test_constructor_default_is_false(self):
        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        assert scanner._github_issues is False

    def test_constructor_interval_clamp(self):
        """__init__ clamps the interval to [1 h, 7 d] silently (defence for direct callers)."""
        assert (
            ScheduledSecurityScanner(workspace_path="/tmp/wt", interval_seconds=0)._interval == 3600
        )
        assert (
            ScheduledSecurityScanner(
                workspace_path="/tmp/wt", interval_seconds=float("nan")
            )._interval
            == 28800.0
        )
        assert (
            ScheduledSecurityScanner(workspace_path="/tmp/wt", interval_seconds=86400.0)._interval
            == 86400.0
        )
        assert ScheduledSecurityScanner(workspace_path="/tmp/wt")._interval == 28800.0

    def test_frood_wires_settings(self, monkeypatch, tmp_path):
        from core.config import settings

        # Settings is a frozen dataclass: set via object.__setattr__ and restore
        # in finally so the singleton is not left mutated for later tests.
        orig = {
            name: getattr(settings, name)
            for name in (
                "security_scan_github_issues",
                "security_scan_interval",
                "security_scan_min_severity",
            )
        }
        try:
            object.__setattr__(settings, "security_scan_github_issues", False)
            object.__setattr__(settings, "security_scan_interval", "6h")
            object.__setattr__(settings, "security_scan_min_severity", "high")

            # Isolate the import from the real environment:
            # (a) stub dotenv.load_dotenv — it records every call and returns
            #     False, so importing frood never really loads the repo-root .env;
            # (b) drop frood from sys.modules so the import re-runs under the
            #     stub (monkeypatch restores the previous module on teardown);
            # (c) point default_repo_path at tmp_path so Frood() never touches
            #     the real repo workspace.
            loaded: list = []

            def stub_load_dotenv(path, *args, **kwargs):
                loaded.append(path)
                return False

            monkeypatch.setattr(dotenv, "load_dotenv", stub_load_dotenv)
            monkeypatch.delitem(sys.modules, "frood", raising=False)

            orig_repo_path = settings.default_repo_path
            try:
                object.__setattr__(settings, "default_repo_path", str(tmp_path))

                from frood import Frood

                frood = Frood()
                sc = frood.security_scanner
                assert sc._github_issues is False
                assert sc._interval == 6 * 3600
                assert sc._min_severity == "high"
                # The stub intercepted load_dotenv (proving the import re-ran under
                # the stub) and the repo-root load went through the stub rather than
                # the real dotenv loader, so the real .env was not read.
                assert loaded, (
                    "load_dotenv stub was never called — frood did not re-import under the stub"
                )
                repo_env = Path(__file__).resolve().parents[1] / ".env"
                assert any(Path(call).resolve() == repo_env for call in loaded)
            finally:
                object.__setattr__(settings, "default_repo_path", orig_repo_path)
                # Remove the freshly imported (stub-holding) frood module so it
                # never leaks into sys.modules for later tests.
                sys.modules.pop("frood", None)
        finally:
            for name, value in orig.items():
                object.__setattr__(settings, name, value)

    @pytest.mark.asyncio
    async def test_create_issue_direct_on_public_repo_writes_nothing(self, monkeypatch, caplog):
        mocker = SubprocessMocker()
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        ok = await scanner._create_issue("t", "b", ["security-scan"])
        assert ok is False
        assert mocker.issue_calls() == []

    @pytest.mark.asyncio
    async def test_clean_scan_resets_scan_private_direct_call_guarded_after(
        self, monkeypatch, caplog
    ):
        """EGM note 4: direct write calls check for themselves after a scan.

        A clean scan on a PRIVATE repo sets _scan_private=True; if the repo then
        becomes PUBLIC, a direct _create_issue must still be blocked (no issue
        create call, returns False).
        """
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/repo", "url": "https://github.com/owner/repo"}',
            b"",
        )
        mocker.responses["issue_list"] = (0, b"[]", b"")
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        # Clean scan on a PRIVATE repo — closes nothing; _scan_private is reset
        # after the scan so direct calls check for themselves.
        await scanner._report_to_github(_make_report(total=0))

        # Repo flips to PUBLIC; direct _create_issue must fail closed.
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PUBLIC", "nameWithOwner": "owner/repo"}',
            b"",
        )
        mocker.calls.clear()
        ok = await scanner._create_issue("t", "b", ["security-scan"])
        assert ok is False
        assert mocker.issue_calls() == []

    @pytest.mark.asyncio
    async def test_report_exception_resets_scan_private(self, monkeypatch, caplog):
        """Finding #1: a non-local exit mid-scan must still reset _scan_private.

        If _format_report_body raises (or the report shape drifts), the finally
        block resets _scan_private so a later direct _create_issue re-checks
        visibility instead of short-circuiting True.
        """
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/repo", "url": "https://github.com/owner/repo"}',
            b"",
        )
        mocker.responses["issue_list"] = (0, b"[]", b"")
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        # A findings report whose body formatter raises mid-scan.
        bad_report = {
            "timestamp": "2026-11-28T01:06:00+00:00",
            "findings": [{"severity": "high", "category": "x", "description": "f", "detail": ""}],
            "counts": {"critical": 0, "high": 1, "medium": 0, "low": 0},
            "overall_severity": "high",
            "total": 1,
        }
        original = scanner._format_report_body

        def boom(_report):
            raise KeyError("counts")

        scanner._format_report_body = boom
        try:
            with pytest.raises(KeyError):
                await scanner._report_to_github(bad_report)
        finally:
            scanner._format_report_body = original

        # The guard flag must be reset even though the scan raised.
        assert scanner._scan_private is None

        # Repo flips to PUBLIC; direct _create_issue must fail closed.
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PUBLIC", "nameWithOwner": "owner/repo"}',
            b"",
        )
        mocker.calls.clear()
        ok = await scanner._create_issue("t", "b", ["security-scan"])
        assert ok is False
        assert mocker.issue_calls() == []


class TestRepoPin:
    """gh issue writes are pinned to the repo whose visibility was just checked."""

    @pytest.mark.asyncio
    async def test_private_repo_writes_carry_checked_slug(self, monkeypatch, caplog):
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/name", "url": "https://github.com/owner/name"}',
            b"",
        )
        mocker.responses["issue_list"] = (0, b"[]", b"")
        mocker.responses["issue_create"] = (
            0,
            b"https://github.com/owner/name/issues/2",
            b"",
        )
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())

        # gh repo view asked for visibility,nameWithOwner,url.
        repo_view = mocker.repo_view_calls()
        assert len(repo_view) == 1
        assert list(repo_view[0][0]) == [
            "gh",
            "repo",
            "view",
            "--json",
            "visibility,nameWithOwner,url",
        ]

        # Slug is host/owner/name = github.com/owner/name, on every gh issue argv.
        assert len(mocker.issue_calls()) >= 2  # list + create
        for args, _kwargs in mocker.issue_calls():
            cmd = list(args)
            assert cmd[0:2] == ["gh", "issue"], cmd
            assert cmd[3:5] == ["--repo", "github.com/owner/name"], cmd

    @pytest.mark.asyncio
    async def test_ghes_repo_pins_host_slug(self, monkeypatch, caplog):
        """GHES: slug is host/owner/name (ghe.example.test/acme/app), not bare owner/name."""
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "acme/app", "url": "https://ghe.example.test/acme/app"}',
            b"",
        )
        mocker.responses["issue_list"] = (0, b"[]", b"")
        mocker.responses["issue_create"] = (
            0,
            b"https://ghe.example.test/acme/app/issues/3",
            b"",
        )
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())

        assert len(mocker.issue_calls()) >= 2  # list + create
        for args, _kwargs in mocker.issue_calls():
            cmd = list(args)
            assert cmd[0:2] == ["gh", "issue"], cmd
            assert cmd[3:5] == ["--repo", "ghe.example.test/acme/app"], cmd

    @pytest.mark.asyncio
    async def test_comment_on_existing_issue_pins_slug(self, monkeypatch, caplog):
        """Existing issue + findings -> comment argv carries --repo <slug>."""
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/name", "url": "https://github.com/owner/name"}',
            b"",
        )
        mocker.responses["issue_list"] = (0, b'[{"number": 7}]', b"")
        mocker.responses["issue_comment"] = (0, b"", b"")
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())

        comments = [c for c in mocker.issue_calls() if len(c[0]) > 2 and c[0][2] == "comment"]
        assert comments, "no issue comment call"
        for args, _kwargs in comments:
            cmd = list(args)
            assert cmd[3:5] == ["--repo", "github.com/owner/name"], cmd

    @pytest.mark.asyncio
    async def test_close_clean_scan_pins_slug(self, monkeypatch, caplog):
        """Existing issue + clean report -> close argv carries --repo <slug>."""
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/name", "url": "https://github.com/owner/name"}',
            b"",
        )
        mocker.responses["issue_list"] = (0, b'[{"number": 7}]', b"")
        mocker.responses["issue_close"] = (0, b"", b"")
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report(total=0))

        closes = [c for c in mocker.issue_calls() if len(c[0]) > 2 and c[0][2] == "close"]
        assert closes, "no issue close call"
        for args, _kwargs in closes:
            cmd = list(args)
            assert cmd[3:5] == ["--repo", "github.com/owner/name"], cmd

    @pytest.mark.asyncio
    async def test_url_userinfo_still_pins_slug(self, monkeypatch):
        """Userinfo in the url (no port) still pins host/owner/name."""
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (
            0,
            b'{"visibility": "PRIVATE", "nameWithOwner": "owner/name", "url": "https://user:x@github.com/owner/name"}',
            b"",
        )
        _patch_subprocess(monkeypatch, mocker)

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        assert await scanner._repo_is_private() is True
        assert scanner._repo_slug == "github.com/owner/name"

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "payload,label",
        [
            # url missing entirely.
            ({"visibility": "PRIVATE", "nameWithOwner": "owner/name"}, "url missing"),
            # non-https scheme.
            (
                {
                    "visibility": "PRIVATE",
                    "nameWithOwner": "owner/name",
                    "url": "http://github.com/owner/name",
                },
                "non-https scheme",
            ),
            # url path names a different repo than nameWithOwner.
            (
                {
                    "visibility": "PRIVATE",
                    "nameWithOwner": "owner/name",
                    "url": "https://github.com/other/repo",
                },
                "path names another repo",
            ),
            # explicit port: hostname would drop it, so fail closed.
            (
                {
                    "visibility": "PRIVATE",
                    "nameWithOwner": "owner/name",
                    "url": "https://github.com:8443/owner/name",
                },
                "explicit port",
            ),
            # malformed port: parts.port would raise ValueError.
            (
                {
                    "visibility": "PRIVATE",
                    "nameWithOwner": "owner/name",
                    "url": "https://github.com:99999/owner/name",
                },
                "malformed port",
            ),
        ],
    )
    async def test_private_invalid_url_writes_nothing(self, monkeypatch, caplog, payload, label):
        """PRIVATE with an unusable url -> fail closed, zero writes, "no repo name" warning."""
        mocker = SubprocessMocker()
        mocker.responses["repo_view"] = (0, json.dumps(payload).encode(), b"")
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())

        assert mocker.issue_calls() == [], f"wrote without usable slug ({label})"
        warns = _warning_messages(caplog)
        assert any(
            "skipped" in w and ("no repo name" in w or "explicit port" in w) for w in warns
        ), warns
        # Direct write methods also spawn nothing without a slug.
        assert await scanner._create_issue("t", "b", ["security-scan"]) is False
        assert mocker.issue_calls() == []

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "name",
        [
            None,  # nameWithOwner missing
            "",  # empty name
            "not a slug",  # spaces / no slash
        ],
    )
    async def test_private_without_usable_name_writes_nothing(self, monkeypatch, caplog, name):
        """PRIVATE with no usable nameWithOwner -> fail closed, zero writes, skip warning."""
        mocker = SubprocessMocker()
        payload: dict = {"visibility": "PRIVATE"}
        if name is not None:
            payload["nameWithOwner"] = name
        mocker.responses["repo_view"] = (
            0,
            json.dumps(payload).encode(),
            b"",
        )
        _patch_subprocess(monkeypatch, mocker)
        caplog.set_level(logging.DEBUG, logger="frood.security_scanner")

        scanner = ScheduledSecurityScanner(workspace_path="/tmp/wt")
        scanner._github_issues = True
        await scanner._report_to_github(_make_report())

        assert mocker.issue_calls() == [], f"wrote without slug for nameWithOwner={name!r}"
        warns = _warning_messages(caplog)
        assert any("skipped" in w for w in warns), warns
        assert any("no repo name" in w for w in warns), warns
        assert await scanner._create_issue("t", "b", ["security-scan"]) is False
        assert mocker.issue_calls() == []
