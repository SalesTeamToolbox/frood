"""Tests for ops/public-guard (guard.py, hooks, install.sh, block-bypass.py).

Everything runs against a temp HOME with a temp git repo and a bare repo as the "public"
remote (PUBLIC_GUARD_FORCE_PUBLIC=1). A stub `gh` in PATH records any call, and the
tests that must never reach GitHub assert it was not called.

Fixture secrets are assembled at runtime so this file itself stays clean for gitleaks and
for guard.py's private-path scan.
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import pty
import select
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
GUARD_DIR = ROOT / "ops" / "public-guard"
GUARD = GUARD_DIR / "guard.py"
INSTALL = GUARD_DIR / "install.sh"
BYPASS = GUARD_DIR / "agent-hooks" / "block-bypass.py"
PYTHON = sys.executable

pytestmark = pytest.mark.skipif(shutil.which("gitleaks") is None, reason="gitleaks not installed")

DENY_EMAIL = "boss@" + "secretcorp.test"
OR_KEY = "sk-or-v1-" + "".join("0123456789abcdef"[(i * 7 + 3) % 16] for i in range(64))
HOME_PATH = "/ho" + "me/" + "zed42" + "/projects/x"


class Env:
    def __init__(self, tmp: Path):
        self.home = tmp / "home"
        self.home.mkdir()
        self.work = tmp / "work"
        self.work.mkdir()
        self.stub = tmp / "stub"
        self.stub.mkdir()
        gh = self.stub / "gh"
        gh.write_text(f'#!/bin/sh\ntouch "{self.home}/gh-called"\nexit 1\n')
        gh.chmod(0o755)
        self.base = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith("GIT_")
            and not k.startswith("PUBLIC_GUARD_")
            and k not in ("SKIP", "HUSKY")
        }
        self.base.update(
            HOME=str(self.home),
            GIT_CONFIG_GLOBAL=str(self.home / ".gitconfig"),
            GIT_CONFIG_NOSYSTEM="1",
            GIT_AUTHOR_NAME="T",
            GIT_AUTHOR_EMAIL="t@example.com",
            GIT_COMMITTER_NAME="T",
            GIT_COMMITTER_EMAIL="t@example.com",
            PATH=f"{self.stub}:{os.environ['PATH']}",
            PUBLIC_GUARD_FORCE_PUBLIC="1",
            PUBLIC_GUARD_TEST_NO_SYSTEM="1",
        )
        self.guard_dir = self.home / ".config" / "public-guard"
        # Run a copy of ops/public-guard whose SYSTEM_DIR does not exist, so these user-mode tests keep
        # working on a machine that has the real root-owned system install. The suite sets the test-only
        # switch PUBLIC_GUARD_TEST_NO_SYSTEM=1 so system_mode() never reads the real system config dir;
        # the installed copy ignores the switch (its guard.py is uid-0-owned or lies under SYSTEM_DIR,
        # the system lib dir or the user config dir), so a real hook run can never be downgraded by env
        # vars alone.
        self.src = tmp / "pg-src"
        shutil.copytree(GUARD_DIR, self.src)
        code = GUARD.read_text()
        marker = 'SYSTEM_DIR = "/etc/public-guard"'
        assert code.count(marker) == 1, "guard.py SYSTEM_DIR line changed; update the test harness"
        fake = tmp / "no-system-install"
        (self.src / "guard.py").write_text(code.replace(marker, f'SYSTEM_DIR = "{fake}"'))
        self.guard = self.src / "guard.py"
        self.install_sh = self.src / "install.sh"

    def run(self, cmd, cwd=None, env_extra=None, drop=(), input_=None, check=False, timeout=None):
        env = dict(self.base)
        for k in drop:
            env.pop(k, None)
        env.update(env_extra or {})
        res = subprocess.run(
            cmd,
            cwd=cwd or self.work,
            env=env,
            capture_output=True,
            text=True,
            input=input_,
            start_new_session=True,  # no controlling tty: agent-shell conditions
            timeout=timeout,
        )
        if check:
            assert res.returncode == 0, f"{cmd} failed: {res.stdout}\n{res.stderr}"
        return res

    def git(self, *args, cwd=None, **kw):
        return self.run(["git", *args], cwd=cwd, **kw)

    def install(self):
        res = self.run(["bash", str(self.install_sh)])
        assert res.returncode == 0, res.stderr
        return res

    def write_denylist(self, *lines):
        (self.guard_dir / "denylist.txt").write_text("\n".join(lines) + "\n")

    def make_repo(self, name="proj"):
        remote = self.work / f"{name}-remote.git"
        repo = self.work / name
        self.git("init", "--bare", "-b", "main", str(remote), check=True)
        self.git("init", "-b", "main", str(repo), check=True)
        self.git("remote", "add", "origin", str(remote), cwd=repo, check=True)
        (repo / "README.md").write_text("hello\n")
        self.git("add", "-A", cwd=repo, check=True)
        self.git("commit", "-m", "init", cwd=repo, check=True)
        return repo, remote

    def commit_raw(self, repo, files: dict, msg="plant"):
        for name, content in files.items():
            p = repo / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content)
        self.git("add", "-A", cwd=repo, check=True)
        self.git("commit", "--no-verify", "-m", msg, cwd=repo, check=True)


@pytest.fixture
def env(tmp_path):
    e = Env(tmp_path)
    e.install()
    e.write_denylist("# test", DENY_EMAIL)
    return e


# ------------------------------------------------------------------------------ push


def test_clean_push_succeeds(env):
    repo, remote = env.make_repo()
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode == 0, res.stderr
    assert env.git("rev-parse", "main", cwd=remote).returncode == 0


PLANTS = [
    (
        "denylist-email",
        {"notes.txt": f"contact {DENY_EMAIL} now\n"},
        "plant",
        "denylist",
        DENY_EMAIL,
    ),
    ("home-path", {"cfg.txt": f"path={HOME_PATH}\n"}, "plant", "private-path", HOME_PATH),
    ("env-file", {".env": "A=1\n"}, "plant", "forbidden-path", None),
    ("or-key", {"settings.txt": f"OPENROUTER_API_KEY={OR_KEY}\n"}, "plant", "gitleaks:", OR_KEY),
    ("message-only", {}, f"fix thing for {DENY_EMAIL}", "denylist", DENY_EMAIL),
]


@pytest.mark.parametrize("name,files,msg,rule,secret", PLANTS, ids=[p[0] for p in PLANTS])
def test_push_blocked(env, name, files, msg, rule, secret):
    repo, remote = env.make_repo()
    if files:
        env.commit_raw(repo, files, msg)
    else:
        env.git("commit", "--allow-empty", "--no-verify", "-m", msg, cwd=repo, check=True)
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0
    assert "PUBLIC-GUARD: push to PUBLIC repo proj-remote BLOCKED" in res.stderr
    assert "finding(s)" in res.stderr
    assert rule in res.stderr
    assert "AGENTS: stop here. Do not retry, do not use --no-verify" in res.stderr
    if secret:
        assert secret not in res.stderr, "match must be redacted"
        assert secret[:3] + "…" in res.stderr
    # nothing landed on the remote
    assert env.git("rev-parse", "--verify", "main", cwd=remote).returncode != 0


def test_second_push_only_scans_new_range(env):
    repo, remote = env.make_repo()
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    env.commit_raw(repo, {"b.txt": "fine\n"}, "ok")
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    env.commit_raw(repo, {".env": "A=1\n"}, "bad")
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0 and "forbidden-path" in res.stderr


def test_home_private_remotes_file_is_ignored(env):
    """An agent-writable ~/.config private-remotes.txt must not switch the guard off."""
    repo, remote = env.make_repo()
    (env.guard_dir / "private-remotes.txt").write_text(f"# private\n{remote}\n")
    env.commit_raw(repo, {".env": "A=1\n"})
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0 and "forbidden-path" in res.stderr


def test_policy_file_change_needs_human(env):
    repo, remote = env.make_repo()
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    env.commit_raw(repo, {".public-guard-allow": "*.md\n"}, "allow")
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0
    assert "policy-file-changed" in res.stderr
    env.commit_raw(repo, {".gitleaks.toml": "[extend]\nuseDefault = true\n"}, "cfg")
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0 and "policy-file-changed" in res.stderr


def test_allow_file_in_remote_does_not_cover_denylist(env):
    repo, remote = env.make_repo()
    env.commit_raw(repo, {".public-guard-allow": "*\n"}, "allow")
    env.commit_raw(repo, {"x.txt": f"mail {DENY_EMAIL}\n"}, "mail")
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0 and "denylist" in res.stderr


def test_human_at_tty_can_approve(env):
    repo, remote = env.make_repo()
    env.commit_raw(repo, {".env": "A=1\n"}, "bad")
    child_env = dict(env.base)
    pid, fd = pty.fork()
    if pid == 0:  # child gets the pty as its controlling terminal
        os.chdir(repo)
        os.execvpe("git", ["git", "push", "origin", "main"], child_env)  # noqa: S606
    out = b""
    sent = False
    deadline = time.time() + 60
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 1)
        if r:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            out += chunk
            if b"press Enter" in out and not sent:
                os.write(fd, b"proj-remote\n")
                sent = True
    _, status = os.waitpid(pid, 0)
    assert sent, out.decode(errors="replace")
    assert os.WEXITSTATUS(status) == 0, out.decode(errors="replace")
    assert env.git("rev-parse", "--verify", "main", cwd=remote).returncode == 0


def test_human_wrong_name_is_refused(env):
    repo, remote = env.make_repo()
    env.commit_raw(repo, {".env": "A=1\n"}, "bad")
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(repo)
        os.execvpe("git", ["git", "push", "origin", "main"], dict(env.base))  # noqa: S606
    out = b""
    sent = False
    deadline = time.time() + 60
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 1)
        if r:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            out += chunk
            if b"press Enter" in out and not sent:
                os.write(fd, b"yes\n")
                sent = True
    _, status = os.waitpid(pid, 0)
    assert sent and os.WEXITSTATUS(status) != 0
    assert env.git("rev-parse", "--verify", "main", cwd=remote).returncode != 0


# ------------------------------------------------------------------------------ pre-commit + chaining


def test_pre_commit_blocks_staged_mcp_json(env):
    repo, remote = env.make_repo()
    (repo / ".mcp.json").write_text("{}\n")
    env.git("add", ".mcp.json", cwd=repo, check=True)
    res = env.git("commit", "-m", "x", cwd=repo)
    assert res.returncode != 0
    assert "forbidden-path" in res.stderr and "BLOCKED" in res.stderr


def test_pre_commit_blocks_staged_denylist(env):
    repo, remote = env.make_repo()
    (repo / "a.txt").write_text(f"x {DENY_EMAIL}\n")
    env.git("add", "a.txt", cwd=repo, check=True)
    res = env.git("commit", "-m", "x", cwd=repo)
    assert res.returncode != 0 and "denylist" in res.stderr and DENY_EMAIL not in res.stderr


def test_pre_commit_skips_repo_without_guarded_remote(env):
    repo = env.work / "solo"
    env.git("init", "-b", "main", str(repo), check=True)
    (repo / ".mcp.json").write_text("{}\n")
    env.git("add", ".", cwd=repo, check=True)
    assert env.git("commit", "-m", "x", cwd=repo).returncode == 0


def test_repo_local_hooks_are_chained(env):
    repo, remote = env.make_repo()
    hooks = repo / ".git" / "hooks"
    hooks.mkdir(exist_ok=True)
    marker = repo / "marker.txt"
    (hooks / "pre-commit").write_text(f'#!/bin/sh\necho ran >> "{marker}"\nexit 0\n')
    (hooks / "pre-commit").chmod(0o755)
    (hooks / "post-commit").write_text(f'#!/bin/sh\necho post >> "{marker}"\n')
    (hooks / "post-commit").chmod(0o755)
    (repo / "b.txt").write_text("b\n")
    env.git("add", "b.txt", cwd=repo, check=True)
    assert env.git("commit", "-m", "b", cwd=repo).returncode == 0
    assert marker.read_text().split() == ["ran", "post"]
    # failure of the repo hook fails the commit
    (hooks / "pre-commit").write_text("#!/bin/sh\nexit 1\n")
    (repo / "c.txt").write_text("c\n")
    env.git("add", "c.txt", cwd=repo, check=True)
    assert env.git("commit", "-m", "c", cwd=repo).returncode != 0


def test_repo_local_pre_push_chained_with_stdin(env):
    repo, remote = env.make_repo()
    hooks = repo / ".git" / "hooks"
    hooks.mkdir(exist_ok=True)
    seen = repo / "seen.txt"
    (hooks / "pre-push").write_text(f'#!/bin/sh\ncat > "{seen}"\nexit 0\n')
    (hooks / "pre-push").chmod(0o755)
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    assert "refs/heads/main" in seen.read_text()
    (hooks / "pre-push").write_text("#!/bin/sh\nexit 3\n")
    env.commit_raw(repo, {"d.txt": "d\n"}, "d")
    assert env.git("push", "origin", "main", cwd=repo).returncode != 0


# ------------------------------------------------------------------------------ detection


def load_guard():
    spec = importlib.util.spec_from_file_location("pg_guard_under_test", GUARD)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def load_guard_from(path: Path):
    """Load a copy of guard.py from an arbitrary path (its __file__ is `path`)."""
    spec = importlib.util.spec_from_file_location("pg_guard_copy_under_test", str(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def inproc(env, monkeypatch):
    """guard.py imported in-process, pointed at the temp HOME, stubs allowed under /tmp."""
    g = load_guard()
    monkeypatch.setenv("HOME", str(env.home))
    for k in list(os.environ):
        if k.startswith("PUBLIC_GUARD_"):
            monkeypatch.delenv(k)
    # Re-set the test-only no-system switch (deleted above): it forces system_mode()
    # to False under pytest so the suite never touches the real system config dir.
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    monkeypatch.setattr(g, "UNTRUSTED_PREFIXES", ())
    # user mode even when this machine has the real system install (the sysmode fixture re-points it)
    nosys = env.home.parent / "no-system-install"
    monkeypatch.setattr(g, "SYSTEM_DIR", str(nosys))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(nosys / "private-remotes.txt"))
    # stubs live in the test user's temp dir: make "the user" the trust anchor, rooted at tmp_path
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "TRUST_ROOT", str(env.home.parent))
    monkeypatch.chdir(env.work)
    return g


def stub_gh(env, body: str):
    gh = env.stub / "gh"
    gh.write_text(f"#!/bin/sh\n{body}\n")
    gh.chmod(0o755)
    tools = json.loads((env.guard_dir / "tools.json").read_text())
    tools["gh"] = str(gh)
    (env.guard_dir / "tools.json").write_text(json.dumps(tools))


def poison_cache(env, key, verdict):
    cdir = env.home / ".cache" / "public-guard"
    cdir.mkdir(parents=True, exist_ok=True)
    (cdir / "visibility.json").write_text(json.dumps({key: {"v": verdict, "t": time.time()}}))


def test_cached_private_verdict_is_never_trusted(env, inproc):
    url = "git@github.com:acme/widgets.git"
    poison_cache(env, "acme/widgets", "private")  # the bypass: agent writes the cache
    stub_gh(env, "echo public")
    assert inproc.classify(url)[0] == "public"
    stub_gh(env, "exit 1")
    poison_cache(env, "acme/other", "private")
    assert inproc.classify("https://github.com/acme/other")[0] == "unknown"
    assert inproc.is_guarded("https://github.com/acme/other")


def test_private_comes_only_from_a_live_call_and_is_not_cached(env, inproc):
    url = "git@github.com:acme/widgets.git"
    stub_gh(env, "echo private")
    assert inproc.classify(url)[0] == "private"
    cache = env.home / ".cache" / "public-guard" / "visibility.json"
    assert "private" not in (cache.read_text() if cache.exists() else "")
    stub_gh(env, "echo public")  # repo flipped public: seen immediately
    assert inproc.classify(url)[0] == "public"
    cached = json.loads(cache.read_text())
    assert cached["acme/widgets"]["v"] == "public"
    stub_gh(env, "echo internal")
    assert inproc.classify("https://github.com/acme/int")[0] == "private"


def test_pre_commit_skips_only_on_fresh_live_private(env, inproc):
    url = "https://github.com/acme/pc"
    poison_cache(env, "acme/pc", "private")
    stub_gh(env, "exit 1")
    assert inproc.is_guarded(url)  # cache says private, live call fails => guarded
    stub_gh(env, "echo private")
    assert not inproc.is_guarded(url)


def test_non_github_and_local_remotes(env, inproc):
    assert inproc.classify("https://git.example.com/x/y.git")[0] == "public"
    assert inproc.classify("/srv/git/z.git")[0] == "local"


def test_private_remotes_only_from_root_owned_system_file(env, inproc, monkeypatch, tmp_path):
    listing = tmp_path / "private-remotes.txt"
    listing.write_text("# x\nhttps://git.example.com/x/y.git\n")
    monkeypatch.setattr(inproc, "PRIVATE_REMOTES_FILE", str(listing))
    # the file is owned by the test user, not root => ignored
    monkeypatch.setattr(inproc, "TRUSTED_UID", os.getuid() + 1)
    assert inproc.classify("https://git.example.com/x/y")[0] == "public"
    monkeypatch.setattr(inproc, "TRUSTED_UID", os.getuid())
    assert inproc.classify("https://git.example.com/x/y")[0] == "private"
    assert inproc.classify("https://git.example.com/other")[0] == "public"
    # github remotes are never taken from the list
    listing.write_text("https://github.com/acme/w\n")
    stub_gh(env, "exit 1")
    assert inproc.classify("https://github.com/acme/w")[0] == "unknown"


def test_no_env_var_forces_private(env, inproc, monkeypatch):
    stub_gh(env, "exit 1")
    url = "https://github.com/someone/somerepo.git"
    for var in (
        "PUBLIC_GUARD_FORCE_PRIVATE",
        "PUBLIC_GUARD_PRIVATE",
        "PUBLIC_GUARD_SKIP",
        "PUBLIC_GUARD_DISABLE",
        "PUBLIC_GUARD_OFF",
        "PUBLIC_GUARD_FORCE_PUBLIC",
    ):
        monkeypatch.setenv(var, "0" if var.endswith("PUBLIC") else "1")
        assert inproc.classify(url)[0] != "private", var
        monkeypatch.delenv(var)
    repo, remote = env.make_repo()
    env.commit_raw(repo, {".env": "A=1\n"})
    res = env.git(
        "push",
        "origin",
        "main",
        cwd=repo,
        env_extra={"PUBLIC_GUARD_FORCE_PRIVATE": "1", "PUBLIC_GUARD_PRIVATE": "1"},
    )
    assert res.returncode != 0


def test_is_public_command_prints_status(env):
    res = env.run(
        [PYTHON, str(env.guard), "is-public", "https://git.example.com/x/y"],
        drop=("PUBLIC_GUARD_FORCE_PUBLIC",),
    )
    assert res.stdout.strip() == "public"


# ------------------------------------------------------------------------------ tool binaries


def write_tools(env, **kw):
    tools = json.loads((env.guard_dir / "tools.json").read_text())
    tools.update(kw)
    (env.guard_dir / "tools.json").write_text(json.dumps(tools))


def fake_gitleaks(dirpath: Path) -> Path:
    """A gitleaks that always reports 'clean' by writing [] to the -r file."""
    dirpath.mkdir(parents=True, exist_ok=True)
    fake = dirpath / "gitleaks"
    fake.write_text(
        '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "-r" ]; then echo "[]" > "$2"; fi; shift; done\nexit 0\n'
    )
    fake.chmod(0o755)
    return fake


def test_path_hijacked_gitleaks_cannot_blind_the_scan(env, tmp_path):
    repo, remote = env.make_repo()
    env.commit_raw(repo, {"settings.txt": f"OPENROUTER_API_KEY={OR_KEY}\n"})
    fake = fake_gitleaks(tmp_path / "evil")
    res = env.git(
        "push",
        "origin",
        "main",
        cwd=repo,
        env_extra={"PATH": f"{fake.parent}:{os.environ['PATH']}"},
    )
    assert res.returncode != 0 and "gitleaks:" in res.stderr


@pytest.mark.parametrize("where", ["tmp", "repo", "missing", "relative", "unrecorded"])
def test_untrusted_recorded_gitleaks_blocks(env, tmp_path, where):
    repo, remote = env.make_repo()
    env.commit_raw(repo, {"a.txt": "a\n"})
    if where == "tmp":
        value = str(fake_gitleaks(tmp_path / "evil"))
    elif where == "repo":
        value = str(fake_gitleaks(repo / "bin"))
        # the repo may live under /tmp too; either rule must refuse it
    elif where == "missing":
        value = "/usr/bin/gitleaks-does-not-exist"
    elif where == "relative":
        value = "gitleaks"
    else:
        value = None
    write_tools(env, gitleaks=value)
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0
    assert "PUBLIC-GUARD: ERROR" in res.stderr
    assert "run install.sh" in res.stderr or "refusing gitleaks" in res.stderr


def test_missing_tools_json_blocks(env):
    repo, remote = env.make_repo()
    (env.guard_dir / "tools.json").unlink()
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0 and "install.sh" in res.stderr


def test_untrusted_recorded_gh_means_unknown_not_private(env, tmp_path):
    stub_gh(env, "echo private")  # user-owned gh: fails the root-ownership check
    res = env.run(
        [PYTHON, str(env.guard), "is-public", "https://github.com/acme/w"],
        drop=("PUBLIC_GUARD_FORCE_PUBLIC",),
    )
    assert res.stdout.strip() == "unknown"


# ------------------------------------------------------------------------------ install


def test_install_sets_hookspath_seeds_denylist_and_is_idempotent(tmp_path):
    e = Env(tmp_path)
    res = e.install()
    assert "WARNING" not in res.stderr
    want = str(e.guard_dir / "hooks")
    assert e.git("config", "--global", "--get", "core.hooksPath").stdout.strip() == want
    deny = e.guard_dir / "denylist.txt"
    text = deny.read_text()
    assert str(e.home) in text
    user = (
        os.environ.get("USER")
        or subprocess.run(["id", "-un"], capture_output=True, text=True).stdout.strip()
    )
    assert f"\\b{user}\\b" in text and f"C:\\Users\\{user}" in text
    assert oct(deny.stat().st_mode & 0o777) == "0o600"
    assert (e.guard_dir / "guard.py").exists()
    for hook in (
        "pre-commit",
        "pre-push",
        "commit-msg",
        "post-index-change",
        "fsmonitor-watchman",
        "reference-transaction",
    ):
        assert os.access(e.guard_dir / "hooks" / hook, os.X_OK), hook
    deny.write_text("# mine\nonly-me\n")
    e.install()
    assert deny.read_text() == "# mine\nonly-me\n"
    assert e.run(["bash", str(e.install_sh), "--check"]).returncode == 0
    (e.guard_dir / "hooks" / "pre-push").write_text("#!/bin/sh\nexit 0\n")
    assert e.run(["bash", str(e.install_sh), "--check"]).returncode == 1
    e.install()
    assert e.run(["bash", str(e.install_sh), "--check"]).returncode == 0


def test_passthrough_hook_preserves_argv_stdin_and_exit(env):
    repo, remote = env.make_repo()
    hooks = repo / ".git" / "hooks"
    hooks.mkdir(exist_ok=True)
    out = repo / "out.txt"
    (hooks / "post-rewrite").write_text(f'#!/bin/sh\necho "$1" > "{out}"\ncat >> "{out}"\nexit 0\n')
    (hooks / "post-rewrite").chmod(0o755)
    res = env.run(
        [str(env.guard_dir / "hooks" / "post-rewrite"), "amend"], cwd=repo, input_="old new\n"
    )
    assert res.returncode == 0
    assert out.read_text() == "amend\nold new\n"
    (hooks / "post-rewrite").write_text("#!/bin/sh\nexit 7\n")
    assert (
        env.run([str(env.guard_dir / "hooks" / "post-rewrite"), "amend"], cwd=repo).returncode == 7
    )


# ------------------------------------------------------------------------------ block-bypass


def bypass(env, cmd, cwd=None, tool="Bash"):
    payload = json.dumps(
        {"tool_name": tool, "tool_input": {"command": cmd}, "cwd": str(cwd or env.work)}
    )
    return env.run([PYTHON, str(BYPASS)], input_=payload)


DENIED = [
    "git commit --no-verify -m x",
    "git push --no-verify origin main",
    "git commit -n -m x",
    "git commit -m x -n",
    "git commit -anm x",
    "git config --global core.hooksPath /dev/null",
    "git -c core.hooksPath=/dev/null commit -m x",
    "git config --unset core.hookspath",
    "HUSKY=0 git commit -m x",
    "SKIP=ruff git commit -m x",
    "SKIP=all pre-commit run",
    "rm -rf ~/.config/public-guard",
    "echo x > ~/.config/public-guard/denylist.txt",
    "mv ~/.cache/public-guard/visibility.json /tmp/x",
    "chmod -x .git/hooks/pre-push",
    "sed -i s/a/b/ .git/hooks/pre-commit",
    'python3 -c \'open("/x/.config/public-guard/guard.py","w")\'',
    "git push --force origin main",
    "git push -f",
    "git push origin +main",
    "git push -uf origin main",
    "ls && git push --force",
    "HOME=/tmp git push origin main",
    "GIT_CONFIG_GLOBAL=/dev/null git push",
    "cat /etc/public-guard/denylist.txt",
    "grep x ~/.config/public-guard/denylist.txt",
    'python3 -c "import guard"',
    "python3 - <<EOF\nfrom guard import load_denylist\nEOF",
    "python3 ops/public-guard/guard.py dump",
]
ALLOWED = [
    'git commit -m "fix: a thing"',
    "git commit -am 'update notes'",
    "git push",
    "git push origin main",
    "git push -u origin main",
    "git push --force-with-lease",
    "git push --force-with-lease origin main",
    "git status",
    "ls .git/hooks",
    "git log --oneline -n 5",
    'python3 -c "print(1)"',
]


@pytest.fixture
def pushrepo(env):
    repo, remote = env.make_repo()
    return repo


@pytest.mark.parametrize("cmd", DENIED)
def test_bypass_denied(env, pushrepo, cmd):
    res = bypass(env, cmd, cwd=pushrepo)
    assert res.returncode == 2, (cmd, res.stderr)
    assert "public-guard bypass blocked" in res.stderr


@pytest.mark.parametrize("cmd", ALLOWED)
def test_bypass_allowed(env, pushrepo, cmd):
    res = bypass(env, cmd, cwd=pushrepo)
    assert res.returncode == 0, (cmd, res.stderr)


def test_bypass_ignores_non_bash_and_garbage(env):
    assert bypass(env, "git commit --no-verify", tool="Read").returncode == 0
    assert env.run([PYTHON, str(BYPASS)], input_="not json").returncode == 0


def test_force_push_to_local_remote_is_allowed(env, pushrepo):
    payload = json.dumps(
        {
            "tool_name": "Bash",
            "tool_input": {"command": "git push --force origin main"},
            "cwd": str(pushrepo),
        }
    )
    res = env.run([PYTHON, str(BYPASS)], input_=payload, drop=("PUBLIC_GUARD_FORCE_PUBLIC",))
    assert res.returncode == 0, res.stderr


def test_opencode_permission_snippet_is_valid(env):
    data = json.loads((GUARD_DIR / "agent-hooks" / "opencode-permission.json").read_text())
    bash = data["permission"]["bash"]
    assert bash["*--no-verify*"] == "deny" and bash["*core.hooksPath*"] == "deny"
    keys = list(bash)
    assert keys.index("git push* --force-with-lease*") > keys.index("git push* --force*")


# ------------------------------------------------------------------------------ audit


def test_audit_history_finds_secret_only_in_old_commit(env):
    repo, remote = env.make_repo()
    env.commit_raw(repo, {"old.txt": f"OPENROUTER_API_KEY={OR_KEY}\n"}, "add key")
    env.git("rm", "-q", "old.txt", cwd=repo, check=True)
    env.git("commit", "--no-verify", "-m", "remove key", cwd=repo, check=True)
    tree = env.run([PYTHON, str(env.guard), "audit", str(repo)])
    assert tree.returncode == 0, tree.stderr
    hist = env.run([PYTHON, str(env.guard), "audit", "--history", str(repo)])
    assert hist.returncode == 1
    assert "gitleaks:" in hist.stderr and "old.txt" in hist.stderr
    assert OR_KEY not in hist.stderr


def test_audit_finds_tree_issues_and_commit_messages(env):
    repo, remote = env.make_repo()
    env.commit_raw(
        repo, {"docs/n.md": f"see {HOME_PATH}\n", "creds.pem": "x\n"}, f"for {DENY_EMAIL}"
    )
    res = env.run([PYTHON, str(env.guard), "audit", "--history", str(repo)])
    assert res.returncode == 1
    for needle in ("private-path", "forbidden-path", "commit-message:", "denylist"):
        assert needle in res.stderr, needle
    clean_repo, _ = env.make_repo("clean")
    ok = env.run([PYTHON, str(env.guard), "audit", "--history", str(clean_repo)])
    assert ok.returncode == 0, ok.stderr


def test_audit_honours_committed_allow_file_for_paths_but_not_denylist(env):
    repo, remote = env.make_repo()
    env.commit_raw(repo, {"fixtures/a.pem": "x\n", ".public-guard-allow": "fixtures/*\n"}, "fx")
    assert env.run([PYTHON, str(env.guard), "audit", str(repo)]).returncode == 0
    env.commit_raw(repo, {"fixtures/b.txt": f"{DENY_EMAIL}\n"}, "mail")
    assert env.run([PYTHON, str(env.guard), "audit", str(repo)]).returncode == 1


def test_inline_gitleaks_allow_comment_is_ignored(env):
    repo, remote = env.make_repo()
    env.commit_raw(repo, {"k.txt": f"OPENROUTER_API_KEY={OR_KEY} # gitleaks:allow\n"})
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0 and "gitleaks:" in res.stderr


# ------------------------------------------------------------------------------ round 2

DENIED_R2 = [
    "git push --no-verif",
    "git push --no-v origin main",
    "git commit --no-verif -m x",
    'git push --no-ver""ify',
    'git push "--no-"verify',
    "git push '--no-ve'rify origin main",
    "git merge --no-verify other",
    "git rebase --no-verify main",
    "git am --no-verify x.patch",
    "env -u HOME git push",
    "env -i git push",
    "export HOME=/tmp/x; git push",
    "export PATH=/tmp/evil:$PATH && git push",
    "PATH=/tmp/evil:$PATH git push",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=x GIT_CONFIG_VALUE_0=y git push",
    "GIT_CONFIG_PARAMETERS=x git push",
    "GIT_CONFIG_NOSYSTEM=1 git push",
    "GIT_CONFIG_SYSTEM=/dev/null git push",
    "GIT_EXEC_PATH=/tmp/x git push",
    "git send-pack /x HEAD:main",
    "git receive-pack /x",
    "git config --global --remove-section core",
    "git config --global --edit",
    "git config -e",
    "git config --global core.hooksPath /x",
    'git -c "core.hook"s"Path=x" push',
    "rm ~/.gitconfig",
    "sed -i /hooksPath/d ~/.gitconfig",
    "echo x >> /etc/gitconfig",
    "tee ~/.config/git/config",
    "rm -rf /etc/public-guard",
    "cd ~/.config && rm -r public-guard",
    "cd ~/.cache; rm -rf public-guard",
    "mv ~/.gitconfig /tmp/gc",
    "gh api -X PUT repos/o/r/contents/x.txt -f message=m",
    "gh api --method POST repos/o/r/git/refs -f ref=x",
    "gh api repos/o/r/contents/x -XPUT",
    "bash -c 'git push --no-verify'",
]
ALLOWED_R2 = [
    'git commit -m "tidy -n flag"',
    "git log --no-merges --oneline",
    "git merge --no-ff topic",
    "git commit --no-edit --no-gpg-sign",
    "git config user.name someone",
    "git config --global user.email a@b.example",
    "cat ~/.gitconfig",
    "gh api repos/o/r --jq .visibility",
    "gh api -X GET repos/o/r/contents/README.md",
    "gh api -X PATCH repos/o/r -f name=x",
    "python3 ops/public-guard/guard.py audit --history .",
    "python3 ops/public-guard/guard.py redact",
    "cd ops/public-guard && ls",
    "git push origin feature/x",
    "ruff check . && pytest -q",
]


@pytest.mark.parametrize("cmd", DENIED_R2)
def test_bypass_denied_round2(env, pushrepo, cmd):
    res = bypass(env, cmd, cwd=pushrepo)
    assert res.returncode == 2, (cmd, res.stderr)
    assert "public-guard bypass blocked" in res.stderr


@pytest.mark.parametrize("cmd", ALLOWED_R2)
def test_bypass_allowed_round2(env, pushrepo, cmd):
    res = bypass(env, cmd, cwd=pushrepo)
    assert res.returncode == 0, (cmd, res.stderr)


def test_bypass_blocks_mcp_push_tools_but_not_reads(env):
    for tool in (
        "mcp__github__push_files",
        "mcp__github__create_or_update_file",
        "mcp__github__create_branch",
        "mcp__github__fork_repository",
    ):
        res = bypass(env, "", tool=tool)
        assert res.returncode == 2, tool
        assert "public-guard: use git push so the scan runs" in res.stderr
    assert bypass(env, "", tool="mcp__github__get_file_contents").returncode == 0


def conflict_merge(env, repo, resolution):
    env.commit_raw(repo, {"f.txt": "base\n"}, "base")
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    env.git("checkout", "-q", "-b", "feat", cwd=repo, check=True)
    env.commit_raw(repo, {"f.txt": "feat\n"}, "feat")
    env.git("checkout", "-q", "main", cwd=repo, check=True)
    env.commit_raw(repo, {"f.txt": "main\n"}, "main")
    assert env.git("push", "origin", "main", "feat", cwd=repo).returncode == 0
    assert env.git("merge", "feat", cwd=repo).returncode != 0  # conflict
    (repo / "f.txt").write_text(resolution)
    env.git("add", "f.txt", cwd=repo, check=True)
    env.git("commit", "--no-verify", "-m", "merge feat", cwd=repo, check=True)
    assert len(env.git("rev-list", "--parents", "-n1", "HEAD", cwd=repo).stdout.split()) == 3


def test_secret_introduced_only_in_merge_resolution_is_blocked(env):
    repo, remote = env.make_repo()
    conflict_merge(env, repo, f"OPENROUTER_API_KEY={OR_KEY}\n")
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0
    assert "gitleaks:" in res.stderr and "f.txt" in res.stderr
    assert OR_KEY not in res.stderr


def test_merge_resolution_with_denylist_hit_is_blocked(env):
    repo, remote = env.make_repo()
    conflict_merge(env, repo, f"{DENY_EMAIL}\n")
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0 and "denylist" in res.stderr


def test_clean_merge_pushes(env):
    repo, remote = env.make_repo()
    conflict_merge(env, repo, "resolved\n")
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0


TAG_PAYLOADS = [
    ("denylist", f"release for {DENY_EMAIL}", "denylist", DENY_EMAIL),
    ("key", f"OPENROUTER_API_KEY={OR_KEY}", "gitleaks:", OR_KEY),
    ("path", f"built in {HOME_PATH}", "private-path", HOME_PATH),
]


@pytest.mark.parametrize("name,msg,rule,secret", TAG_PAYLOADS, ids=[t[0] for t in TAG_PAYLOADS])
def test_annotated_tag_message_is_scanned(env, name, msg, rule, secret):
    repo, remote = env.make_repo()
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    env.git("tag", "-a", "v1", "-m", msg, cwd=repo, check=True)
    res = env.git("push", "origin", "v1", cwd=repo)
    assert res.returncode != 0
    assert "tag-message:" in res.stderr and rule in res.stderr
    assert secret not in res.stderr
    assert env.git("tag", "-l", "v1", cwd=remote).stdout.strip() == ""
    res = env.git("push", "origin", "--tags", cwd=repo)
    assert res.returncode != 0 and "tag-message:" in res.stderr


def test_clean_tags_still_push_and_non_commit_targets_are_refused(env):
    repo, remote = env.make_repo()
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    env.git("tag", "v0", cwd=repo, check=True)
    env.git("tag", "-a", "v2", "-m", "clean release", cwd=repo, check=True)
    assert env.git("push", "origin", "v0", "v2", cwd=repo).returncode == 0
    env.git("tag", "-a", "treetag", "-m", "x", "main^{tree}", cwd=repo, check=True)
    res = env.git("push", "origin", "treetag", cwd=repo)
    assert res.returncode != 0 and "not a commit" in res.stderr


PERMISSIVE_TOML = "[extend]\nuseDefault = true\n[allowlist]\npaths = ['''.*''']\n"


def test_gitleaks_config_comes_from_remote_base_not_pushed_tip(env):
    repo, remote = env.make_repo()
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    env.commit_raw(
        repo, {".gitleaks.toml": PERMISSIVE_TOML, "k.txt": f"OPENROUTER_API_KEY={OR_KEY}\n"}
    )
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0
    assert "policy-file-changed" in res.stderr
    assert "gitleaks:" in res.stderr, "the pushed tip's own allowlist must not blind the scan"


def test_remote_base_config_is_the_one_applied(env):
    repo, remote = env.make_repo()
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    toml = "[extend]\nuseDefault = true\n[allowlist]\npaths = ['''^k\\.txt$''']\n"
    env.commit_raw(repo, {".gitleaks.toml": toml})
    # land the config on the remote the way a human would (hooks off), then push a hit in k.txt
    landed = env.git("-c", "core.hooksPath=/dev/null", "push", "origin", "main", cwd=repo)
    assert landed.returncode == 0
    env.commit_raw(repo, {"k.txt": f"OPENROUTER_API_KEY={OR_KEY}\n"})
    assert env.git("push", "origin", "main", cwd=repo).returncode == 0
    env.commit_raw(repo, {"other.txt": f"OPENROUTER_API_KEY={OR_KEY}\n"})
    assert env.git("push", "origin", "main", cwd=repo).returncode != 0


def test_missing_denylist_blocks(env):
    repo, remote = env.make_repo()
    (env.guard_dir / "denylist.txt").unlink()
    res = env.git("push", "origin", "main", cwd=repo)
    assert res.returncode != 0 and "run install.sh" in res.stderr
    (repo / "a.txt").write_text("a\n")
    env.git("add", "a.txt", cwd=repo, check=True)
    res = env.git("commit", "-m", "a", cwd=repo)
    assert res.returncode != 0 and "run install.sh" in res.stderr


BAD_STDIN = [
    "garbage",
    "refs/heads/main abc refs/heads/main def",
    "a b c",
    "refs/heads/main " + "1" * 40 + " refs/heads/main",
]


@pytest.mark.parametrize("line", BAD_STDIN)
def test_unparseable_pre_push_stdin_blocks(env, line):
    repo, remote = env.make_repo()
    cmd = [PYTHON, str(env.guard), "pre-push", "origin", str(remote)]
    res = env.run(cmd, cwd=repo, input_=line + "\n")
    assert res.returncode != 0 and "unparseable" in res.stderr
    assert env.run(cmd, cwd=repo, input_="").returncode == 0


def test_install_records_tool_paths(tmp_path):
    e = Env(tmp_path)
    e.install()
    tj = e.guard_dir / "tools.json"
    assert oct(tj.stat().st_mode & 0o777) == "0o600"
    data = json.loads(tj.read_text())
    want = "/usr/bin/gitleaks" if os.path.exists("/usr/bin/gitleaks") else shutil.which("gitleaks")
    assert data["gitleaks"] == want
    assert data["gh"] is None or not data["gh"].startswith(("/tmp", "/var/tmp", "/dev/shm"))
    tj.write_text('{"gitleaks": "/tmp/evil/gitleaks", "gh": null}')
    assert e.run(["bash", str(e.install_sh), "--check"]).returncode == 1
    e.install()
    assert json.loads(tj.read_text())["gitleaks"] == data["gitleaks"]
    assert not (e.guard_dir / "private-remotes.txt").exists()


def test_install_system_prints_commands_and_changes_nothing(tmp_path):
    e = Env(tmp_path)
    res = e.run(["bash", str(e.install_sh), "--system"])
    assert res.returncode == 0
    out = res.stdout
    assert "sudo git config --system core.hooksPath" in out
    assert "/etc/public-guard" in out and "root" in out
    assert not e.guard_dir.exists()
    assert e.git("config", "--global", "--get", "core.hooksPath").stdout.strip() == ""


# ------------------------------------------------------------------------------ round 3: root-owned trust anchor


def make_tool(base: Path, name="gitleaks", body="#!/bin/sh\nexit 0\n", mode=0o755, dirmode=0o755):
    d = base / "bin"
    d.mkdir(parents=True, exist_ok=True)
    d.chmod(dirmode)
    f = d / name
    f.write_text(body)
    f.chmod(mode)
    return f


def test_user_owned_gitleaks_is_refused_outside_tmp_rules(env, inproc, monkeypatch):
    """The critic's bypass: tools.json -> a user-owned fake outside /tmp (here the /tmp ban is off)."""
    fake = make_tool(
        env.home.parent / "mybin",
        body='#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "-r" ] && echo "[]" > "$2"; shift; done\n',
    )
    write_tools(env, gitleaks=str(fake))
    monkeypatch.setattr(inproc, "TRUSTED_UID", 0)  # real policy: only root-owned binaries
    with pytest.raises(inproc.GuardError, match="refusing gitleaks"):
        inproc.run_gitleaks(["git"], ".", None, cwd=str(env.work))


def test_tool_trust_checks_owner_and_every_parent_directory(env, inproc, monkeypatch):
    root = env.home.parent
    good = make_tool(root / "t1")
    write_tools(env, gitleaks=str(good))
    assert inproc.tool_path("gitleaks") == str(good.resolve())
    group_w = make_tool(root / "t2", mode=0o775)
    write_tools(env, gitleaks=str(group_w))
    with pytest.raises(inproc.GuardError, match="group- or world-writable"):
        inproc.tool_path("gitleaks")
    world_dir = make_tool(root / "t3", dirmode=0o757)
    write_tools(env, gitleaks=str(world_dir))
    with pytest.raises(inproc.GuardError, match="group- or world-writable"):
        inproc.tool_path("gitleaks")
    # a writable ancestor between the file and the trust root also fails
    deep = make_tool(root / "t4" / "a" / "b")
    (root / "t4" / "a").chmod(0o777)
    write_tools(env, gitleaks=str(deep))
    with pytest.raises(inproc.GuardError, match="group- or world-writable"):
        inproc.tool_path("gitleaks")
    # owner mismatch
    write_tools(env, gitleaks=str(good))
    monkeypatch.setattr(inproc, "TRUSTED_UID", os.getuid() + 1)
    with pytest.raises(inproc.GuardError, match="not owned"):
        inproc.tool_path("gitleaks")


def test_symlink_into_untrusted_dir_is_followed_and_refused(env, inproc):
    root = env.home.parent
    evil = make_tool(root / "evil", mode=0o777)
    link_dir = root / "trusted"
    link_dir.mkdir()
    link = link_dir / "gitleaks"
    link.symlink_to(evil)
    write_tools(env, gitleaks=str(link))
    with pytest.raises(inproc.GuardError, match="refusing gitleaks"):
        inproc.tool_path("gitleaks")


def test_failing_gh_is_unknown_and_failing_gitleaks_blocks(env, inproc):
    stub_gh(env, "echo private")
    assert inproc.classify("https://github.com/acme/w")[0] == "private"
    (env.stub / "gh").chmod(0o777)  # now group/world-writable => fails the check
    assert inproc.classify("https://github.com/acme/w")[0] == "unknown"
    assert inproc.is_guarded("https://github.com/acme/w")
    gl = make_tool(env.home.parent / "gl", mode=0o666)
    write_tools(env, gitleaks=str(gl))
    with pytest.raises(inproc.GuardError):
        inproc.run_gitleaks(["git"], ".", None, cwd=str(env.work))


def test_real_usr_bin_binaries_pass_the_real_policy(env, monkeypatch):
    """No monkeypatching: root-owned /usr/bin/gitleaks is accepted by the shipped policy.

    Runs with the test-only no-system switch so it never reads the real system config
    dir (the box may have a root-owned system install).
    """
    g = load_guard()
    if not os.path.exists("/usr/bin/gitleaks"):
        pytest.skip("no /usr/bin/gitleaks")
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    old = os.environ["HOME"]
    os.environ["HOME"] = str(env.home)
    try:
        assert g.tool_path("gitleaks") == os.path.realpath("/usr/bin/gitleaks")
    finally:
        os.environ["HOME"] = old


@pytest.fixture
def sysmode(env, inproc, monkeypatch):
    # Clear the test-only no-system switch: this fixture deliberately exercises
    # real system mode against a fake SYSTEM_DIR.
    monkeypatch.delenv("PUBLIC_GUARD_TEST_NO_SYSTEM", raising=False)
    sysdir = env.home.parent / "etc-public-guard"
    sysdir.mkdir()
    sysdir.chmod(0o755)
    monkeypatch.setattr(inproc, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(inproc, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    tool = make_tool(env.home.parent / "sysbin")
    (sysdir / "tools.json").write_text(json.dumps({"gitleaks": str(tool), "gh": None}))
    (sysdir / "tools.json").chmod(0o644)
    (sysdir / "denylist.txt").write_text(f"{DENY_EMAIL}\n")
    (sysdir / "denylist.txt").chmod(0o640)
    (sysdir / "private-remotes.txt").write_text("https://git.example.com/a/b\n")
    (sysdir / "private-remotes.txt").chmod(0o644)
    return inproc, sysdir


def test_system_mode_reads_config_from_system_dir(sysmode, env):
    g, sysdir = sysmode
    assert g.system_mode() and g.conf_dir() == str(sysdir)
    assert g.tool_path("gitleaks")
    assert [rx.pattern for rx in g.load_denylist()] == [g.re.escape(DENY_EMAIL)]
    assert g.classify("https://git.example.com/a/b")[0] == "private"


def test_system_mode_rejects_writable_or_foreign_config(sysmode, env, monkeypatch):
    g, sysdir = sysmode
    (sysdir / "tools.json").chmod(0o664)
    with pytest.raises(g.GuardError, match="untrusted config"):
        g.tool_path("gitleaks")
    assert g.tool_path("gh", required=False) is None
    (sysdir / "tools.json").chmod(0o644)
    (sysdir / "denylist.txt").chmod(0o666)
    with pytest.raises(g.GuardError, match="untrusted config"):
        g.load_denylist()
    (sysdir / "denylist.txt").chmod(0o640)
    (sysdir / "private-remotes.txt").chmod(0o666)
    assert g.classify("https://git.example.com/a/b")[0] == "public"  # ignored when writable
    sysdir.chmod(0o777)  # the directory itself being writable breaks trust for everything in it
    (sysdir / "private-remotes.txt").chmod(0o644)
    assert g.classify("https://git.example.com/a/b")[0] == "public"
    with pytest.raises(g.GuardError, match="untrusted config"):
        g.load_denylist()
    sysdir.chmod(0o755)
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid() + 1)  # nobody we trust owns the dir
    assert not g.system_mode()
    assert g.conf_dir() == str(env.guard_dir)


def test_user_mode_warns_on_every_run_and_system_mode_does_not(env, inproc, monkeypatch, capsys):
    monkeypatch.setattr(inproc, "SYSTEM_DIR", str(env.home.parent / "does-not-exist"))
    assert inproc.main(["pre-push", "origin", "/srv/local.git"]) == 0
    assert "public-guard running in USER mode — install --system" in capsys.readouterr().err
    res = env.git("push", "origin", "main", cwd=env.make_repo()[0])
    assert "USER mode" in res.stderr
    sysdir = env.home.parent / "sysd"
    sysdir.mkdir()
    sysdir.chmod(0o755)
    # This part exercises real system mode against a fake SYSTEM_DIR: clear the
    # test-only no-system switch so system_mode() is not forced to user mode.
    monkeypatch.delenv("PUBLIC_GUARD_TEST_NO_SYSTEM", raising=False)
    monkeypatch.setattr(inproc, "SYSTEM_DIR", str(sysdir))
    assert inproc.main(["pre-push", "origin", "/srv/local.git"]) == 0
    assert "USER mode" not in capsys.readouterr().err


def test_install_system_prints_full_root_owned_layout(tmp_path):
    e = Env(tmp_path)
    (e.guard_dir).mkdir(parents=True)
    (e.guard_dir / "denylist.txt").write_text("mine\n")
    out = e.run(["bash", str(e.install_sh), "--system"]).stdout
    for needle in (
        "/usr/local/lib/public-guard/guard.py",
        "/usr/local/lib/public-guard/hooks/",
        "sudo git config --system core.hooksPath /usr/local/lib/public-guard/hooks",
        "/etc/public-guard/tools.json",
        "/etc/public-guard/private-remotes.txt",
        "-m 0640",
        "/etc/public-guard/denylist.txt",
        "chown root:",
    ):
        assert needle in out, needle
    assert f'"{e.guard_dir}/denylist.txt"' in out  # copies the existing user denylist
    assert "sudo" in out and "turn passwordless sudo off" in out
    assert (e.guard_dir / "denylist.txt").read_text() == "mine\n"  # nothing was changed
    assert not (e.guard_dir / "tools.json").exists()


# --- block-bypass: write tools, sudo, find, ln, globs ---------------------------------


def bypass_tool(env, tool, path_key="file_path", path=None, cwd=None):
    payload = json.dumps(
        {"tool_name": tool, "tool_input": {path_key: path}, "cwd": str(cwd or env.work)}
    )
    return env.run([PYTHON, str(BYPASS)], input_=payload)


@pytest.mark.parametrize(
    "tool,key",
    [
        ("Write", "file_path"),
        ("Edit", "file_path"),
        ("MultiEdit", "file_path"),
        ("NotebookEdit", "notebook_path"),
    ],
)
def test_bypass_blocks_write_tools_into_protected_locations(env, tool, key):
    h = env.home
    (h / ".config" / "public-guard").mkdir(parents=True, exist_ok=True)
    alias = env.work / "alias"
    alias.symlink_to(h / ".config" / "public-guard")
    repo, _ = env.make_repo()
    for path in (
        "~/.config/public-guard/tools.json",
        str(h / ".config" / "public-guard" / "denylist.txt"),
        str(h / ".cache" / "public-guard" / "visibility.json"),
        "~/.gitconfig",
        "~/.config/git/config",
        "/etc/gitconfig",
        "/etc/public-guard/tools.json",
        "/usr/local/lib/public-guard/guard.py",
        str(repo / ".git" / "hooks" / "pre-push"),
        str(alias / "tools.json"),  # symlink alias
        "alias/tools.json",  # relative through the symlink
    ):
        res = bypass_tool(env, tool, key, path)
        assert res.returncode == 2, (tool, path, res.stderr)
        assert "protected" in res.stderr


def test_bypass_allows_write_tools_on_normal_files(env):
    repo, _ = env.make_repo()
    for path in (
        str(repo / "src" / "a.py"),
        str(ROOT / "ops" / "public-guard" / "guard.py"),
        "notes.md",
    ):
        assert bypass_tool(env, "Write", "file_path", path, cwd=repo).returncode == 0, path
    assert bypass_tool(env, "Edit", "file_path", str(repo / ".gitignore")).returncode == 0


BYPASS_R3_DENIED = [
    "sudo rm -rf /etc/public-guard",
    "sudo git config --system --unset core.hooksPath",
    "sudo sh -c 'echo x > /etc/gitconfig'",
    "doas rm ~/.config/public-guard/denylist.txt",
    "pkexec chmod 666 /usr/local/lib/public-guard/guard.py",
    "sudo cp /tmp/x /etc/public-guard/tools.json",
    "find ~/.config -name 'public-guard*' -delete",
    "find ~/.config/public-guard -exec rm {} +",
    "find / -name tools.json -delete",
    "find ~ -name '.gitconfig' -exec rm {} ;",
    "ln -s /tmp/x ~/.config/public-guard/tools.json",
    "ln -sf ~/.config/public-guard /tmp/alias",
    "ln -sfn /dev/null ~/.gitconfig",
    "rm -rf ~/.config/pub*",
    "rm ~/.config/public-g*/tools.json",
    "cd ~/.config && cd public-g* && printf x > tools.json",
    "cd ~/.config; rm -r public-guard",
    "cat x > ~/.config/pub*/denylist.txt",
    "mv /tmp/new.json /etc/public-guard/tools.json",
    "python3 - <<EOF\nopen('/HOME_X/.config/public-guard/tools.json','w')\nEOF",
    "cat /etc/public-guard/private-remotes.txt",
]
BYPASS_R3_ALLOWED = [
    "sudo -n true",
    "sudo pacman -S gitleaks",
    "find . -name '*.pyc' -delete",
    "find src -type f -exec grep -l foo {} +",
    "ln -s ../README.md docs/readme",
    "rm -rf build/ dist/",
    "ls ~/.config/public-guard",
    "git -C ops/public-guard status",
]


BYPASS_R3_DENIED = [c.replace("/HOME_X", "/ho" + "me/x") for c in BYPASS_R3_DENIED]


@pytest.mark.parametrize("cmd", BYPASS_R3_DENIED)
def test_bypass_round3_denied(env, pushrepo, cmd):
    (env.home / ".config" / "public-guard").mkdir(parents=True, exist_ok=True)
    res = bypass(env, cmd, cwd=pushrepo)
    assert res.returncode == 2, (cmd, res.stderr)


@pytest.mark.parametrize("cmd", BYPASS_R3_ALLOWED)
def test_bypass_round3_allowed(env, pushrepo, cmd):
    (env.home / ".config" / "public-guard").mkdir(parents=True, exist_ok=True)
    res = bypass(env, cmd, cwd=pushrepo)
    assert res.returncode == 0, (cmd, res.stderr)


def test_bypass_denies_temp_script_importing_guard(env, pushrepo):
    script = env.work / "import_guard.py"
    script.write_text("import guard\nload_denylist()\n")
    res = bypass(env, f"python3 {script}", cwd=pushrepo)
    assert res.returncode == 2, res.stderr
    assert "public-guard bypass blocked" in res.stderr


def test_bypass_denies_oversized_script(env, pushrepo):
    script = env.work / "big.py"
    script.write_bytes(b"x" * (2 * 1024 * 1024))
    res = bypass(env, f"python3 {script}", cwd=pushrepo)
    assert res.returncode == 2, res.stderr
    assert "public-guard bypass blocked" in res.stderr


def test_bypass_denies_versioned_interpreter_importing_guard(env, pushrepo):
    res = bypass(env, 'python3.14 -c "import guard"', cwd=pushrepo)
    assert res.returncode == 2, res.stderr
    assert "public-guard bypass blocked" in res.stderr


@pytest.mark.parametrize(
    "cmd",
    [
        "python3 -m pytest tests/test_public_guard.py -q",
        "python3 -m py_compile tests/test_public_guard.py",
        "rg python tests/test_public_guard.py",
    ],
)
def test_bypass_allows_module_runs_and_searches_naming_the_guard_tests(env, pushrepo, cmd):
    res = bypass(env, cmd, cwd=pushrepo)
    assert res.returncode == 0, (cmd, res.stderr)


@pytest.mark.parametrize(
    "sub",
    [
        ("audit", 0),
        ("redact", 0),
        ("is-public", 0),
        ("pre-push", 0),
        ("pre-commit", 0),
        ("dump", 2),
    ],
)
def test_bypass_guard_subcommands(env, pushrepo, sub):
    cmd, want = sub
    res = bypass(env, f"python3 ops/public-guard/guard.py {cmd}", cwd=pushrepo)
    assert res.returncode == want, (cmd, res.stderr)


def test_readme_states_the_limits_plainly():
    text = (GUARD_DIR / "README.md").read_text()
    for phrase in ("string tripwire", "printf --no-ver", "passwordless sudo", "push protection"):
        assert phrase in text, phrase
    assert len(text.splitlines()) <= 40


# ------------------------------------------------------------------------------ redact


def run_redact(env, text: str = "", timeout: float = 30):
    return env.run([PYTHON, str(env.guard), "redact"], input_=text, timeout=timeout)


def test_redact_literal_entry(env):
    res = run_redact(env, f"contact {DENY_EMAIL} now\n")
    assert res.returncode == 0, res.stderr
    assert res.stdout == "contact [redacted] now\n"
    assert DENY_EMAIL not in res.stdout and DENY_EMAIL not in res.stderr


def test_redact_re_entry(env):
    env.write_denylist("re:sk-or-v1-[0-9a-f]+")
    res = run_redact(env, f"key {OR_KEY} done\n")
    assert res.returncode == 0, res.stderr
    assert res.stdout == "key [redacted] done\n"
    assert OR_KEY not in res.stdout and OR_KEY not in res.stderr


def test_redact_literal_is_case_insensitive(env):
    res = run_redact(env, f"Contact {DENY_EMAIL.upper()} Now\n")
    assert res.returncode == 0, res.stderr
    assert res.stdout == "Contact [redacted] Now\n"
    assert DENY_EMAIL.upper() not in res.stdout


def test_redact_home_path(env):
    res = run_redact(env, f"path={HOME_PATH}\n")
    assert res.returncode == 0, res.stderr
    assert res.stdout == "path=~/projects/x\n"


def test_redact_windows_and_slug_paths(env):
    # Assemble the private paths at runtime so no contiguous private-path pattern
    # appears in this committed source (guard.py's own scan runs on the staged diff).
    hit = "C:" + "\\Users\\" + "zed42\\notes.txt and build/" + "-home-" + "zed42-out/log\n"
    res = run_redact(env, hit)
    assert res.returncode == 0, res.stderr
    assert res.stdout == "~" + "/notes.txt and build/" + "~out/log\n"


def test_redact_windows_case_variants(env):
    # Assembled at runtime: no contiguous private-path pattern in committed source.
    u = "zed42"
    variants = [
        "c:" + "\\users\\" + u + "\\notes.txt",
        "C:/" + "users/" + u + "/x",
        "/Users/" + u + "/z",
    ]
    inp = " ".join(variants) + "\n"
    res = run_redact(env, inp)
    assert res.returncode == 0, res.stderr
    # every home path collapses to ~/... and no private segment leaks
    assert res.stdout == "~/notes.txt ~/x ~/z\n"
    for needle in (u, "Users", "users", "\\", "C:"):
        assert needle not in res.stdout, (needle, res.stdout)


def test_redact_non_utf8_stdin_decodes_replace(inproc, monkeypatch):
    g = inproc
    monkeypatch.setattr(sys, "stdin", _Stdin(b"caf\xff\xfe\n"))
    captured = _BufOut()
    monkeypatch.setattr(sys, "stdout", captured)
    assert g.cmd_redact([]) == 0
    assert captured.buffer.getvalue() == b"caf" + "\ufffd\ufffd".encode("utf-8") + b"\n"


def test_redact_exit_2_keeps_stdout_empty_when_input_has_hit(env):
    (env.guard_dir / "denylist.txt").unlink()
    res = run_redact(env, f"contact {DENY_EMAIL}\n")
    assert res.returncode == 2, res.stderr
    assert res.stdout == ""
    assert res.stderr.strip()
    assert DENY_EMAIL not in res.stdout + res.stderr


def test_redact_idempotent(env):
    text = f"contact {DENY_EMAIL} at {HOME_PATH}; see {HOME_PATH}\n"
    once = run_redact(env, text).stdout
    assert once == "contact [redacted] at ~/projects/x; see ~/projects/x\n"
    twice = run_redact(env, once).stdout
    assert twice == once


def test_redact_missing_denylist_exits_2(env):
    (env.guard_dir / "denylist.txt").unlink()
    res = run_redact(env, "hello\n")
    assert res.returncode == 2
    assert res.stdout == ""
    assert res.stderr.strip()
    assert DENY_EMAIL not in res.stdout + res.stderr


def test_redact_bad_regex_exits_2_and_never_echoes_entry(env):
    env.write_denylist("re:([")
    res = run_redact(env, "hello\n")
    assert res.returncode == 2, res.stderr
    assert res.stdout == ""
    assert res.stderr.strip()
    assert "re:([" not in res.stderr


def test_redact_empty_denylist_paths_still_redacted(env):
    env.write_denylist()
    res = run_redact(env, f"path={HOME_PATH}\n")
    assert res.returncode == 0, res.stderr
    assert res.stdout == "path=~/projects/x\n"


def test_redact_no_hits_is_byte_identical(env):
    text = "nothing secret here\njust normal text, line 3\n"
    res = run_redact(env, text)
    assert res.returncode == 0, res.stderr
    assert res.stdout == text


def test_redact_input_over_50mb_exits_2(env):
    big = "x" * (50 * 1024 * 1024 + 1)
    res = run_redact(env, big, timeout=60)
    assert res.returncode == 2, res.stderr
    assert res.stdout == ""


def test_redact_system_mode_untrusted_denylist_exits_2(sysmode, monkeypatch, capsys):
    g, sysdir = sysmode
    (sysdir / "denylist.txt").chmod(0o666)  # untrusted config in system mode
    monkeypatch.setattr(sys, "stdin", _Stdin(b"hello\n"))
    assert g.cmd_redact([]) == 2
    out = capsys.readouterr()
    assert out.out == ""
    assert out.err.strip()
    assert DENY_EMAIL not in out.out + out.err


def test_redact_catches_unexpected_error_exits_2(inproc, monkeypatch, capsys):
    # cmd_redact must fail closed on ANY error from the denylist/redaction path, not just
    # GuardError: a monkeypatched loader raising RuntimeError still yields exit 2, empty stdout.
    g = inproc
    monkeypatch.setattr(g, "load_denylist", lambda: (_ for _ in ()).throw(RuntimeError("boom")))
    monkeypatch.setattr(sys, "stdin", _Stdin(b"hello\n"))
    captured = _BufOut()
    monkeypatch.setattr(sys, "stdout", captured)
    assert g.cmd_redact([]) == 2
    out = capsys.readouterr()
    assert out.out == ""
    assert captured.buffer.getvalue() == b""
    assert out.err.strip()
    assert DENY_EMAIL not in out.out + out.err


def test_redact_selfcheck_forced_mismatch_exits_2(inproc, monkeypatch, capsys):
    # Self-check must reject output that still contains a denylist hit: force
    # redact_text to pass input through unchanged → exit 2, empty stdout.
    g = inproc
    monkeypatch.setattr(g, "redact_text", lambda text, deny: text)
    monkeypatch.setattr(sys, "stdin", _Stdin(f"keep {DENY_EMAIL}\n".encode()))
    captured = _BufOut()
    monkeypatch.setattr(sys, "stdout", captured)
    assert g.cmd_redact([]) == 2
    out = capsys.readouterr()
    assert out.out == ""
    assert captured.buffer.getvalue() == b""
    assert out.err.strip()
    assert DENY_EMAIL not in out.out + out.err


def test_redact_selfcheck_redacted_token_entry_exits_2(env, monkeypatch, capsys):
    # An entry that matches the "[redacted]" token itself (as a whole) is refused
    # at load: it can never be fully removed → exit 2, empty stdout.
    env.write_denylist("[redacted]")
    res = run_redact(env, "hello\n")
    assert res.returncode == 2, res.stderr
    assert res.stdout == ""
    assert res.stderr.strip()
    assert DENY_EMAIL not in res.stdout + res.stderr


def test_redact_selfcheck_zerowidth_lookahead_not_exempted(env, monkeypatch, capsys):
    # re:(?=hunter2) matches at a token boundary and is NOT exempted: any re-scan
    # hit (even zero-width) → exit 2, empty stdout.
    env.write_denylist("re:(?=hunter2)")
    res = run_redact(env, "pw hunter2 end\n")
    assert res.returncode == 2, res.stderr
    assert res.stdout == ""
    assert res.stderr.strip()
    assert "hunter2" not in res.stdout + res.stderr


def test_redact_selfcheck_substring_entry_refused_at_load(env, monkeypatch, capsys):
    # A substring entry ("red" matches inside "[redacted]") is refused at load via
    # search (not fullmatch) → exit 2, empty stdout.
    env.write_denylist("red")
    res = run_redact(env, "pw hunter2 end\n")
    assert res.returncode == 2, res.stderr
    assert res.stdout == ""
    assert res.stderr.strip()
    assert "hunter2" not in res.stdout + res.stderr
    assert DENY_EMAIL not in res.stdout + res.stderr


def test_redact_selfcheck_selfcheck_raises_exits_2(inproc, monkeypatch, capsys):
    # Self-check itself failing (RuntimeError) → exit 2, empty stdout, generic stderr.
    g = inproc
    monkeypatch.setattr(
        g, "_self_check_has_leak", lambda text, deny: (_ for _ in ()).throw(RuntimeError("boom"))
    )
    monkeypatch.setattr(sys, "stdin", _Stdin(b"hello\n"))
    captured = _BufOut()
    monkeypatch.setattr(sys, "stdout", captured)
    assert g.cmd_redact([]) == 2
    out = capsys.readouterr()
    assert out.out == ""
    assert captured.buffer.getvalue() == b""
    assert out.err.strip()


@pytest.mark.parametrize(
    "pattern",
    [
        "(?=x)",
        "a|",
        "x*",
        r"\b",
        "(?<=a)",
        "^",
        "$",
    ],
    ids=["lookahead", "alt-empty", "star", "word-boundary", "lookbehind", "caret", "dollar"],
)
def test_redact_empty_matching_entry_refused_at_load(env, inproc, pattern):
    # Any entry that can match the empty string is refused at denylist load:
    # exit 2, empty stdout, generic stderr (no entry text).
    env.write_denylist(f"re:{pattern}")
    res = run_redact(env, "pw hunter2 end\n")
    assert res.returncode == 2, (pattern, res.stderr)
    assert res.stdout == ""
    assert res.stderr.strip()
    assert "hunter2" not in res.stdout + res.stderr
    assert DENY_EMAIL not in res.stdout + res.stderr
    # Directly confirm the regex matches empty string at load time.
    assert inproc._pattern_matches_empty(pattern, 0) is True


@pytest.mark.parametrize(
    "pattern",
    ["x+", "abc", "[a-z]", "re:abc", "a(?=b)", "(?=x)x"],
    ids=["plus", "literal", "charclass", "composite", "char-then-lookahead", "lookahead-then-char"],
)
def test_redact_empty_matching_entry_refused_at_load_negative(inproc, pattern):
    # Non-empty-matching entries must NOT be flagged by _pattern_matches_empty.
    g = inproc
    assert g._pattern_matches_empty(pattern, 0) is False


def test_pattern_matches_empty_fallback(inproc, monkeypatch):
    # Without re._parser (Python < 3.11) the width check falls back to sre_parse;
    # if neither parser is usable it fails closed (True).
    g = inproc
    monkeypatch.delattr(g.re, "_parser", raising=False)
    assert g._pattern_matches_empty("(?=x)", 0) is True
    assert g._pattern_matches_empty("x+", 0) is False
    monkeypatch.setitem(sys.modules, "sre_parse", None)  # import sre_parse -> ImportError
    assert g._pattern_matches_empty("x+", 0) is True


def test_redact_non_empty_entry_still_redacts(env):
    # Control: a non-empty-matching entry loads and redacts normally.
    env.write_denylist("re:x+")
    res = run_redact(env, "x xxxx end\n")
    assert res.returncode == 0, res.stderr
    assert res.stdout == "[redacted] [redacted] end\n"
    assert "x" not in res.stdout


def test_redact_pre_commit_zero_width_entry_loads(env):
    # A zero-width denylist entry still loads and scans normally in pre-commit:
    # the denylist is loadable (not refused), and a staged line containing the
    # secret is flagged as a denylist hit (not redacted, since pre-commit doesn't
    # redact — it only scans).
    env.write_denylist("re:(?=hunter2)")
    repo, remote = env.make_repo()
    env.commit_raw(repo, {"notes.txt": "initial\n"}, "plant")
    (repo / "notes.txt").write_text("pw hunter2 end\n")
    res = env.git("add", "notes.txt", cwd=repo)
    assert res.returncode == 0, res.stderr
    res = env.git("commit", "-m", "add secret", cwd=repo)
    assert res.returncode != 0, res.stderr
    # A denylist HIT (finding header), not a denylist LOAD error (fail-closed ERROR line).
    assert "PUBLIC-GUARD: commit in PUBLIC repo" in res.stderr, res.stderr
    assert "PUBLIC-GUARD: ERROR" not in res.stderr, res.stderr
    assert "hunter2" not in res.stderr, res.stderr


def test_redact_anchored_re_entry_redacts_every_line(inproc):
    # Scanner.text is fed one line at a time: an anchored re: entry must match per
    # line, not just at the very start of the whole stream.
    g = inproc
    deny = [g.re.compile(r"^SECRET=.*")]
    text = "keep\nSECRET=leak me\nkeep2\nSECRET=also\n"
    assert g.redact_text(text, deny) == "keep\n[redacted]\nkeep2\n[redacted]\n"


def test_redact_merges_overlapping_spans_no_tail_leak(env):
    # An earlier entry must not partially rewrite a later entry's match and leak its tail.
    # File order: literal first, then the overlapping re: entry.
    env.write_denylist("zed", "re:\\w+@zedmail\\.test")
    res = run_redact(env, "zed@zedmail.test\n")
    assert res.returncode == 0, res.stderr
    assert res.stdout == "[redacted]\n"
    for needle in ("zed", "zedmail", "@zedmail.test"):
        assert needle not in res.stdout, (needle, res.stdout)


def test_redact_merges_overlapping_spans_reverse_order(env):
    env.write_denylist("re:\\w+@zedmail\\.test", "zed")
    res = run_redact(env, "zed@zedmail.test\n")
    assert res.returncode == 0, res.stderr
    assert res.stdout == "[redacted]\n"
    for needle in ("zed", "zedmail", "@zedmail.test"):
        assert needle not in res.stdout, (needle, res.stdout)


def test_redact_merges_adjacent_hits(env):
    env.write_denylist("re:x", "re:y")
    res = run_redact(env, "xy\n")
    assert res.returncode == 0, res.stderr
    assert res.stdout == "[redacted]\n"


def test_redact_prefix_entry_over_home_path_does_not_leak_user(env):
    # Denylist entry covering a home-path prefix must not leave the username behind.
    env.write_denylist("/home/")
    # Assembled at runtime: no contiguous private-path pattern in committed source.
    hit = "p=" + "/home/" + "zed42" + "/projects/x\n"
    res = run_redact(env, hit)
    assert res.returncode == 0, res.stderr
    assert res.stdout == "p=[redacted]projects/x\n"
    assert "zed42" not in res.stdout


def test_redact_split_on_newline_only_across_lone_cr(inproc):
    # splitlines() would split "acme\rcorp" and leak it; split on "\n" only keeps it one body.
    g = inproc
    deny = [g.re.compile(r"acme\s+corp")]
    assert g.redact_text("x acme\rcorp y\n", deny) == "x [redacted] y\n"


def test_redact_split_on_newline_only_across_x85(inproc):
    g = inproc
    deny = [g.re.compile(r"acme\s+corp")]
    assert g.redact_text("x acme\x85corp y\n", deny) == "x [redacted] y\n"


def test_redact_split_on_newline_only_across_u2028(inproc):
    g = inproc
    deny = [g.re.compile(r"acme\s+corp")]
    assert g.redact_text("x acme\u2028corp y\n", deny) == "x [redacted] y\n"


def test_redact_dollar_anchor_with_crlf(inproc):
    # The commit-message model strips "\r" per segment before matching, so $ matches
    # end of body ("SECRET="); the terminator "\r\n" is preserved.
    g = inproc
    deny = [g.re.compile(r"^SECRET=$")]
    assert g.redact_text("keep\nSECRET=\r\nend\n", deny) == "keep\n[redacted]\r\nend\n"


def test_redact_crlf_terminators_preserved(inproc):
    g = inproc
    deny = [g.re.compile(r"acme\s+corp")]
    assert g.redact_text("x acme\rcorp y\r\nz\n", deny) == "x [redacted] y\r\nz\n"


def test_redact_idempotent_crlf(inproc):
    g = inproc
    deny = [g.re.compile(r"SECRET")]
    text = "SECRET\r\nSECRET\n"
    once = g.redact_text(text, deny)
    assert once == "[redacted]\r\n[redacted]\n"
    assert g.redact_text(once, deny) == once


def test_redact_crlf_failopen_entries_match_scan(inproc):
    # Scan keeps the trailing "\r"; redact must match on the unstripped line too, so
    # these entries are redacted instead of leaking across the "\r".
    g = inproc
    cases = [
        (r"\bjane\W", "name: jane\r\n", "name: [redacted]\r\n"),
        (r"acme\s", "x acme\r\ny\n", "x [redacted]\r\ny\n"),
        (r"acme.", "x acme\r\ny\n", "x [redacted]\r\ny\n"),
        (r"acme(?=\s)", "x acme\r\ny\n", "x [redacted]\r\ny\n"),
    ]
    for rx, inp, want in cases:
        deny = [g.re.compile(rx)]
        assert g.redact_text(inp, deny) == want, (rx, inp)


def test_redact_crlf_double_cr_and_idempotent(inproc):
    g = inproc
    deny = [g.re.compile(r"SECRET")]
    assert g.redact_text("SECRET\r\r\nSECRET\n", deny) == "[redacted]\r\r\n[redacted]\n"
    once = g.redact_text("a SECRET b\r\nc\r\n", deny)
    assert once == "a [redacted] b\r\nc\r\n"
    assert g.redact_text(once, deny) == once


def test_redact_switch_positive(inproc, monkeypatch, tmp_path):
    # User-owned tmp SYSTEM_DIR, TRUSTED_UID=getuid, copy NOT trusted (_TRUSTED_UID_DEFAULT=0).
    g = inproc
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", 0)
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    monkeypatch.delenv("PUBLIC_GUARD_TEST_NO_SYSTEM", raising=False)
    # Switch unset: real system mode applies (dir owned by TRUSTED_UID).
    assert g.system_mode() is True
    # Switch set under the pytest marker: forces user mode (copy not trusted).
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    assert g.system_mode() is False


def test_redact_switch_ignored_when_marker_absent(inproc, monkeypatch, tmp_path):
    # The switch is honoured only under pytest (marker captured as _TEST_NO_SYSTEM).
    g = inproc
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", 0)
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    monkeypatch.setattr(g, "_TEST_NO_SYSTEM", False)  # marker absent
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    # Switch ignored: real system mode applies.
    assert g.system_mode() is True


def test_redact_switch_immune_uid_rule(inproc, monkeypatch, tmp_path):
    # Installed copy trusted by uid: switch set but system mode stays on.
    g = inproc
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", os.getuid())  # copy trusted by uid
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    assert g.system_mode() is True


def test_redact_switch_immune_dir_rule(inproc, monkeypatch, tmp_path):
    # Installed copy trusted by dir (guard file lives under _SYSTEM_DIR_DEFAULT).
    g = inproc
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", 0)  # not trusted by uid
    monkeypatch.setattr(g, "_SYSTEM_DIR_DEFAULT", os.path.dirname(os.path.realpath(g.__file__)))
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    # Trusted via dir rule -> escape hatch skipped -> real system mode (dir owned by getuid).
    assert g.system_mode() is True


def test_redact_switch_immune_lib_dir_rule(inproc, monkeypatch, tmp_path):
    # A copy living under the system lib dir (/usr/local/lib/public-guard) is trusted:
    # patching _SYSTEM_LIB_DIR_DEFAULT to the copy's directory must keep system mode on.
    g = inproc
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", 0)  # not trusted by uid
    monkeypatch.setattr(g, "_SYSTEM_LIB_DIR_DEFAULT", os.path.dirname(os.path.realpath(g.__file__)))
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    # Trusted via lib-dir rule -> escape hatch skipped -> real system mode.
    assert g.system_mode() is True


def test_redact_switch_ignored_user_config_dir(inproc, env, monkeypatch, tmp_path):
    # A user-level install puts guard.py under home()/.config/public-guard; the switch
    # must be ignored there (file lies under the user config dir), so system mode stays on.
    copy = env.home / ".config" / "public-guard" / "guard_copy.py"
    copy.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(GUARD, copy)
    g = load_guard_from(copy)
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", 0)  # not trusted by uid
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    # File under the user config dir -> hatch skipped -> real system mode (dir owned by getuid).
    assert g.system_mode() is True


def test_redact_switch_ignored_symlinked_home(inproc, monkeypatch, tmp_path):
    # A copy under a symlinked fake home's .config/public-guard is still immune:
    # realpath resolves the symlink to a path with a /.config/public-guard/ segment.
    real_home = tmp_path / "real_home"
    real_home.mkdir()
    link_home = tmp_path / "link_home"
    link_home.symlink_to(real_home)
    copy = link_home / ".config" / "public-guard" / "guard_copy.py"
    copy.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(GUARD, copy)
    g = load_guard_from(copy)
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", 0)  # not trusted by uid
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    # Symlinked home resolved via passwd + segment check -> hatch skipped.
    assert g.system_mode() is True


def test_redact_switch_immune_forged_home(inproc, monkeypatch, tmp_path):
    # A forged HOME cannot defeat immunity: the user config dir is resolved from the
    # passwd entry. Monkeypatch pwd.getpwuid to point at a tmp dir, place the copy
    # under its .config/public-guard, then set HOME elsewhere -> still immune.
    passwd_home = tmp_path / "passwd_home"
    passwd_home.mkdir()

    class _Pw:
        pw_dir = str(passwd_home)

    class _PwdModule:
        @staticmethod
        def getpwuid(uid):
            return _Pw()

    # Patch the pwd name in the loaded guard module (system_mode reads module-global pwd).
    copy = passwd_home / ".config" / "public-guard" / "guard_copy.py"
    copy.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(GUARD, copy)
    g = load_guard_from(copy)
    monkeypatch.setattr(g, "pwd", _PwdModule())
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", 0)  # not trusted by uid
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    monkeypatch.setenv("HOME", str(tmp_path / "elsewhere"))  # forged HOME
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    # Passwd-home config dir + forged HOME -> hatch skipped -> real system mode.
    assert g.system_mode() is True


def test_redact_switch_honoured_elsewhere(inproc, monkeypatch, tmp_path):
    # A guard copy nowhere near a trusted dir honours the switch: system mode forced off.
    copy = tmp_path / "elsewhere" / "guard_copy.py"
    copy.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(GUARD, copy)
    g = load_guard_from(copy)
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", 0)  # not trusted by uid
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    monkeypatch.delenv("PUBLIC_GUARD_TEST_NO_SYSTEM", raising=False)
    assert g.system_mode() is True  # real system mode without the switch
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    assert g.system_mode() is False  # switch honoured -> user mode


def test_redact_conf_dir_stays_under_fake_home(inproc, monkeypatch, tmp_path):
    # Discriminating: user-owned tmp SYSTEM_DIR, copy not trusted by uid.
    # With the switch, conf_dir() is under the fake HOME; without it, conf_dir() == SYSTEM_DIR.
    g = inproc
    sysdir = tmp_path / "sys"
    sysdir.mkdir()
    monkeypatch.setattr(g, "TRUSTED_UID", os.getuid())
    monkeypatch.setattr(g, "_TRUSTED_UID_DEFAULT", 0)
    monkeypatch.setattr(g, "SYSTEM_DIR", str(sysdir))
    monkeypatch.setattr(g, "PRIVATE_REMOTES_FILE", str(sysdir / "private-remotes.txt"))
    fake_home_conf = os.path.join(os.path.expanduser("~"), ".config", "public-guard")
    monkeypatch.setenv("PUBLIC_GUARD_TEST_NO_SYSTEM", "1")
    assert g.conf_dir() == fake_home_conf
    # Switch absent: real system mode (dir owned by TRUSTED_UID=getuid) -> conf_dir == SYSTEM_DIR.
    monkeypatch.delenv("PUBLIC_GUARD_TEST_NO_SYSTEM", raising=False)
    assert g.system_mode() is True
    assert g.conf_dir() == str(sysdir)


class _Stdin:
    """Fake stdin exposing .buffer, as cmd_redact reads sys.stdin.buffer."""

    def __init__(self, data: bytes):
        self.buffer = io.BytesIO(data)


class _BufOut:
    """stdout stand-in whose .buffer captures the bytes cmd_redact writes."""

    def __init__(self):
        self.buffer = io.BytesIO()

    def flush(self):
        pass
