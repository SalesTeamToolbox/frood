"""CLI tests for bin/frood-learn.mjs (/frood-learn). Runs the real script via node."""

import datetime
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import uuid
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "bin" / "frood-learn.mjs"
WRAPPER = REPO / "bin" / "frood-learn"

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


def run(args, home, cwd=None, script=SCRIPT, extra_env=None):
    env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home)}
    env.pop("OPENCODE_SESSION_ID", None)
    env.pop("CLAUDE_CODE_SESSION_ID", None)
    env.update(extra_env or {})
    return subprocess.run(
        ["node", str(script), *args],
        capture_output=True,
        text=True,
        cwd=str(cwd or home),
        env=env,
        timeout=60,
    )


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
def fixture_home(tmp_path):
    """A HOME with a small desk-daemon log, one stream, one peer-mail file and one receipt."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "streams").mkdir()
    (orch / "peer-mail").mkdir()
    (orch / "desk-daemon" / "daemon.log").write_text(
        "\n".join(
            ["t1 verdict-failed ticket-a"] * 3
            + ["t2 worker-timeout ticket-b"] * 2
            + ["t3 desk restarted"] * 4
        )
        + "\n"
    )
    (orch / "streams" / "fx.json").write_text(
        json.dumps(
            {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"}
        )
    )
    mailbox = home / ".local" / "share" / "opencode-peer-mail"
    mailbox.mkdir(parents=True)
    db = sqlite3.connect(mailbox / "mailbox.db")
    try:
        db.executescript(
            """
            CREATE TABLE messages (
              id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL,
              from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '',
              to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL
            );
            CREATE TABLE peers (
              session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude',
              title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '',
              branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL,
              last_seen INTEGER NOT NULL
            );
            """
        )
        db.executemany(
            "INSERT INTO messages (id, ts, from_session, to_session, subject, body, status, expires_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ("m1", 1000, "desk-daemon", "owner", "s", "b", "unread", 9999999999),
                ("m2", 2000, "desk-daemon", "owner", "s", "b", "read", 9999999999),
                ("m3", 3000, "desk-daemon", "owner", "s", "b", "acked", 9999999999),
            ],
        )
        db.commit()
    finally:
        db.close()
    proj = home / "proj"
    rep = proj / ".opencode" / "reports" / "fx"
    rep.mkdir(parents=True)
    (rep / "worker-r1.md.receipt.json").write_text(
        json.dumps({"tokens": {"input": 400, "output": 300}, "seconds": 120, "max_silence_s": 30})
    )
    (rep / "critic-r1.md").write_text("verdict: APPROVED\n")
    (rep / "critic-r2.md").write_text("verdict: APPROVED\n")
    # The stream's own escalations, and its events pointing at its run dir (how a receipt maps to a stream).
    esc = [("fx", "verdict-failed /x/a.md")] * 3 + [("fx", "ESCALATE worker-timeout /x/b.md")] * 2
    esc += [("fx", "ESCALATE worker-no_pool /x/c.md")]
    # Another stream's escalations and receipt: a review of fx must count none of them.
    esc += [("other", "ESCALATE worker-error /y/d.md")] * 5 + [
        ("other", "verdict-failed /y/e.md")
    ] * 4
    (orch / "desk-daemon" / "escalations.jsonl").write_text(
        "\n".join(json.dumps({"stream": s, "key": "k", "reason": r}) for s, r in esc) + "\n"
    )
    (orch / "streams" / "fx.events.jsonl").write_text(
        json.dumps(
            {"key": "run:fx/worker-r1:done", "kind": "run-done", "out": str(rep / "worker-r1.md")}
        )
        + "\n"
    )
    other = proj / ".opencode" / "reports" / "other-ticket"
    other.mkdir(parents=True)
    (other / "worker-r1.md.receipt.json").write_text(
        json.dumps(
            {"tokens": {"input": 9000, "output": 9000}, "seconds": 999, "max_silence_s": 600}
        )
    )
    return home, proj


def _report(home, proj, phase, name="out.json"):
    out = home / name
    r = run(["fx", "--phase", str(phase), "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    return json.loads(out.read_text())


def test_help_lists_phases(tmp_path):
    r = run(["--help"], tmp_path)
    assert r.returncode == 0
    for n in "12345":
        assert f"  {n}  " in r.stdout


def test_bad_phase_exits_nonzero(tmp_path):
    r = run(["fx", "--phase", "9"], tmp_path)
    assert r.returncode != 0
    assert "--phase must be" in r.stderr


def test_phase1_findings_reflect_fixture(fixture_home):
    home, proj = fixture_home
    rep = _report(home, proj, 1)
    details = {f["focus"]: f for f in rep["findings"]}
    lat = details["message latency"]
    assert "3 message(s)" in lat["detail"]
    assert "1 unread, 1 read-not-acked, 1 acked" in lat["detail"]
    assert "4 desk daemon log line" in details["desk daemon stability"]["detail"]
    assert "2 critic round file" in details["worker-critic round efficiency"]["detail"]
    # No unmeasured claim is labelled as session data.
    for f in rep["findings"]:
        if f["source"] == "session-data":
            assert "drift observed" not in f["detail"]


def test_phase2_findings_reflect_fixture(fixture_home):
    home, proj = fixture_home
    rep = _report(home, proj, 2)
    text = {f["focus"]: f["detail"] for f in rep["findings"]}
    assert text["verdict failed"].startswith("3 occurrences")
    assert text["worker timeout"].startswith("2 occurrences")
    all_details = [f["detail"] for f in rep["findings"]]
    assert any(
        "Analyzed 1 worker receipts: 700 tokens, 120s total, max silence 30s" in d
        for d in all_details
    )
    assert any("2 critic round file" in d for d in all_details)


def test_phase2_counts_only_the_reviewed_stream(fixture_home):
    """Another stream's escalations and receipts never leak into this stream's review."""
    home, proj = fixture_home
    rep = _report(home, proj, 2)
    text = {f["focus"]: f["detail"] for f in rep["findings"]}
    assert text["verdict failed"].startswith("3 occurrences"), "the other stream's 4 are not added"
    assert "worker error" not in text, "worker-error happened only on the other stream"
    assert text["worker no pool"].startswith("1 occurrences"), "no_pool escalations are counted"
    assert 'on stream "fx"' in text["verdict failed"]
    assert all("9000" not in f["detail"] and "999s" not in f["detail"] for f in rep["findings"])


def test_phase3_no_invented_numbers(fixture_home):
    home, proj = fixture_home
    rep = _report(home, proj, 3)
    by_focus = {f["focus"]: f for f in rep["findings"]}
    depth = by_focus["subagent orchestration depth"]
    assert depth["source"] == "heuristic"
    assert "2.3" not in depth["detail"]
    assert "Avg worker time: 2.0m" in by_focus["end-to-end cycle time"]["detail"]
    assert "2 critic round file" in by_focus["critic round efficiency"]["detail"]


def test_propose_without_api_fails_cleanly(fixture_home):
    home, proj = fixture_home
    port = _free_port()
    r = run(
        ["fx", "--phase", "2", "--no-mcp", "--propose", "--report", str(home / "p.json")],
        home,
        cwd=proj,
        extra_env={"FROOD_API_URL": f"http://127.0.0.1:{port}"},
    )
    assert r.returncode != 0
    assert "community PR API is not deployed in this Frood; proposal not sent" in r.stderr
    assert "at " not in r.stderr.replace("at least", "")  # no stack trace


def test_propose_with_no_findings_sends_nothing(tmp_path):
    port = _free_port()
    r = run(
        ["s1", "--phase", "1", "--no-mcp", "--propose", "--report", str(tmp_path / "e.json")],
        tmp_path,
        extra_env={"FROOD_API_URL": f"http://127.0.0.1:{port}"},
    )
    assert r.returncode != 0
    assert "no findings eligible to propose; nothing sent" in r.stderr
    assert "frood-learn failed" not in r.stderr


# ---------------------------------------------------------------------------
# learn-runs: per-run opencode join (start delay, after-kill, long tool calls)
# ---------------------------------------------------------------------------


def _epoch_ms(iso):
    return int(datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)


def _build_learn_runs_fixture(home):
    """Build a HOME with opencode.db + a stream whose events join runs to sessions."""
    import sqlite3

    orch = home / ".config" / "orchestrator"
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "streams").mkdir()
    db_dir = home / ".local" / "share" / "opencode"
    db_dir.mkdir(parents=True)
    db_path = db_dir / "opencode.db"

    con = sqlite3.connect(db_path)
    cur = con.cursor()
    cur.execute(
        "CREATE TABLE session_message("
        "id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, "
        "seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)"
    )
    cur.execute(
        "CREATE TABLE session_part("
        "message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, "
        "type text NOT NULL, call_id text, time_created integer NOT NULL, "
        "time_updated integer NOT NULL, data text NOT NULL)"
    )
    con.commit()

    stream = "lr"
    (orch / "streams" / f"{stream}.json").write_text(
        json.dumps(
            {"name": stream, "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"}
        )
    )

    def part_data(name, command, created_ms, completed_ms=None):
        call_id = "call-" + name
        payload = {
            "type": "tool",
            "id": call_id,
            "name": name,
            "state": {
                "status": "completed" if completed_ms is not None else "running",
                "input": {"command": command},
                "time": {
                    "created": created_ms,
                    **({"completed": completed_ms} if completed_ms is not None else {}),
                },
            },
        }
        return json.dumps(payload)

    return con, cur, stream, db_path, part_data


def _write_stream_events(orch, stream, events):
    (orch / "streams" / f"{stream}.events.jsonl").write_text(
        "\n".join(json.dumps(e) for e in events) + "\n"
    )


def _report_phase2(home, stream="lr", name="out.json"):
    out = home / name
    r = run([stream, "--phase", "2", "--no-mcp", "--report", str(out)], home, cwd=home)
    assert r.returncode == 0, r.stderr
    return json.loads(out.read_text())


def test_learn_runs_start_delay_finding(tmp_path):
    home = tmp_path / "home"
    con, cur, stream, db_path, part_data = _build_learn_runs_fixture(home)
    orch = home / ".config" / "orchestrator"

    queued_iso = "2026-11-24T15:14:00Z"
    queued_ms = _epoch_ms(queued_iso)
    done_iso = "2026-11-24T16:43:00Z"
    done_ms = _epoch_ms(done_iso)
    session = "ses_delay"

    # First session message 30 min after queued.
    cur.execute(
        "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?)",
        ("m1", session, "user", 1, queued_ms + 30 * 60 * 1000, queued_ms + 30 * 60 * 1000, "{}"),
    )
    con.commit()

    _write_stream_events(
        orch,
        stream,
        [
            {
                "key": f"run:{stream}/r1:queued",
                "kind": "queued",
                "at": queued_iso,
                "run": f"{stream}/r1",
                "out": "out1",
            },
            {
                "key": f"run:{stream}/r1:done",
                "kind": "run-done",
                "at": done_iso,
                "run": f"{stream}/r1",
                "outcome": "timeout",
                "exit": 1,
                "session": session,
            },
        ],
    )

    rep = _report_phase2(home, stream)
    details = {f["focus"]: f["detail"] for f in rep["findings"]}
    sd = details.get("start delay", "")
    assert "waited 30 min before opencode got its prompt" in sd, sd


def test_learn_runs_after_kill_finding(tmp_path):
    home = tmp_path / "home"
    con, cur, stream, db_path, part_data = _build_learn_runs_fixture(home)
    orch = home / ".config" / "orchestrator"

    done_iso = "2026-11-24T16:43:00Z"
    done_ms = _epoch_ms(done_iso)
    session = "ses_kill"
    five_after = done_ms + 5 * 60 * 1000

    # Three tool parts 5 min after run-done; one is a shell git commit.
    cur.execute(
        "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?)",
        ("m1", session, "user", 1, done_ms - 60000, done_ms - 60000, "{}"),
    )
    cur.execute(
        "INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?,?)",
        (
            "m1",
            session,
            1,
            "tool",
            "c1",
            five_after,
            five_after,
            part_data("shell", "echo hi", five_after, five_after),
        ),
    )
    cur.execute(
        "INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?,?)",
        (
            "m1",
            session,
            2,
            "tool",
            "c2",
            five_after + 1000,
            five_after + 1000,
            part_data("shell", "cd /wt && git commit -m x", five_after + 1000, five_after + 1000),
        ),
    )
    cur.execute(
        "INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?,?)",
        (
            "m1",
            session,
            3,
            "tool",
            "c3",
            five_after + 2000,
            five_after + 2000,
            part_data("shell", "npm test", five_after + 2000, five_after + 2000),
        ),
    )
    con.commit()

    _write_stream_events(
        orch,
        stream,
        [
            {
                "key": f"run:{stream}/r1:queued",
                "kind": "queued",
                "at": "2026-11-24T15:14:00Z",
                "run": f"{stream}/r1",
                "out": "out1",
            },
            {
                "key": f"run:{stream}/r1:done",
                "kind": "run-done",
                "at": done_iso,
                "run": f"{stream}/r1",
                "outcome": "timeout",
                "exit": 1,
                "session": session,
            },
        ],
    )

    rep = _report_phase2(home, stream)
    details = {f["focus"]: f["detail"] for f in rep["findings"]}
    ak = details.get("after-kill activity", "")
    assert "agent kept working" in ak and "3 tool calls" in ak and "git commit" in ak, ak


def test_learn_runs_after_kill_resume_not_counted(tmp_path):
    """Parts after a later queued resume of the same session are NOT after-kill."""
    home = tmp_path / "home"
    con, cur, stream, db_path, part_data = _build_learn_runs_fixture(home)
    orch = home / ".config" / "orchestrator"

    done_iso = "2026-11-24T16:43:00Z"
    done_ms = _epoch_ms(done_iso)
    resume_iso = "2026-11-24T17:00:00Z"
    resume_ms = _epoch_ms(resume_iso)
    session = "ses_resume"
    after_resume = resume_ms + 2 * 60 * 1000

    cur.execute(
        "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?)",
        ("m1", session, "user", 1, done_ms - 60000, done_ms - 60000, "{}"),
    )
    cur.execute(
        "INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?,?)",
        (
            "m1",
            session,
            1,
            "tool",
            "c1",
            after_resume,
            after_resume,
            part_data("shell", "echo resumed", after_resume, after_resume),
        ),
    )
    con.commit()

    _write_stream_events(
        orch,
        stream,
        [
            {
                "key": f"run:{stream}/r1:queued",
                "kind": "queued",
                "at": "2026-11-24T15:14:00Z",
                "run": f"{stream}/r1",
                "out": "out1",
            },
            {
                "key": f"run:{stream}/r1:done",
                "kind": "run-done",
                "at": done_iso,
                "run": f"{stream}/r1",
                "outcome": "timeout",
                "exit": 1,
                "session": session,
            },
            # A later queued resume naming the same session bounds the after-kill window.
            {
                "key": f"run:{stream}/r2:queued",
                "kind": "queued",
                "at": resume_iso,
                "run": f"{stream}/r2",
                "out": "out2",
                "session": session,
            },
        ],
    )

    rep = _report_phase2(home, stream)
    details = {f["focus"]: f["detail"] for f in rep["findings"]}
    assert "after-kill activity" not in details, details


def test_learn_runs_long_tool_finding(tmp_path):
    home = tmp_path / "home"
    con, cur, stream, db_path, part_data = _build_learn_runs_fixture(home)
    orch = home / ".config" / "orchestrator"

    done_iso = "2026-11-24T16:43:00Z"
    done_ms = _epoch_ms(done_iso)
    session = "ses_long"
    start = done_ms - 20 * 60 * 1000
    end = start + 10 * 60 * 1000  # 10 min shell part

    cur.execute(
        "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?)",
        ("m1", session, "user", 1, start - 60000, start - 60000, "{}"),
    )
    cur.execute(
        "INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES(?,?,?,?,?,?,?,?)",
        (
            "m1",
            session,
            1,
            "tool",
            "c1",
            start,
            end,
            part_data(
                "shell", "cd /tmp && node --test orchestrator/tests/ 2>&1 | tail -60", start, end
            ),
        ),
    )
    con.commit()

    _write_stream_events(
        orch,
        stream,
        [
            {
                "key": f"run:{stream}/r1:queued",
                "kind": "queued",
                "at": "2026-11-24T15:14:00Z",
                "run": f"{stream}/r1",
                "out": "out1",
            },
            {
                "key": f"run:{stream}/r1:done",
                "kind": "run-done",
                "at": done_iso,
                "run": f"{stream}/r1",
                "outcome": "timeout",
                "exit": 1,
                "session": session,
            },
        ],
    )

    rep = _report_phase2(home, stream)
    details = {f["focus"]: f["detail"] for f in rep["findings"]}
    lt = details.get("long tool call", "")
    assert "ran 10 min" in lt, lt


def test_learn_runs_no_db_unchanged(tmp_path):
    """No opencode.db at all → phase 2 output identical to today's fixture (no new findings, no crash)."""
    home = tmp_path / "home"
    # Deliberately do NOT create opencode.db.
    orch = home / ".config" / "orchestrator"
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "streams").mkdir()
    (orch / "streams" / "lr.json").write_text(
        json.dumps(
            {"name": "lr", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"}
        )
    )
    (orch / "streams" / "lr.events.jsonl").write_text(
        json.dumps(
            {
                "key": "run:lr/r1:queued",
                "kind": "queued",
                "at": "2026-11-24T15:14:00Z",
                "run": "lr/r1",
                "out": "out1",
            }
        )
        + "\n"
        + json.dumps(
            {
                "key": "run:lr/r1:done",
                "kind": "run-done",
                "at": "2026-11-24T16:43:00Z",
                "run": "lr/r1",
                "outcome": "timeout",
                "exit": 1,
                "session": "ses_x",
            }
        )
        + "\n"
    )

    rep = _report_phase2(home, "lr")
    focuses = {f["focus"] for f in rep["findings"]}
    assert "start delay" not in focuses
    assert "after-kill activity" not in focuses
    assert "long tool call" not in focuses


def test_wrapper_works_through_symlink(tmp_path):
    link = tmp_path / "frood-learn-link"
    link.symlink_to(WRAPPER)
    r = run(["--help"], tmp_path, script=link)
    assert r.returncode == 0
    assert "Phases:" in r.stdout


# ------------------------------------------------------------------ children fixtures

FIXTURES = REPO / "tests" / "fixtures" / "frood_learn"
GOLDEN = FIXTURES.parent / "learn" / "golden-children.json"

# Synthetic fixture tree for the M1c-ii sweep CLI: a fake HOME carrying every
# learn source (CC transcripts incl. a subagent and a custom-title line,
# opencode.db and mailbox.db built by the test, stream events/acks, escalations,
# one board ticket, one receipt, plus a Vault/ dir and a scratch project).
SWEEP_FIXTURE = REPO / "tests" / "fixtures" / "learn" / "sweep"
SWEEP_GOLDEN = REPO / "tests" / "fixtures" / "learn" / "sweep-golden.json"
SWEEP_SINCE = "2026-01-01T00:00:00Z"
SWEEP_UNTIL = "2026-01-02T00:00:00Z"
SWEEP_SOURCES = {"cc", "oc", "peer", "stream", "desk", "board", "receipt"}

# Volatile report fields -> stable tokens, so the golden is regression-stable.
ISO_TS_RE = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?")
DURATION_RE = re.compile(r"\d+(?:m|s|ms)\b")


def _normalise(node, home_str):
    """Map volatile report fields to stable tokens so the golden compares equal
    across runs (absolute tmp paths, ISO timestamps, durations/elapsed)."""
    if isinstance(node, dict):
        return {k: _normalise(v, home_str) for k, v in node.items()}
    if isinstance(node, list):
        return [_normalise(v, home_str) for v in node]
    if isinstance(node, str):
        s = node.replace(home_str, "<HOME>")
        s = ISO_TS_RE.sub("<TS>", s)
        s = DURATION_RE.sub("<N>", s)
        return s
    return node


@pytest.fixture
def fixture_children_home(tmp_path):
    """A HOME whose stream fx has three children:
    - 1 OpenCode worker (ses_ id on a stream event, opencode.db transcript)
    - 1 Claude Code subagent (agent-*.jsonl under the orchestrator session's subagents/)
    - 1 nested Claude Code session (top-level .jsonl recorded via a child event)
    """
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "peer-mail").mkdir()
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    (orch / "streams" / "fx.json").write_text(
        json.dumps(
            {
                "name": "fx",
                "status": "active",
                "waiting": "",
                "next": "2020-01-01T00:00:00Z",
                "held_session": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            }
        )
    )
    # Stream events: one OpenCode run-done carrying a ses_ id, plus a child event for a nested CC session.
    (orch / "streams" / "fx.events.jsonl").write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "key": "run:fx/worker-r1:done",
                        "kind": "run-done",
                        "run": "worker-r1",
                        "out": "/x/worker-r1.md",
                        "agent": "worker",
                        "session": "ses_fixture_oc",
                        "model": "opencode-go/mimo-v2.6-flash",
                        "at": "2026-01-01T00:00:00Z",
                    }
                ),
                json.dumps(
                    {
                        "key": "child:fx:sess_fixture_nested",
                        "event": "child",
                        "session": "sess_fixture_nested",
                        "harness": "claude-code",
                        "role": "nested",
                        "ts": "2026-01-01T00:00:00Z",
                    }
                ),
            ]
        )
        + "\n"
    )
    # OpenCode database with the ses_fixture_oc session (built here, not shipped as
    # a committed .db fixture, which public-guard forbids).
    oc_db_dir = home / ".local" / "share" / "opencode"
    oc_db_dir.mkdir(parents=True)
    oc_db = oc_db_dir / "opencode.db"
    assistant = json.dumps(
        {
            "content": [{"text": "I hit an error reading the file"}, {"text": "more text"}],
            "snapshot": {"files": ["/workspace/bin/frood-learn.mjs", "/workspace/README.md"]},
            "finish": "tool-calls",
        }
    )
    shell = json.dumps({"text": "npm install"})
    userp = json.dumps({"text": "fix the error"})
    sql = (
        "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER);\n"
        "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER);\n"
        f"INSERT INTO session_v2 VALUES ('ses_fixture_oc','Fixture OC worker',1700000000000,1700000300000);\n"
        f"INSERT INTO session_message (session_id,type,data,seq,time_created) VALUES ('ses_fixture_oc','assistant',json('{assistant}'),1,1700000050000);\n"
        f"INSERT INTO session_message (session_id,type,data,seq,time_created) VALUES ('ses_fixture_oc','shell',json('{shell}'),2,1700000100000);\n"
        f"INSERT INTO session_message (session_id,type,data,seq,time_created) VALUES ('ses_fixture_oc','user',json('{userp}'),3,1700000200000);\n"
    )
    subprocess.run(["sqlite3", str(oc_db)], input=sql, text=True, check=True)
    # Claude Code subagents under the orchestrator session's subagents/ folder.
    # Two subagents share one sessionId (sess_orch_01, the parent's id) but have
    # distinct agentIds -> they must surface as two children keyed by agentId.
    cc_sub = (
        home
        / ".claude"
        / "projects"
        / "frood"
        / "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        / "subagents"
    )
    cc_sub.mkdir(parents=True)
    shutil.copyfile(FIXTURES / "agent-scout.jsonl", cc_sub / "agent-scout.jsonl")
    shutil.copyfile(FIXTURES / "agent-scout.meta.json", cc_sub / "agent-scout.meta.json")
    shutil.copyfile(FIXTURES / "agent-critic.jsonl", cc_sub / "agent-critic.jsonl")
    shutil.copyfile(FIXTURES / "agent-critic.meta.json", cc_sub / "agent-critic.meta.json")
    # The orchestrator session itself is also a claimant (held_session) whose own
    # top-level transcript is reviewed as role `orchestrator`.
    orch_transcript = {
        "type": "assistant",
        "message": {
            "model": "claude-opus-4-5",
            "role": "assistant",
            "content": [{"type": "text", "text": "orchestrator session work"}],
        },
        "timestamp": "2026-01-01T00:00:00.000Z",
        "sessionId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    }
    (
        home / ".claude" / "projects" / "frood" / "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl"
    ).write_text(json.dumps(orch_transcript) + "\n")
    # Nested Claude Code session as a top-level .jsonl file.
    cc_proj = home / ".claude" / "projects" / "frood"
    cc_proj.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(FIXTURES / "sess_fixture_nested.jsonl", cc_proj / "sess_fixture_nested.jsonl")
    proj = home / "proj"
    proj.mkdir(parents=True)
    return home, proj


# ------------------------------------------------------------------ children tests


def test_default_run_lists_all_children(fixture_children_home):
    """Default run lists the OC child, two CC subagents (shared sessionId,
    distinct agentIds) and the CC nested child, each with phase-5 findings
    tagged role/harness/model/session."""
    home, proj = fixture_children_home
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    assert len(children) == 5, children
    by_session = {c["session"]: c for c in children}

    # The orchestrator session (held_session) is a claimant: role orchestrator,
    # harness claude-code, its own transcript reviewed.
    orch = by_session["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]
    assert orch["role"] == "orchestrator", orch
    assert orch["harness"] == "claude-code", orch
    assert orch["status"] == "analyzed", orch
    assert orch["model"] == "claude-opus-4-5", orch
    for f in orch["findings"]:
        assert f["role"] == "orchestrator", f
        assert f["harness"] == "claude-code", f
        assert f["session"] == "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", f

    # OpenCode worker child (model resolved from the run-done event).
    oc = by_session["ses_fixture_oc"]
    assert oc["harness"] == "opencode"
    assert oc["role"] == "worker"
    assert oc["status"] == "analyzed"
    assert oc["note"] is None
    assert oc["model"] == "opencode-go/mimo-v2.6-flash", oc
    assert any(f["lens"] == "session-summary" for f in oc["findings"]), oc["findings"]
    for f in oc["findings"]:
        assert f["role"] == "worker"
        assert f["harness"] == "opencode"
        assert f["session"] == "ses_fixture_oc"

    # Claude Code subagent 1 (scout): id is agentId (sessionId is the parent's),
    # role/model from the sibling .meta.json, Read-only transcript -> 0 files
    # modified, 2 Bash shell commands.
    scout = by_session["agent_scout_01"]
    assert scout["harness"] == "claude-code"
    assert scout["role"] == "scout", scout
    assert scout["status"] == "analyzed"
    assert scout["model"] == "claude-3-5-sonnet-20241022", scout
    assert scout["transcriptCopied"] is True
    ss = next(f for f in scout["findings"] if f["lens"] == "session-summary")
    turns = re.search(r"(\d+) agent turns", ss["detail"])
    assert turns and int(turns.group(1)) >= 1, ss["detail"]
    assert "claude-3-5-sonnet-20241022" in ss["detail"], ss["detail"]
    assert "0 files modified" in ss["detail"], ss["detail"]
    assert "2 shell commands" in ss["detail"], ss["detail"]
    for f in scout["findings"]:
        assert f["role"] == "scout"
        assert f["harness"] == "claude-code"
        assert f["session"] == "agent_scout_01"

    # Claude Code subagent 2 (critic): same sessionId as the scout, distinct
    # agentId -> a separate child. Edit transcript -> 1 file modified, 1 shell
    # command; model comes from the transcript (meta model ignored).
    critic = by_session["agent_critic_01"]
    assert critic["harness"] == "claude-code"
    assert critic["role"] == "critic", critic
    assert critic["status"] == "analyzed"
    assert critic["model"] == "claude-sonnet-5-5", critic
    assert critic["transcriptCopied"] is True
    cs = next(f for f in critic["findings"] if f["lens"] == "session-summary")
    assert "1 files modified" in cs["detail"], cs["detail"]
    assert "1 shell commands" in cs["detail"], cs["detail"]
    lc = next(f for f in critic["findings"] if f["lens"] == "local-code-changes")
    assert "/workspace/review.md" in lc["detail"], lc["detail"]
    for f in critic["findings"]:
        assert f["role"] == "critic"
        assert f["harness"] == "claude-code"
        assert f["session"] == "agent_critic_01"

    # Nested Claude Code session child.
    nn = by_session["sess_fixture_nested"]
    assert nn["harness"] == "claude-code"
    assert nn["role"] == "nested"
    assert nn["status"] == "analyzed"
    assert nn["model"] == "claude-opus-4-5", nn
    assert nn["transcriptCopied"] is True
    for f in nn["findings"]:
        assert f["role"] == "nested"
        assert f["harness"] == "claude-code"
        assert f["session"] == "sess_fixture_nested"

    # Stream-level findings are unchanged (still present).
    assert rep["findings"], "stream-level findings should still be present"


def test_desktop_local_id_child_resolves_via_app_metadata(fixture_children_home):
    """A nested child recorded with the desktop app's local_ id (what start_session returns) is found
    through the app's metadata file, whose cliSessionId is the transcript id."""
    home, proj = fixture_children_home
    events = home / ".config" / "orchestrator" / "streams" / "fx.events.jsonl"
    lines = events.read_text().replace("sess_fixture_nested", "local_fixture-desktop")
    events.write_text(lines)
    meta_dir = home / "desktop-sessions" / "acct" / "org"
    meta_dir.mkdir(parents=True)
    (meta_dir / "local_fixture-desktop.json").write_text(
        json.dumps({"sessionId": "local_fixture-desktop", "cliSessionId": "sess_fixture_nested"})
    )
    out = home / "out.json"
    env = {"CLAUDE_DESKTOP_SESSIONS_DIR": str(home / "desktop-sessions")}
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj, extra_env=env)
    assert r.returncode == 0, r.stderr
    by_session = {c["session"]: c for c in json.loads(out.read_text())["children"]}
    nn = by_session["local_fixture-desktop"]
    assert nn["status"] == "analyzed", nn
    assert nn["role"] == "nested"

    # Metadata gone: listed as missing with a note that says why, never "undefined".
    (meta_dir / "local_fixture-desktop.json").unlink()
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj, extra_env=env)
    assert r.returncode == 0, r.stderr
    nn = {c["session"]: c for c in json.loads(out.read_text())["children"]}["local_fixture-desktop"]
    assert nn["status"] == "missing", nn
    assert "undefined" not in nn["note"] and "metadata not found" in nn["note"], nn["note"]


def test_child_missing_transcript_status_missing_exits_zero(fixture_children_home):
    """A child id with no transcript is listed with status missing; exit 0, no crash."""
    home, proj = fixture_children_home
    # Add a child event pointing at a session that has no transcript anywhere.
    events = home / ".config" / "orchestrator" / "streams" / "fx.events.jsonl"
    with events.open("a") as fh:
        fh.write(
            json.dumps(
                {
                    "key": "child:fx:ses_ghost",
                    "event": "child",
                    "session": "ses_ghost",
                    "harness": "opencode",
                    "role": "worker",
                    "ts": "2026-01-01T00:00:00Z",
                }
            )
            + "\n"
        )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    ghost = by_session["ses_ghost"]
    assert ghost["status"] == "missing", ghost
    assert ghost["note"], "missing child needs a one-line note"
    assert ghost["findings"] == []


def test_cc_child_zero_turns_reports_empty_not_analyzed(fixture_children_home):
    """A Claude Code transcript that parses to zero turns is reported as
    `status: "empty"` with a note, not as a clean `analyzed` with no note."""
    home, proj = fixture_children_home
    cc_sub = (
        home
        / ".claude"
        / "projects"
        / "frood"
        / "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        / "subagents"
    )
    (cc_sub / "agent-empty.jsonl").write_text(
        json.dumps(
            {
                "type": "user",
                "message": {"role": "user", "content": "only a prompt, no assistant turn"},
                "timestamp": "2026-01-01T00:00:00.000Z",
                "sessionId": "sess_subagent_empty",
                "agentId": "sess_subagent_empty",
            }
        )
        + "\n"
    )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    empty = by_session["sess_subagent_empty"]
    assert empty["status"] == "empty", empty
    assert empty["note"], "empty child needs a one-line note"
    assert empty["findings"] == [], empty


def test_no_children_output_matches_today(fixture_children_home):
    """--no-children omits the children section (output matches today's default)."""
    home, proj = fixture_children_home
    out_with = home / "with.json"
    out_without = home / "without.json"
    r1 = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out_with)], home, cwd=proj)
    r2 = run(
        ["fx", "--phase", "1", "--no-mcp", "--no-children", "--report", str(out_without)],
        home,
        cwd=proj,
    )
    assert r1.returncode == 0, r1.stderr
    assert r2.returncode == 0, r2.stderr
    rep_with = json.loads(out_with.read_text())
    rep_without = json.loads(out_without.read_text())
    assert len(rep_with.get("children") or []) == 5
    assert "children" not in rep_without, "children section must be omitted with --no-children"
    assert rep_with["findings"] == rep_without["findings"], "stream-level findings identical"


def test_session_phase5_unchanged(fixture_children_home):
    """--session <ses_...> (phase 5) still analyzes a single OpenCode session and
    does not emit a children section."""
    home, proj = fixture_children_home
    out = home / "out.json"
    r = run(
        ["--phase", "5", "--session", "ses_fixture_oc", "--no-mcp", "--report", str(out)],
        home,
        cwd=proj,
    )
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    assert "children" not in rep
    assert rep["findings"], "phase 5 should still produce findings"
    for f in rep["findings"]:
        assert "role" not in f, "phase-5 findings are not child-tagged"


# ------------------------------------------------------------------ nested session id handling (C.1)


def _cc_transcript(home, project_slug, session_id, lines):
    """Write a Claude Code top-level transcript <session_id>.jsonl and return its path."""
    proj = home / ".claude" / "projects" / project_slug
    proj.mkdir(parents=True, exist_ok=True)
    p = proj / f"{session_id}.jsonl"
    p.write_text("".join(json.dumps(l) + "\n" for l in lines))
    return p


def _cc_subagents(home, project_slug, orch_session_id, agents):
    """Write agent-*.jsonl (+ meta) under <project>/<orch_session_id>/subagents/."""
    sub = home / ".claude" / "projects" / project_slug / orch_session_id / "subagents"
    sub.mkdir(parents=True, exist_ok=True)
    for name, body, meta in agents:
        (sub / f"agent-{name}.jsonl").write_text("".join(json.dumps(l) + "\n" for l in body))
        if meta:
            (sub / f"agent-{name}.meta.json").write_text(json.dumps(meta))


def _write_stream(orch, name, state, events=None):
    (orch / "streams" / f"{name}.json").write_text(json.dumps(state) + "\n")
    if events is not None:
        (orch / "streams" / f"{name}.events.jsonl").write_text(
            "\n".join(json.dumps(e) for e in events) + "\n"
        )


def test_local_id_child_is_missing_note_and_transcript_id_reviewed(tmp_path):
    """C.1: a `child` event whose session is a desktop-app `local_...` id is
    `missing` with the note; the same session recorded with its transcript id is reviewed."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    _write_stream(
        orch,
        "fx",
        {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"},
        [
            {
                "key": "child:fx:local_xyz",
                "event": "child",
                "session": "local_xyz",
                "harness": "claude-code",
                "role": "nested",
                "ts": "2026-01-01T00:00:00Z",
            },
            {
                "key": "child:fx:sess_nested",
                "event": "child",
                "session": "sess_nested",
                "harness": "claude-code",
                "role": "nested",
                "ts": "2026-01-01T00:00:00Z",
            },
        ],
    )
    assistant = {
        "type": "assistant",
        "message": {
            "model": "claude-opus-4-5",
            "role": "assistant",
            "content": [{"type": "text", "text": "nested work done"}],
        },
        "timestamp": "2026-01-01T00:10:00.000Z",
        "sessionId": "sess_nested",
    }
    _cc_transcript(home, "frood", "sess_nested", [assistant])

    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    local = by_session["local_xyz"]
    assert local["status"] == "missing", local
    # No desktop-app metadata for local_xyz (resolveDesktopSessionId finds none): missing, with the reason.
    assert "metadata not found" in local["note"], local["note"]
    nested = by_session["sess_nested"]
    assert nested["status"] == "analyzed", nested
    assert nested["role"] == "nested", nested


def test_done_stream_claim_event_reviews_claimant_and_subagents(tmp_path):
    """C.2: a done stream (held_session null) with a claim event reviews the
    claimant's transcript as orchestrator and collects its subagents."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    _write_stream(
        orch,
        "fx",
        {
            "name": "fx",
            "status": "done",
            "waiting": "",
            "next": "",
            "held_session": None,
            "session": None,
            "repo": str(proj),
        },
        [
            {
                "key": "claim:fx:cccccccc-dddd-eeee-ffff-111111111111",
                "event": "claim",
                "session": "cccccccc-dddd-eeee-ffff-111111111111",
                "by": "cc",
                "at": "2026-01-01T00:00:00Z",
            },
        ],
    )
    assistant = {
        "type": "assistant",
        "message": {
            "model": "claude-opus-4-5",
            "role": "assistant",
            "content": [{"type": "text", "text": "claimant work"}],
        },
        "timestamp": "2026-01-01T00:10:00.000Z",
        "sessionId": "cccccccc-dddd-eeee-ffff-111111111111",
    }
    _cc_transcript(home, "frood", "cccccccc-dddd-eeee-ffff-111111111111", [assistant])
    _cc_subagents(
        home,
        "frood",
        "cccccccc-dddd-eeee-ffff-111111111111",
        [
            (
                "scout",
                [
                    {
                        "type": "assistant",
                        "message": {
                            "model": "claude-3-5-sonnet-20241022",
                            "role": "assistant",
                            "content": [{"type": "text", "text": "scouting"}],
                        },
                        "timestamp": "2026-01-01T00:00:00.000Z",
                        "sessionId": "cccccccc-dddd-eeee-ffff-111111111111",
                        "agentId": "agent_scout_01",
                    }
                ],
                {"agentType": "scout", "model": "claude-3-5-sonnet-20241022"},
            ),
        ],
    )

    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    claimant = by_session["cccccccc-dddd-eeee-ffff-111111111111"]
    assert claimant["role"] == "orchestrator", claimant
    assert claimant["harness"] == "claude-code", claimant
    assert claimant["status"] == "analyzed", claimant
    scout = by_session["agent_scout_01"]
    assert scout["role"] == "scout", scout
    assert scout["status"] == "analyzed", scout


def test_done_stream_board_ticket_uuid_history_reviews_claimant(tmp_path):
    """C.3: a done stream with no claim events but a board ticket fixture whose
    history has claim/attach by a UUID reviews that claimant as orchestrator."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    uuid_a = "11111111-2222-3333-4444-555555555555"
    _write_stream(
        orch,
        "fx",
        {
            "name": "fx",
            "status": "done",
            "waiting": "",
            "next": "",
            "held_session": None,
            "session": None,
            "repo": str(proj),
        },
        [],  # no claim events
    )
    tickets = proj / ".opencode" / "board" / "tickets"
    tickets.mkdir(parents=True)
    (tickets / "fx.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "id": "fx",
                "stage": "done",
                "history": [
                    {
                        "at": "2026-01-01T00:00:00Z",
                        "cmd": "claim",
                        "from": "queued",
                        "to": "working",
                        "by": uuid_a,
                        "note": None,
                    },
                ],
            }
        )
        + "\n"
    )
    assistant = {
        "type": "assistant",
        "message": {
            "model": "claude-opus-4-5",
            "role": "assistant",
            "content": [{"type": "text", "text": "ticket claimant work"}],
        },
        "timestamp": "2026-01-01T00:10:00.000Z",
        "sessionId": uuid_a,
    }
    _cc_transcript(home, "frood", uuid_a, [assistant])

    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    claimant = by_session[uuid_a]
    assert claimant["role"] == "orchestrator", claimant
    assert claimant["status"] == "analyzed", claimant


def test_claimant_plus_child_same_id_one_child_role_nested(tmp_path):
    """C.4: a session that is both a claimant (claim event) and a child event is
    one child; role `nested` wins over `orchestrator`."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    _write_stream(
        orch,
        "fx",
        {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"},
        [
            {
                "key": "claim:fx:sess_both",
                "event": "claim",
                "session": "sess_both",
                "by": "cc",
                "at": "2026-01-01T00:00:00Z",
            },
            {
                "key": "child:fx:sess_both",
                "event": "child",
                "session": "sess_both",
                "harness": "claude-code",
                "role": "nested",
                "ts": "2026-01-01T00:00:00Z",
            },
        ],
    )
    assistant = {
        "type": "assistant",
        "message": {
            "model": "claude-opus-4-5",
            "role": "assistant",
            "content": [{"type": "text", "text": "both work"}],
        },
        "timestamp": "2026-01-01T00:10:00.000Z",
        "sessionId": "sess_both",
    }
    _cc_transcript(home, "frood", "sess_both", [assistant])

    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    assert len([c for c in children if c["session"] == "sess_both"]) == 1, children
    both = by_session["sess_both"]
    assert both["role"] == "nested", both


# ------------------------------------------------------------------ handoff claim event (A)


def test_handoff_claim_appends_claim_event(tmp_path):
    """A.1: `claim --session X` appends one claim event; `--takeover` appends
    another; claim without `--session` appends none."""
    import subprocess

    home = tmp_path / "home"
    home.mkdir(parents=True)
    try:
        plan = home / "plan.md"
        plan.write_text("# plan\n## Handoff\nnext: M1\n")
        streams = home / ".config" / "orchestrator" / "streams"
        streams.mkdir(parents=True)
        bin_ = str(Path(__file__).resolve().parent.parent / "orchestrator" / "bin" / "handoff.mjs")
        # Repo scope: handoff claim only accepts streams of the cwd's repo, so home is a git repo
        # holding the plan and every handoff call runs from it.
        subprocess.run(["git", "init", "-q"], cwd=home, check=True, timeout=30)

        def claim(*args, env_extra=None):
            env = {
                **os.environ,
                "ORCH_HOME": str(home),
                "HOME": str(home),
                "USERPROFILE": str(home),
            }
            if env_extra:
                env.update(env_extra)
            return subprocess.run(
                ["node", bin_, "claim", "--stream", "s1", "--by", "cc", *args],
                capture_output=True,
                text=True,
                env=env,
                cwd=home,
                timeout=30,
            )

        assert (
            subprocess.run(
                ["node", bin_, "write", "--stream", "s1", "--plan", str(plan), "--next", "M1"],
                capture_output=True,
                text=True,
                timeout=30,
                env={
                    **os.environ,
                    "ORCH_HOME": str(home),
                    "HOME": str(home),
                    "USERPROFILE": str(home),
                },
            ).returncode
            == 0
        )

        r1 = claim("--session", "sess-a")
        assert r1.returncode == 0, r1.stderr
        ev1 = (streams / "s1.events.jsonl").read_text().strip().split("\n")
        assert len(ev1) == 1, ev1
        e1 = json.loads(ev1[0])
        assert e1["event"] == "claim" and e1["session"] == "sess-a" and e1["by"] == "cc", e1

        # takeover by another session -> another claim event
        r3 = claim("--session", "sess-b", "--takeover")
        assert r3.returncode == 0, r3.stderr
        ev3 = (streams / "s1.events.jsonl").read_text().strip().split("\n")
        assert len(ev3) == 2, ev3
        e3 = json.loads(ev3[1])
        assert e3["event"] == "claim" and e3["session"] == "sess-b" and e3["by"] == "cc", e3

        # claim without --session -> no event added
        r4 = claim()
        assert r4.returncode == 0, r4.stderr
        ev4 = (streams / "s1.events.jsonl").read_text().strip().split("\n")
        assert len(ev4) == 2, ev4
    finally:
        pass


# ------------------------------------------------------------------ D.4 minor-findings tests


def test_findings_out_path_is_critic_role(tmp_path):
    """D.4.1: a stream event whose `out` basename starts with `findings-`
    (no `agent`) is a critic child."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    _write_stream(
        orch,
        "fx",
        {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"},
        [
            {
                "key": "run:fx/r1:done",
                "kind": "run-done",
                "run": "r1",
                "out": "/x/findings-foo.md",
                "agent": None,
                "session": "ses_fx",
                "model": "opencode-go/mimo-v2.6-flash",
                "at": "2026-01-01T00:00:00Z",
            },
        ],
    )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    assert by_session["ses_fx"]["role"] == "critic", by_session["ses_fx"]


def test_run_in_background_count(tmp_path):
    """D.4.2: a Claude Code transcript whose Bash call sets run_in_background
    counts a background command in the session-summary detail."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    _write_stream(
        orch,
        "fx",
        {
            "name": "fx",
            "status": "active",
            "waiting": "",
            "next": "2020-01-01T00:00:00Z",
            "held_session": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        },
        [
            {
                "key": "child:fx:sess_bg",
                "event": "child",
                "session": "sess_bg",
                "harness": "claude-code",
                "role": "nested",
                "ts": "2026-01-01T00:00:00Z",
            },
        ],
    )
    bash_bg = {
        "type": "assistant",
        "message": {
            "model": "claude-opus-4-5",
            "role": "assistant",
            "content": [
                {"type": "text", "text": "bg"},
                {
                    "type": "tool_use",
                    "id": "t1",
                    "name": "Bash",
                    "input": {"command": "deploy x", "run_in_background": True},
                },
            ],
        },
        "timestamp": "2026-01-01T00:10:00.000Z",
        "sessionId": "sess_bg",
    }
    _cc_transcript(home, "frood", "sess_bg", [bash_bg])

    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    bg = {c["session"]: c for c in children}["sess_bg"]
    ss = next(f for f in bg["findings"] if f["lens"] == "session-summary")
    assert "1 background commands" in ss["detail"], ss["detail"]


def test_receipt_model_fallback(tmp_path):
    """D.4.3: an OpenCode child whose event has no model resolves the model
    from the run's receipt (<out>.receipt.json)."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    rep = proj / ".opencode" / "reports" / "fx"
    rep.mkdir(parents=True)
    (rep / "worker-r1.md.receipt.json").write_text(
        json.dumps({"model": "opencode-go/nemotron-free"}) + "\n"
    )
    _write_stream(
        orch,
        "fx",
        {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"},
        [
            {
                "key": "run:fx/r1:done",
                "kind": "run-done",
                "run": "r1",
                "out": str(rep / "worker-r1.md"),
                "agent": "worker",
                "session": "ses_receipt",
                "model": None,
                "at": "2026-01-01T00:00:00Z",
            },
        ],
    )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    repj = json.loads(out.read_text())
    children = repj.get("children") or []
    by_session = {c["session"]: c for c in children}
    assert by_session["ses_receipt"]["model"] == "opencode-go/nemotron-free", by_session[
        "ses_receipt"
    ]


def _oc_db_with_session(home, session_id, model, with_model_column=True):
    """Create an opencode.db with a session_v2 table and one session row."""
    oc_db_dir = home / ".local" / "share" / "opencode"
    oc_db_dir.mkdir(parents=True)
    oc_db = oc_db_dir / "opencode.db"
    if with_model_column:
        sql = (
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, model TEXT, "
            "time_created INTEGER, time_updated INTEGER);\n"
            f"INSERT INTO session_v2 VALUES ('{session_id}','{session_id}','{model}',1700000000000,1700000300000);\n"
        )
    else:
        sql = (
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, "
            "time_created INTEGER, time_updated INTEGER);\n"
            f"INSERT INTO session_v2 VALUES ('{session_id}','{session_id}',1700000000000,1700000300000);\n"
        )
    subprocess.run(["sqlite3", str(oc_db)], input=sql, text=True, check=True)
    return oc_db


def test_resolve_oc_model_with_model_column(tmp_path):
    """Fix 2: a fixture db WITH a `model` column returns its model (no crash)."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    _oc_db_with_session(home, "ses_model", "opencode-go/mimo-v2.6-flash", with_model_column=True)
    _write_stream(
        orch,
        "fx",
        {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"},
        [
            {
                "key": "run:fx/r1:done",
                "kind": "run-done",
                "run": "r1",
                "out": "/x/worker-r1.md",
                "agent": "worker",
                "session": "ses_model",
                "model": None,
                "at": "2026-01-01T00:00:00Z",
            },
        ],
    )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    repj = json.loads(out.read_text())
    children = repj.get("children") or []
    by_session = {c["session"]: c for c in children}
    assert by_session["ses_model"]["model"] == "opencode-go/mimo-v2.6-flash", by_session[
        "ses_model"
    ]


def test_resolve_oc_model_without_model_column(tmp_path):
    """Fix 2: a fixture db WITHOUT a `model` column returns null and doesn't crash."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    _oc_db_with_session(home, "ses_nomodel", "ignored", with_model_column=False)
    _write_stream(
        orch,
        "fx",
        {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"},
        [
            {
                "key": "run:fx/r1:done",
                "kind": "run-done",
                "run": "r1",
                "out": "/x/worker-r1.md",
                "agent": "worker",
                "session": "ses_nomodel",
                "model": None,
                "at": "2026-01-01T00:00:00Z",
            },
        ],
    )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    repj = json.loads(out.read_text())
    children = repj.get("children") or []
    by_session = {c["session"]: c for c in children}
    assert by_session["ses_nomodel"]["model"] is None, by_session["ses_nomodel"]


def test_non_uuid_claimant_adds_no_child(tmp_path):
    """Fix 3: a claimant whose id is neither a UUID nor `ses_…` (e.g.
    `opus-797bcde8`) is skipped quietly: no child, no crash."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    _write_stream(
        orch,
        "fx",
        {
            "name": "fx",
            "status": "done",
            "waiting": "",
            "next": "",
            "held_session": None,
            "session": None,
        },
        [
            {
                "key": "claim:fx:opus-797bcde8",
                "event": "claim",
                "session": "opus-797bcde8",
                "by": "cc",
                "at": "2026-01-01T00:00:00Z",
            },
        ],
    )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    repj = json.loads(out.read_text())
    children = repj.get("children") or []
    assert not any(c["session"] == "opus-797bcde8" for c in children), children


def test_repo_non_string_does_not_crash(tmp_path):
    """Fix 4: a stream whose `repo` is not a string (e.g. 123) doesn't crash
    the board-ticket fallback path."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    _write_stream(
        orch,
        "fx",
        {
            "name": "fx",
            "status": "done",
            "waiting": "",
            "next": "",
            "held_session": None,
            "session": None,
            "repo": 123,
        },
        [],
    )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    repj = json.loads(out.read_text())
    assert "children" in repj


def test_local_and_transcript_id_for_one_session_review_it_once(tmp_path):
    """One nested session recorded under two ids — an old parent's desktop `local_` record and its own
    transcript id (claim + self-record) — resolves to one transcript, so it is reviewed once, as `nested`,
    under the transcript id."""
    uid = "aaaaaaaa-bbbb-cccc-dddd-222222222222"
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    proj = home / "proj"
    proj.mkdir(parents=True)
    _write_stream(
        orch,
        "fx",
        {
            "name": "fx",
            "status": "done",
            "waiting": "",
            "next": "",
            "held_session": None,
            "session": None,
            "repo": str(proj),
        },
        [
            {
                "key": f"claim:fx:{uid}",
                "event": "claim",
                "kind": "claim",
                "session": uid,
                "by": "cc",
                "at": "2026-01-01T00:00:00Z",
            },
            {
                "key": "child:fx:local_old",
                "event": "child",
                "kind": "child",
                "session": "local_old",
                "harness": "claude-code",
                "role": "nested",
            },
            {
                "key": f"child:fx:{uid}",
                "event": "child",
                "kind": "child",
                "session": uid,
                "harness": "claude-code",
                "role": "nested",
            },
        ],
    )
    assistant = {
        "type": "assistant",
        "message": {
            "model": "claude-opus-4-5",
            "role": "assistant",
            "content": [{"type": "text", "text": "nested work"}],
        },
        "timestamp": "2026-01-01T00:10:00.000Z",
        "sessionId": uid,
    }
    _cc_transcript(home, "frood", uid, [assistant])
    meta_dir = tmp_path / "desktop" / "acct" / "org"
    meta_dir.mkdir(parents=True)
    (meta_dir / "local_old.json").write_text(
        json.dumps({"sessionId": "local_old", "cliSessionId": uid})
    )

    out = home / "out.json"
    r = run(
        ["fx", "--phase", "1", "--no-mcp", "--report", str(out)],
        home,
        cwd=proj,
        extra_env={"CLAUDE_DESKTOP_SESSIONS_DIR": str(tmp_path / "desktop")},
    )
    assert r.returncode == 0, r.stderr
    children = json.loads(out.read_text())["children"]
    mine = [c for c in children if c["session"] in (uid, "local_old")]
    assert len(mine) == 1, mine
    assert mine[0]["session"] == uid, mine[0]
    assert mine[0]["role"] == "nested", mine[0]
    assert mine[0]["status"] == "analyzed", mine[0]


def test_golden_children_review(tmp_path, fixture_children_home):
    """Golden regression of today's frood-learn child review: pins the `children`
    array plus the stream-level finding list (lens, severity, area, title/detail) of
    a default phase-1 run to tests/fixtures/learn/golden-children.json.

    Covers the mixed synthetic HOME (fixture_children_home: OpenCode worker, two
    Claude Code subagents sharing a sessionId, a nested Claude Code child, and the
    orchestrator claimant) and Claude Code nested children from cc-clean.jsonl and
    cc-denied-board.jsonl. Volatile fields are normalised (_normalise) before
    comparison. Set LEARN_GOLDEN_UPDATE=1 to rewrite the golden from the current
    code (see tests/fixtures/learn/README.md).
    """
    scenarios = [
        ("fixture_children_home", None, None, None),
        ("cc-clean.jsonl", "cc-clean.jsonl", "sess_cc_clean", "cc-clean"),
        ("cc-denied-board.jsonl", "cc-denied-board.jsonl", "sess_cc_board", "cc-denied-board"),
    ]
    actual = {}
    for key, fx_name, session_id, subdir in scenarios:
        if fx_name is None:
            home, proj = fixture_children_home
        else:
            # _cc_child_home hardcodes tmp_path / "home", so give each scenario its
            # own subdirectory root to avoid clobbering the shared fixture home.
            home, proj = _cc_child_home(tmp_path / subdir, fx_name, session_id)
        out = home / "r.json"
        r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
        assert r.returncode == 0, r.stderr
        rep = json.loads(out.read_text())
        actual[key] = {
            "children": _normalise(rep.get("children") or [], str(home)),
            "stream_findings": _normalise(rep.get("findings") or [], str(home)),
        }

    if os.environ.get("LEARN_GOLDEN_UPDATE") == "1":
        GOLDEN.write_text(json.dumps(actual, indent=2) + "\n")
        pytest.skip("golden rewritten; re-run without LEARN_GOLDEN_UPDATE=1")

    golden = json.loads(GOLDEN.read_text())
    assert actual == golden, f"{GOLDEN} is out of date (run with LEARN_GOLDEN_UPDATE=1)"


# ------------------------------------------------------------------ Claude Code child fixtures


def _cc_child_home(tmp_path, fixture_name, session_id):
    """A HOME whose stream fx has one Claude Code nested child whose transcript is a fixture."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    (orch / "streams" / "fx.json").write_text(
        json.dumps(
            {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"}
        )
    )
    cc_proj = home / ".claude" / "projects" / "frood"
    cc_proj.mkdir(parents=True, exist_ok=True)
    (cc_proj / f"{session_id}.jsonl").write_text((FIXTURES / fixture_name).read_text())
    (orch / "streams" / "fx.events.jsonl").write_text(
        json.dumps(
            {
                "key": f"child:fx:{session_id}",
                "event": "child",
                "session": session_id,
                "harness": "claude-code",
                "role": "nested",
                "ts": "2026-01-01T00:00:00Z",
            }
        )
        + "\n"
    )
    proj = home / "proj"
    proj.mkdir(parents=True)
    return home, proj


def _cc_report(tmp_path, fixture_name, session_id, extra_env=None):
    home, proj = _cc_child_home(tmp_path, fixture_name, session_id)
    out = home / "out.json"
    r = run(
        ["fx", "--phase", "1", "--no-mcp", "--report", str(out)],
        home,
        cwd=proj,
        extra_env=extra_env,
    )
    assert r.returncode == 0, r.stderr
    return json.loads(out.read_text()), home, proj


def test_cc_child_denied_board_write_high(tmp_path):
    """A classifier-denied `board.mjs round …` Bash call → blocked-actions, severity high, command named."""
    rep, _, _ = _cc_report(tmp_path, "cc-denied-board.jsonl", "sess_cc_board")
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    assert "sess_cc_board" in by_session, children
    child = by_session["sess_cc_board"]
    assert child["status"] == "analyzed", child
    bf = [f for f in child["findings"] if f["lens"] == "blocked-actions"]
    assert len(bf) == 1, bf
    assert bf[0]["area"] == "permissions", bf
    assert bf[0]["severity"] == "high", bf
    assert bf[0]["source"] == "session-data", bf
    assert "board.mjs" in bf[0]["detail"] and "round" in bf[0]["detail"], bf[0]
    assert "board.mjs round orphan-notice-holder" in bf[0]["detail"], bf[0]
    rec = bf[0]["recommendation"]
    assert "desk cannot merge" in rec and "owner must" in rec and "permission settings" in rec, rec


def test_cc_child_denied_nonboard_medium(tmp_path):
    """A denied non-board command → blocked-actions, severity medium."""
    rep, _, _ = _cc_report(tmp_path, "cc-denied-medium.jsonl", "sess_cc_medium")
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    child = by_session["sess_cc_medium"]
    bf = [f for f in child["findings"] if f["lens"] == "blocked-actions"]
    assert len(bf) == 1, bf
    assert bf[0]["severity"] == "medium", bf
    assert "rm -rf /tmp/secrets" in bf[0]["detail"], bf[0]


def test_cc_child_no_denials_no_blocked_actions(tmp_path):
    """A transcript with no denials → no blocked-actions finding."""
    rep, _, _ = _cc_report(tmp_path, "cc-clean.jsonl", "sess_cc_clean")
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    child = by_session["sess_cc_clean"]
    assert not any(f["lens"] == "blocked-actions" for f in child["findings"]), child["findings"]


def test_cc_child_two_denials_two_findings(tmp_path):
    """Two denials in one transcript → two blocked-actions findings, both high (board/handoff writes)."""
    rep, _, _ = _cc_report(tmp_path, "cc-two-denials.jsonl", "sess_cc_two")
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    child = by_session["sess_cc_two"]
    bf = [f for f in child["findings"] if f["lens"] == "blocked-actions"]
    assert len(bf) == 2, bf
    assert all(f["severity"] == "high" for f in bf), bf
    assert all(f["area"] == "permissions" for f in bf), bf
    assert all(f["source"] == "session-data" for f in bf), bf
    commands = [f["detail"] for f in bf]
    assert any("board.mjs round" in c for c in commands), commands
    assert any("handoff.mjs write" in c for c in commands), commands


def test_cc_child_user_prompt_count(tmp_path):
    """3 typed prompts + 20 tool_result-only user lines (some errors) → 3 user prompts, no iteration-patterns."""
    rep, _, _ = _cc_report(tmp_path, "cc-prompts.jsonl", "sess_cc_prompts")
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    child = by_session["sess_cc_prompts"]
    ss = next(f for f in child["findings"] if f["lens"] == "session-summary")
    assert "3 user prompts" in ss["detail"], ss["detail"]
    assert not any(f["lens"] == "iteration-patterns" for f in child["findings"]), child["findings"]
    # Errors still counted via error-patterns (the tool_result-only error lines).
    assert any(f["lens"] == "error-patterns" for f in child["findings"]), child["findings"]


def test_cc_child_custom_title_in_summary(tmp_path):
    """The last custom-title line's title appears in the session-summary."""
    rep, _, _ = _cc_report(tmp_path, "cc-titled.jsonl", "sess_cc_titled")
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    child = by_session["sess_cc_titled"]
    ss = next(f for f in child["findings"] if f["lens"] == "session-summary")
    assert 'Session "The Real Session Title"' in ss["detail"], ss["detail"]
    assert "First title" not in ss["detail"], ss["detail"]


def test_cc_child_desktop_title_fallback(tmp_path):
    """A local_ child with no custom-title uses the desktop app metadata title."""
    home, proj = _cc_child_home(tmp_path, "cc-desktop-title.jsonl", "local_cc-desktop")
    # Point the local_ id at the real transcript id via the app metadata file, with a title.
    meta_dir = home / "desktop-sessions" / "acct" / "org"
    meta_dir.mkdir(parents=True)
    (meta_dir / "local_cc-desktop.json").write_text(
        json.dumps(
            {
                "sessionId": "local_cc-desktop",
                "cliSessionId": "sess_cc_desktop",
                "title": "Desktop App Title",
            }
        )
    )
    # The nested transcript id is sess_cc_desktop (no custom-title line).
    cc_proj = home / ".claude" / "projects" / "frood"
    (cc_proj / "sess_cc_desktop.jsonl").write_text(
        (FIXTURES / "cc-desktop-title.jsonl").read_text()
    )
    out = home / "out.json"
    env = {"CLAUDE_DESKTOP_SESSIONS_DIR": str(home / "desktop-sessions")}
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj, extra_env=env)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    by_session = {c["session"]: c for c in rep.get("children") or []}
    child = by_session["local_cc-desktop"]
    assert child["status"] == "analyzed", child
    ss = next(f for f in child["findings"] if f["lens"] == "session-summary")
    assert 'Session "Desktop App Title"' in ss["detail"], ss["detail"]


def test_cc_child_local_custom_title_wins_desktop(tmp_path):
    """A local_ child with a custom-title line uses the custom title, not the desktop title."""
    home, proj = _cc_child_home(tmp_path, "cc-titled.jsonl", "local_cc-titled")
    meta_dir = home / "desktop-sessions" / "acct" / "org"
    meta_dir.mkdir(parents=True)
    (meta_dir / "local_cc-titled.json").write_text(
        json.dumps(
            {
                "sessionId": "local_cc-titled",
                "cliSessionId": "sess_cc_titled",
                "title": "Desktop App Title",
            }
        )
    )
    (home / ".claude" / "projects" / "frood" / "sess_cc_titled.jsonl").write_text(
        (FIXTURES / "cc-titled.jsonl").read_text()
    )
    out = home / "out.json"
    env = {"CLAUDE_DESKTOP_SESSIONS_DIR": str(home / "desktop-sessions")}
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj, extra_env=env)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    by_session = {c["session"]: c for c in rep.get("children") or []}
    child = by_session["local_cc-titled"]
    ss = next(f for f in child["findings"] if f["lens"] == "session-summary")
    assert 'Session "The Real Session Title"' in ss["detail"], ss["detail"]
    assert "Desktop App Title" not in ss["detail"], ss["detail"]


# ------------------------------------------------------------------ stream board-integrity cross-check


def _git(cmd, cwd):
    return subprocess.run(["git", *cmd], cwd=str(cwd), capture_output=True, text=True)


def _board_integrity_home(tmp_path):
    """A HOME + temp git repo where a stream ticket is merged to main with an empty board ticket."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    (orch / "streams" / "fx.json").write_text(
        json.dumps(
            {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"}
        )
    )
    # Temp git repo: main + a feature branch merged into main.
    repo = tmp_path / "repo"
    repo.mkdir(parents=True)
    _git(["init", "-b", "main"], repo)
    _git(["config", "user.email", "t@t"], repo)
    _git(["config", "user.name", "t"], repo)
    (repo / "file.txt").write_text("hello\n")
    _git(["add", "file.txt"], repo)
    _git(["commit", "-m", "base"], repo)
    _git(["checkout", "-b", "feature"], repo)
    (repo / "file.txt").write_text("hello2\n")
    _git(["commit", "-am", "feature work"], repo)
    _git(["checkout", "main"], repo)
    _git(["merge", "--ff-only", "feature"], repo)
    # Board ticket (empty rounds/gates/signoffs) at <repo>/.opencode/board/tickets/<id>.json
    board = repo / ".opencode" / "board" / "tickets"
    board.mkdir(parents=True)
    (board / "tk-merge-empty.json").write_text(
        json.dumps({"id": "tk-merge-empty", "rounds": [], "gates": [], "signoffs": []})
    )
    # Stream run dir holding ticket.json pointing at the merged ticket.
    rundir = tmp_path / "run"
    rundir.mkdir(parents=True)
    (rundir / "ticket.json").write_text(
        json.dumps({"ticket": "tk-merge-empty", "branch": "feature", "repo": str(repo)})
    )
    (orch / "streams" / "fx.events.jsonl").write_text(
        json.dumps(
            {
                "key": "run:fx/r1:done",
                "kind": "run-done",
                "run": "fx/r1",
                "out": str(rundir / "ticket.json"),
                "at": "2026-01-01T00:00:00Z",
            }
        )
        + "\n"
    )
    proj = home / "proj"
    proj.mkdir(parents=True)
    return home, proj, repo


def _learn_report(home, proj, stream="fx", extra_args=None, cwd=None):
    out = home / "out.json"
    args = [stream, "--phase", "1", "--no-mcp", "--report", str(out)]
    if extra_args:
        args += extra_args
    r = run(args, home, cwd=cwd or proj)
    assert r.returncode == 0, r.stderr
    return json.loads(out.read_text())


def test_stream_board_integrity_merged_empty(tmp_path):
    """Merged ticket with empty rounds/gates/signoffs → board-integrity finding."""
    home, proj, repo = _board_integrity_home(tmp_path)
    rep = _learn_report(home, proj)
    details = {f["focus"]: f for f in rep["findings"]}
    bf = details.get("board ticket tk-merge-empty")
    assert bf is not None, rep["findings"]
    assert bf["area"] == "board", bf
    assert bf["lens"] == "board-integrity", bf
    assert bf["severity"] == "high", bf
    assert "merged with no recorded rounds/gates/signoffs" in bf["detail"], bf


def test_stream_board_integrity_not_merged_silent(tmp_path):
    """A ticket whose branch is not merged to main → no board-integrity finding."""
    home, proj, repo = _board_integrity_home(tmp_path)
    # Repoint the ticket at an unmerged branch.
    _git(["checkout", "-b", "unmerged"], repo)
    (repo / "file.txt").write_text("unmerged\n")
    _git(["commit", "-am", "unmerged work"], repo)
    rundir = tmp_path / "run"
    (home / ".config" / "orchestrator" / "streams" / "fx.events.jsonl").write_text(
        json.dumps(
            {
                "key": "run:fx/r1:done",
                "kind": "run-done",
                "run": "fx/r1",
                "out": str(rundir / "ticket.json"),
                "at": "2026-01-01T00:00:00Z",
            }
        )
        + "\n"
    )
    # Rewrite ticket.json branch to unmerged.
    (rundir / "ticket.json").write_text(
        json.dumps({"ticket": "tk-merge-empty", "branch": "unmerged", "repo": str(repo)})
    )
    rep = _learn_report(home, proj)
    assert not any(f["focus"] == "board ticket tk-merge-empty" for f in rep["findings"]), rep[
        "findings"
    ]


def test_stream_board_integrity_rounds_exist_silent(tmp_path):
    """A merged ticket whose board ticket has rounds → no board-integrity finding."""
    home, proj, repo = _board_integrity_home(tmp_path)
    board = repo / ".opencode" / "board" / "tickets"
    (board / "tk-merge-empty.json").write_text(
        json.dumps(
            {"id": "tk-merge-empty", "rounds": [{"counted": True}], "gates": [], "signoffs": []}
        )
    )
    rep = _learn_report(home, proj)
    assert not any(f["focus"] == "board ticket tk-merge-empty" for f in rep["findings"]), rep[
        "findings"
    ]


def test_stream_board_integrity_links_denied_board_session(tmp_path):
    """If a child review found a denied board write, the board-integrity finding links to it."""
    # Build the board-integrity scenario.
    home, proj, repo = _board_integrity_home(tmp_path)
    # Add a CC child whose transcript denies a board.mjs write.
    cc_proj = home / ".claude" / "projects" / "frood"
    cc_proj.mkdir(parents=True, exist_ok=True)
    (cc_proj / "sess_cc_board.jsonl").write_text((FIXTURES / "cc-denied-board.jsonl").read_text())
    events = home / ".config" / "orchestrator" / "streams" / "fx.events.jsonl"
    events.write_text(
        events.read_text()
        + json.dumps(
            {
                "key": "child:fx:sess_cc_board",
                "event": "child",
                "session": "sess_cc_board",
                "harness": "claude-code",
                "role": "nested",
                "ts": "2026-01-01T00:00:00Z",
            }
        )
        + "\n"
    )
    rep = _learn_report(home, proj)
    bf = next((f for f in rep["findings"] if f["focus"] == "board ticket tk-merge-empty"), None)
    assert bf is not None, rep["findings"]
    assert "a board write was denied in session sess_cc_board" in bf["detail"], bf
    assert "sess_cc_board" in bf["evidence"], bf


def test_stream_board_integrity_no_children_still_fires(tmp_path):
    """§2: the board-integrity cross-check fires on every stream run even with
    --no-children (no denied-session link since no children were reviewed)."""
    home, proj, repo = _board_integrity_home(tmp_path)
    rep = _learn_report(home, proj, extra_args=["--no-children"])
    bf = next((f for f in rep["findings"] if f["focus"] == "board ticket tk-merge-empty"), None)
    assert bf is not None, rep["findings"]
    assert bf["lens"] == "board-integrity", bf
    assert bf["severity"] == "high", bf
    assert "merged with no recorded rounds/gates/signoffs" in bf["detail"], bf
    assert "denied" not in bf["detail"], bf
    assert bf["evidence"] == [], bf


def test_cc_child_two_board_denials_dedupes(tmp_path):
    """§3: one session denying two board writes → two findings, session named once,
    evidence lists it once (also verified at stream level)."""
    home, proj, repo = _board_integrity_home(tmp_path)
    # Add a CC child whose transcript denies two board.mjs writes.
    cc_proj = home / ".claude" / "projects" / "frood"
    cc_proj.mkdir(parents=True, exist_ok=True)
    (cc_proj / "sess_cc_two_board.jsonl").write_text(
        (FIXTURES / "cc-two-board-denials.jsonl").read_text()
    )
    events = home / ".config" / "orchestrator" / "streams" / "fx.events.jsonl"
    events.write_text(
        events.read_text()
        + json.dumps(
            {
                "key": "child:fx:sess_cc_two_board",
                "event": "child",
                "session": "sess_cc_two_board",
                "harness": "claude-code",
                "role": "nested",
                "ts": "2026-01-01T00:00:00Z",
            }
        )
        + "\n"
    )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    rep = json.loads(out.read_text())
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    child = by_session["sess_cc_two_board"]
    bf = [f for f in child["findings"] if f["lens"] == "blocked-actions"]
    assert len(bf) == 2, bf
    assert all(f["severity"] == "high" for f in bf), bf
    # Stream-level board-integrity names the session once and lists it once in evidence.
    sbf = next((f for f in rep["findings"] if f["focus"] == "board ticket tk-merge-empty"), None)
    assert sbf is not None, rep["findings"]
    assert sbf["detail"].count("sess_cc_two_board") == 1, sbf
    assert sbf["evidence"].count("sess_cc_two_board") == 1, sbf


def test_cc_child_unknown_tool_falls_back(tmp_path):
    """§4: a denial whose tool_use_id matches no tool_use → command "<unknown tool>", tool "<unknown tool>"."""
    rep, _, _ = _cc_report(tmp_path, "cc-unknown-tool.jsonl", "sess_cc_unknown")
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    child = by_session["sess_cc_unknown"]
    bf = [f for f in child["findings"] if f["lens"] == "blocked-actions"]
    assert len(bf) == 1, bf
    assert bf[0]["severity"] == "medium", bf
    assert "<unknown tool>" in bf[0]["detail"], bf


def test_cc_child_false_positives_no_blocked_actions(tmp_path):
    """§7: a non-error tool_result with the phrase mid-text, and an is_error
    tool_result with the phrase mid-text, give no blocked-actions finding.
    A genuine denial (is_error, starts with phrase) still fires."""
    rep, _, _ = _cc_report(tmp_path, "cc-false-positive.jsonl", "sess_cc_fp")
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    child = by_session["sess_cc_fp"]
    bf = [f for f in child["findings"] if f["lens"] == "blocked-actions"]
    assert len(bf) == 1, bf
    assert "board.mjs round" in bf[0]["detail"], bf


def test_cc_child_image_only_stays_user(tmp_path):
    """§6: a user line with neither text nor tool_result (image-only) stays type
    "user" and is counted as a prompt; it never becomes tool_result-only."""
    rep, _, _ = _cc_report(tmp_path, "cc-image-only.jsonl", "sess_cc_image")
    children = rep.get("children") or []
    by_session = {c["session"]: c for c in children}
    child = by_session["sess_cc_image"]
    ss = next(f for f in child["findings"] if f["lens"] == "session-summary")
    assert "1 user prompts" in ss["detail"], ss["detail"]
    assert not any(f["lens"] == "iteration-patterns" for f in child["findings"]), child["findings"]


# ------------------------------------------------------------------ sweep CLI


def _build_sqlite_db(db_path, statements):
    db_path.parent.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(
        ["sqlite3", str(db_path)],
        input="\n".join(statements) + "\n",
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, f"sqlite3 build failed: {result.stderr}"


@pytest.fixture
def sweep_home(tmp_path):
    """A fake HOME carrying every learn source (CC transcripts incl. a
    subagent and a custom-title line, opencode.db and mailbox.db, stream
    events/acks, escalations, one board ticket, one receipt, plus a Vault/
    dir and a scratch project). Lives under the real HOME (not /tmp) because
    bin/learn/timeline.mjs treats /tmp/ paths as scratch and excludes them."""
    home = Path.home() / f".learn-sweep-fixture-{uuid.uuid4().hex}"
    try:
        shutil.copytree(SWEEP_FIXTURE, home)
        # The stream's `repo` field names the board repo (fix 6); point it at
        # the fixture's own repo dir so board rows appear in the sweep.
        fx = home / ".config" / "orchestrator" / "streams" / "fx.json"
        fx.write_text(json.dumps({**json.loads(fx.read_text()), "repo": str(home / "repo")}))
        _build_sqlite_db(
            home / ".local" / "share" / "opencode" / "opencode.db",
            [
                "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT);",
                "CREATE TABLE session_message (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER);",
                "CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY(message_id, ordinal));",
                "INSERT INTO session_v2 VALUES ('ses_oc','OC session',1767225690000,1767225690000,'/srv/demo-user/projects/frood');",
                "INSERT INTO session_message(session_id, type, data, seq, time_created, time_updated) VALUES('ses_oc','user','{\"text\":\"oc prompt\"}',1,1767225690000,1767225690000);",
                'INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES(\'m1\',\'ses_oc\',1,\'tool\',\'c1\',1767225700000,1767225700000,\'{"type":"tool","id":"call-2","name":"peer_send","state":{}}\');',
            ],
        )
        _build_sqlite_db(
            home / ".local" / "share" / "opencode-peer-mail" / "mailbox.db",
            [
                "CREATE TABLE messages (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, from_session TEXT NOT NULL, from_title TEXT NOT NULL DEFAULT '', from_branch TEXT NOT NULL DEFAULT '', to_session TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unread', expires_at INTEGER NOT NULL);",
                "CREATE TABLE peers (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL DEFAULT 'claude', title TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);",
                "INSERT INTO peers VALUES ('ses_a','claude','A','/d','b',1,2),('ses_b','opencode','B','/d','b',1,2);",
                "INSERT INTO messages VALUES ('msg-peer',1767225710000,'ses_a','t','br','ses_b','subj','body','unread',0);",
            ],
        )
        # Transcript mtime at the window start: cc events() keeps files whose
        # mtime is >= since, and coverage's oldest-surviving check then sees a
        # transcript not ahead of the window -> "ok" not "partial".
        old = (1767225600, 1767225600)
        os.utime(home / ".claude" / "projects" / "frood" / "sess-main.jsonl", old)
        os.utime(
            home / ".claude" / "projects" / "scratchpad-project" / "sess-scratch.jsonl",
            old,
        )
        yield home
    finally:
        shutil.rmtree(home, ignore_errors=True)


def _run_sweep(home, extra=()):
    return run(
        [
            "--since",
            SWEEP_SINCE,
            "--until",
            SWEEP_UNTIL,
            "--dump-timeline",
            "--format",
            "json",
            *extra,
        ],
        home,
    )


def _normalise_home(obj, home):
    """Recursively replace the fixture HOME path with "<HOME>" so golden
    output is stable across runs (each run mktemp's a new dir)."""
    marker = str(home)
    if isinstance(obj, str):
        return obj.replace(marker, "<HOME>")
    if isinstance(obj, dict):
        return {k: _normalise_home(v, home) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_normalise_home(v, home) for v in obj]
    return obj


def test_sweep_flags_require_dump_timeline(sweep_home):
    """Sweep flags without --dump-timeline now start a sweep that prints the
    human summary (exit 0), per the EGM contract; --format json yields JSON."""
    home = sweep_home
    for args in (
        ["--since", "24h"],
        ["--since", "24h", "--until", "48h"],
        ["--include-scratch"],
    ):
        r = run(args, home)
        assert r.returncode == 0, (args, r.stdout, r.stderr)
        assert "== /frood learn — sweep ==" in r.stdout, r.stdout
        assert "Events:" in r.stdout, r.stdout
        assert "Coverage:" in r.stdout, r.stdout
    # --format json (no stream) forces machine-readable JSON output.
    r = run(["--format", "json"], home)
    assert r.returncode == 0, r.stderr
    d = json.loads(r.stdout)
    assert set(d) == {"schema", "window", "timeline", "graph", "coverage"}
    assert d["schema"] == 1


def test_sweep_dump_timeline_without_since(sweep_home):
    """--dump-timeline alone runs a full-window sweep and prints JSON."""
    home = sweep_home
    r = run(["--dump-timeline", "--format", "json"], home)
    assert r.returncode == 0, r.stderr
    d = json.loads(r.stdout)
    assert set(d) == {"schema", "window", "timeline", "graph", "coverage"}
    assert d["schema"] == 1


def test_sweep_invalid_window_exits_2(sweep_home):
    """An unparseable --since/--until exits 2 with a one-line message."""
    home = sweep_home
    for args in (
        ["--dump-timeline", "--format", "json", "--since", "garbage"],
        ["--dump-timeline", "--format", "json", "--until", "not-a-time"],
        ["--dump-timeline", "--format", "json", "--since", ""],
    ):
        r = run(args, home)
        assert r.returncode == 2, (args, r.stdout, r.stderr)
        assert "invalid --" in r.stderr, r.stderr


def test_sweep_flag_without_value_exits_2(sweep_home):
    """A sweep flag given with no value exits 2 with a one-line message."""
    home = sweep_home
    r = run(["--dump-timeline", "--format", "json", "--since"], home)
    assert r.returncode == 2, (r.stdout, r.stderr)
    assert "requires a value" in r.stderr, r.stderr


def test_sweep_unsupported_format_exits_2(sweep_home):
    """An unsupported --format value exits 2 with a one-line message, on both
    the --dump-timeline path and the plain sweep path."""
    home = sweep_home
    for args in (
        ["--dump-timeline", "--since", "24h", "--format", "xml"],
        ["--since", "24h", "--format", "xml"],
    ):
        r = run(args, home)
        assert r.returncode == 2, (args, r.stdout, r.stderr)
        assert "unsupported --format" in r.stderr, r.stderr


def test_sweep_window_positional_72h(sweep_home):
    """A first positional that looks like a time window (`72h`) and names no
    existing stream starts a sweep and prints the human summary (exit 0)."""
    home = sweep_home
    r = run(["72h"], home)
    assert r.returncode == 0, (r.stdout, r.stderr)
    assert "== /frood learn — sweep ==" in r.stdout, r.stdout
    assert "Events:" in r.stdout, r.stdout


def test_sweep_since_default_summary(sweep_home):
    """`--since 24h` without --dump-timeline prints the human summary with
    stable, locale-independent lines (no emoji, no toLocaleTimeString)."""
    home = sweep_home
    r = run(["--since", "24h", "--format", "text"], home)
    assert r.returncode == 0, (r.stdout, r.stderr)
    assert "== /frood learn — sweep ==" in r.stdout
    assert "Window:" in r.stdout
    assert "Events:" in r.stdout
    assert "Coverage:" in r.stdout


def test_sweep_format_json_parses(sweep_home):
    """`--format json` on a sweep prints machine-readable JSON that parses."""
    home = sweep_home
    r = run(["--since", "24h", "--format", "json"], home)
    assert r.returncode == 0, r.stderr
    d = json.loads(r.stdout)
    assert d["schema"] == 1
    assert set(d) == {"schema", "window", "timeline", "graph", "coverage"}
    assert isinstance(d["timeline"], list)
    assert isinstance(d["graph"]["nodes"], list)
    assert isinstance(d["graph"]["edges"], list)


def test_sweep_empty_window_does_not_throw(sweep_home):
    """A window that matches no events still exits 0 with an empty summary."""
    home = sweep_home
    r = run(["--since", "2099-01-01T00:00:00Z", "--until", "2099-01-02T00:00:00Z"], home)
    assert r.returncode == 0, (r.stdout, r.stderr)
    assert "== /frood learn — sweep ==" in r.stdout
    assert "Events:     0 total" in r.stdout


def test_sweep_existing_stream_not_sweep(sweep_home):
    """A positional naming an existing stream (`fx`) is a stream review, never
    a sweep — no sweep summary is printed."""
    home = sweep_home
    r = run(
        ["fx", "--phase", "1", "--no-mcp", "--report", str(home / "out.json")],
        home,
    )
    assert r.returncode == 0, (r.stdout, r.stderr)
    assert "== /frood learn — Phase 1" in r.stdout, r.stdout
    assert "== /frood learn — sweep ==" not in r.stdout, r.stdout


def test_sweep_window_named_stream_reviewed(sweep_home):
    """A positional matching the window pattern but naming an existing stream
    (`24h`) is reviewed as a stream, never swept — per the EGM contract both
    halves are guarded."""
    home = sweep_home
    (home / ".config" / "orchestrator" / "streams" / "24h.json").write_text(
        (home / ".config" / "orchestrator" / "streams" / "fx.json").read_text()
    )
    out = home / "out.json"
    r = run(
        ["24h", "--phase", "1", "--no-mcp", "--report", str(out)],
        home,
    )
    assert r.returncode == 0, (r.stdout, r.stderr)
    assert "== /frood learn — Phase 1" in r.stdout, r.stdout
    assert "== /frood learn — sweep ==" not in r.stdout, r.stdout


def test_sweep_window_positional_conflict_exits_2(sweep_home):
    """A window positional combined with --since/--until/--phase/--lens exits 2
    instead of silently ignoring the explicit flags."""
    home = sweep_home
    for args in (
        ["72h", "--since", "24h"],
        ["72h", "--until", "48h"],
        ["72h", "--phase", "1"],
        ["72h", "--lens", "peer-mail"],
    ):
        r = run(args, home)
        assert r.returncode == 2, (args, r.stdout, r.stderr)
        assert "cannot be combined" in r.stderr, r.stderr


def test_dump_timeline_always_json(sweep_home):
    """`--dump-timeline` always prints parseable JSON, never the summary:
    with no --format, with --format text, and with a window positional."""
    home = sweep_home
    for args in (
        ["--dump-timeline"],
        ["--dump-timeline", "--format", "text"],
        ["72h", "--dump-timeline"],
    ):
        r = run(args, home)
        assert r.returncode == 0, (args, r.stdout, r.stderr)
        d = json.loads(r.stdout)
        assert set(d) == {"schema", "window", "timeline", "graph", "coverage"}, r.stdout
        assert d["schema"] == 1


def test_sweep_plain_format_text_summary(sweep_home):
    """A plain sweep (window positional) with --format text prints the human
    summary (default summary output), not JSON."""
    home = sweep_home
    r = run(["72h", "--format", "text"], home)
    assert r.returncode == 0, (r.stdout, r.stderr)
    assert "== /frood learn — sweep ==" in r.stdout, r.stdout
    assert "Events:" in r.stdout, r.stdout
    assert "Coverage:" in r.stdout, r.stdout


def test_sweep_summary_on_synthetic_window(sweep_home):
    """`printSweepSummary` on the real sweep fixture (no --dump-timeline,
    plain SWEEP_SINCE/SWEEP_UNTIL window) prints stable, locale-independent
    lines: header, window, event count, coverage row per source, graph
    sessions/edges, desk escalation, board action, peer-mail."""
    home = sweep_home
    r = run(["--since", SWEEP_SINCE, "--until", SWEEP_UNTIL], home)
    assert r.returncode == 0, (r.stdout, r.stderr)
    assert "== /frood learn — sweep ==" in r.stdout, r.stdout
    assert "Window:     2026-01-01T00:00:00.000Z → 2026-01-02T00:00:00.000Z" in r.stdout, r.stdout
    assert "Events:     15 total" in r.stdout, r.stdout
    assert "Coverage:" in r.stdout, r.stdout
    # One coverage row per source, each status ok.
    for src in sorted(SWEEP_SOURCES):
        assert f"  {src:<8} ok" in r.stdout, (src, r.stdout)
    assert "Sessions (graph nodes): 8" in r.stdout, r.stdout
    assert "  By harness: claude-code=3, unknown=4, opencode=1" in r.stdout, r.stdout
    assert "  Edges:      4 (" in r.stdout, r.stdout
    assert "Desk escalations: 1" in r.stdout, r.stdout
    assert "Board actions: 1" in r.stdout, r.stdout
    assert "Peer-mail messages: 1" in r.stdout, r.stdout


def test_sweep_dump_timeline_golden(sweep_home):
    """Golden regression of `frood-learn --since ... --dump-timeline` output:
    timeline + graph + coverage for a fixture covering every source. The
    Vault and scratch files contribute nothing; every source appears with
    status ok; the same window twice yields identical output.
    Set LEARN_GOLDEN_UPDATE=1 to rewrite tests/fixtures/learn/sweep-golden.json.
    """
    r = _run_sweep(sweep_home)
    assert r.returncode == 0, r.stderr
    # Normalise the per-run fixture HOME path so the golden is stable across
    # runs (each run mktemp's a new dir under the real HOME).
    actual = _normalise_home(json.loads(r.stdout), sweep_home)
    assert actual["schema"] == 1
    assert actual["window"] == {
        "since": "2026-01-01T00:00:00.000Z",
        "until": "2026-01-02T00:00:00.000Z",
    }
    by_source = {c["source"]: c for c in actual["coverage"]}
    assert set(by_source) == SWEEP_SOURCES
    assert all(c["status"] == "ok" for c in by_source.values()), by_source
    # The Vault and the scratch project contribute nothing to the timeline.
    vault_prefix = "<HOME>/Vault"
    sessions = {row["session"] for row in actual["timeline"] if row.get("session")}
    assert "ses_scratch" not in sessions, sessions
    assert not any(
        isinstance(row.get("ref"), dict)
        and str(row["ref"].get("file", "")).startswith(vault_prefix)
        for row in actual["timeline"]
    )
    # Idempotent: same window twice -> identical output.
    r2 = _run_sweep(sweep_home)
    assert _normalise_home(json.loads(r2.stdout), sweep_home) == actual

    if os.environ.get("LEARN_GOLDEN_UPDATE") == "1":
        SWEEP_GOLDEN.write_text(json.dumps(actual, indent=2) + "\n")
        pytest.skip("golden rewritten; re-run without LEARN_GOLDEN_UPDATE=1")

    golden = json.loads(SWEEP_GOLDEN.read_text())
    assert actual == golden, f"{SWEEP_GOLDEN} is out of date (run with LEARN_GOLDEN_UPDATE=1)"


# ------------------------------------------------------------------ auto-detect stream


def _stream_home(tmp_path, streams):
    """A temp HOME with streams/<name>.json for each {name: state} dict, plus a
    desk-daemon log and a proj dir the streams point at. Never the real home."""
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    proj = home / "proj"
    proj.mkdir(parents=True)
    for name, state in streams.items():
        state = dict(state)
        state.setdefault("name", name)
        state.setdefault("repo", str(proj))
        (orch / "streams" / f"{name}.json").write_text(json.dumps(state) + "\n")
    return home, proj


def test_auto_detect_claude_code_session_holds_its_own_stream(tmp_path):
    """CLAUDE_CODE_SESSION_ID (no OPENCODE_SESSION_ID) auto-detects the stream
    whose held_session matches, even when another stream for the same repo exists
    and would win the repo fallback (it has a newer written_at)."""
    home, proj = _stream_home(
        tmp_path,
        {
            "mine": {
                "status": "active",
                "waiting": "",
                "next": "M2",
                "held_session": "cc-id-mine",
                "written_at": "2026-01-01T00:00:00Z",
            },
            "other": {
                "status": "active",
                "waiting": "",
                "next": "M3",
                "held_session": "cc-id-other",
                # Newer written_at so the repo fallback would deterministically
                # pick "other" if the session-id step did not take precedence.
                "written_at": "2026-06-01T00:00:00Z",
            },
        },
    )
    out = home / "out.json"
    env = {"CLAUDE_CODE_SESSION_ID": "cc-id-mine"}
    r = run(["--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj, extra_env=env)
    assert r.returncode == 0, r.stderr
    assert "Detected: mine" in r.stdout, r.stdout
    assert json.loads(out.read_text())["stream"] == "mine", out.read_text()


def test_auto_detect_matches_claim_session(tmp_path):
    """findStreamBySession also matches claim.session (claim is {session, at,
    taken_from}), via --session and via CLAUDE_CODE_SESSION_ID."""
    home, proj = _stream_home(
        tmp_path,
        {
            "mine": {
                "status": "active",
                "waiting": "",
                "next": "M2",
                "claim": {"session": "cc-claim", "at": "2026-01-01T00:00:00Z", "taken_from": None},
            }
        },
    )
    out = home / "out.json"
    r = run(
        ["--session", "cc-claim", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj
    )
    assert r.returncode == 0, r.stderr
    assert json.loads(out.read_text())["stream"] == "mine"
    r2 = run(
        ["--phase", "1", "--no-mcp", "--report", str(out)],
        home,
        cwd=proj,
        extra_env={"CLAUDE_CODE_SESSION_ID": "cc-claim"},
    )
    assert r2.returncode == 0, r2.stderr
    assert json.loads(out.read_text())["stream"] == "mine"


def _handoff_report(home, stream_name, phase, state):
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    (orch / "desk-daemon").mkdir(parents=True)
    (orch / "desk-daemon" / "daemon.log").write_text("t1 verdict-failed ticket-a\n")
    _write_stream(orch, stream_name, state)
    out = home / "out.json"
    r = run(
        [
            stream_name,
            "--phase",
            str(phase),
            "--lens",
            "handoff-quality",
            "--no-mcp",
            "--report",
            str(out),
        ],
        home,
        cwd=home,
    )
    assert r.returncode == 0, r.stderr
    return json.loads(out.read_text())


def _hq_findings(rep):
    return [f for f in rep["findings"] if f["area"] == "handoff-quality"]


def test_handoff_waiting_empty_is_not_a_finding(tmp_path):
    """waiting: "" means nothing waits on the owner: no handoff-quality finding."""
    home = tmp_path / "home"
    rep = _handoff_report(
        home,
        "fx",
        1,
        {"name": "fx", "status": "active", "waiting": "", "next": "M2"},
    )
    assert _hq_findings(rep) == [], _hq_findings(rep)


def test_handoff_missing_waiting_key_is_a_finding(tmp_path):
    """An absent waiting key on a non-done stream is a real gap."""
    home = tmp_path / "home"
    rep = _handoff_report(
        home,
        "fx",
        1,
        {"name": "fx", "status": "active", "next": "M2"},
    )
    hq = _hq_findings(rep)
    assert len(hq) == 1, hq
    assert "missing the 'waiting' field" in hq[0]["detail"], hq[0]


def test_handoff_done_stream_next_names_running_work(tmp_path):
    """A done stream whose next still says a worker is running gives one finding."""
    home = tmp_path / "home"
    rep = _handoff_report(
        home,
        "fx",
        1,
        {
            "name": "fx",
            "status": "done",
            "waiting": "",
            "next": "worker-r1 running (desk follows)…",
            "noted_at": "2026-12-01T00:00:00Z",
        },
    )
    hq = _hq_findings(rep)
    assert len(hq) == 1, hq
    assert "live work in 'next'" in hq[0]["detail"], hq[0]


def test_handoff_stale_from_noted_at_older_than_48h(tmp_path):
    """A stream noted more than 48 h ago gives a stale finding (judged from
    the timestamps, not from free-text 'next')."""
    home = tmp_path / "home"
    noted = (datetime.datetime.now(datetime.UTC) - datetime.timedelta(hours=49)).isoformat()
    rep = _handoff_report(
        home,
        "fx",
        1,
        {"name": "fx", "status": "active", "waiting": "", "next": "M2", "noted_at": noted},
    )
    hq = _hq_findings(rep)
    assert len(hq) == 1, hq
    assert "stale" in hq[0]["detail"] and "48 h" in hq[0]["detail"], hq[0]


def test_handoff_stale_ignores_garbage_timestamp(tmp_path):
    """One unparsable timestamp must not hide a valid old one: garbage + a
    49 h-old noted_at still yields a stale finding."""
    home = tmp_path / "home"
    noted = (datetime.datetime.now(datetime.UTC) - datetime.timedelta(hours=49)).isoformat()
    rep = _handoff_report(
        home,
        "fx",
        1,
        {
            "name": "fx",
            "status": "active",
            "waiting": "",
            "next": "M2",
            "noted_at": "not-a-timestamp",
            "written_at": noted,
        },
    )
    hq = _hq_findings(rep)
    assert len(hq) == 1, hq
    assert "stale" in hq[0]["detail"] and "48 h" in hq[0]["detail"], hq[0]


def test_handoff_not_done_no_timestamps_no_stale_finding(tmp_path):
    """Missing timestamps -> no stale finding (next free text is ignored)."""
    home = tmp_path / "home"
    rep = _handoff_report(
        home,
        "fx",
        1,
        {"name": "fx", "status": "active", "waiting": "", "next": "2020-01-01T00:00:00Z"},
    )
    assert _hq_findings(rep) == [], _hq_findings(rep)


# ------------------------------------------------------------------ phase-3 handoff-quality


def test_handoff_phase3_waiting_empty_is_not_a_finding(tmp_path):
    """Phase 3: waiting: "" means nothing waits on the owner: no finding."""
    home = tmp_path / "home"
    rep = _handoff_report(
        home,
        "fx",
        3,
        {"name": "fx", "status": "active", "waiting": "", "next": "M2"},
    )
    assert _hq_findings(rep) == [], _hq_findings(rep)


def test_handoff_phase3_stale_from_written_at_older_than_72h(tmp_path):
    """Phase 3: a stream noted more than 72 h ago gives one finding mentioning
    72 h (judged from the timestamps, not from free-text next)."""
    home = tmp_path / "home"
    noted = (datetime.datetime.now(datetime.UTC) - datetime.timedelta(hours=73)).isoformat()
    rep = _handoff_report(
        home,
        "fx",
        3,
        {"name": "fx", "status": "active", "waiting": "", "next": "M2", "written_at": noted},
    )
    hq = _hq_findings(rep)
    assert len(hq) == 1, hq
    assert "stale" in hq[0]["detail"] and "72 h" in hq[0]["detail"], hq[0]


def test_handoff_parked_not_stale_even_when_old(tmp_path):
    """Parked streams are not watched for staleness (same as done): a parked
    stream noted 49 h ago gives no stale finding."""
    home = tmp_path / "home"
    noted = (datetime.datetime.now(datetime.UTC) - datetime.timedelta(hours=49)).isoformat()
    rep = _handoff_report(
        home,
        "fx",
        1,
        {"name": "fx", "status": "parked", "waiting": "", "next": "M2", "written_at": noted},
    )
    assert _hq_findings(rep) == [], _hq_findings(rep)


def test_codex_ids_do_not_collect_claude_transcripts_or_relabel_claimants(tmp_path):
    home = tmp_path / "home"
    orch = home / ".config" / "orchestrator"
    (orch / "streams").mkdir(parents=True)
    proj = home / "proj"
    tickets = proj / ".opencode" / "board" / "tickets"
    tickets.mkdir(parents=True)
    held, claim, child, history, cc, owner, legacy = [
        f"0000000{i}-aaaa-bbbb-cccc-dddddddddddd" for i in range(7)
    ]
    _write_stream(
        orch,
        "fx",
        {
            "name": "fx",
            "status": "active",
            "repo": str(proj),
            "held_by": "codex",
            "held_session": held,
            "session": held,
        },
        [
            {"kind": "claim", "by": "codex", "session": claim},
            {"event": "child", "harness": "codex", "session": child},
            {"kind": "claim", "by": "cc", "session": cc},
            {"kind": "child", "harness": "codex", "session": cc, "role": "nested"},
        ],
    )
    (tickets / "fx.json").write_text(
        json.dumps(
            {
                "assignment": {"harness": "codex", "owner": owner},
                "history": [
                    {"cmd": "attach", "by": sid}
                    for sid in (held, claim, child, history, owner, legacy)
                ]
                + [{"cmd": "claim", "by": history, "harness": "codex"}],
            }
        )
    )
    _cc_subagents(
        home, "frood", held, [("scout", [{"agentId": "agent_scout"}], {"agentType": "scout"})]
    )
    out = home / "out.json"
    r = run(["fx", "--phase", "1", "--no-mcp", "--report", str(out)], home, cwd=proj)
    assert r.returncode == 0, r.stderr
    children = json.loads(out.read_text())["children"]
    assert [(c["session"], c["harness"], c["role"]) for c in children] == [
        (cc, "claude-code", "orchestrator"),
        (legacy, "claude-code", "orchestrator"),
    ]
