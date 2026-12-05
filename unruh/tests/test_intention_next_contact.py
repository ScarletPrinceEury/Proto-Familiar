"""Next-contact intentions come back (D2 step 1, known-issues-fix-plans.md).

An 'on_next_contact' intention used to have no way back into a conversation.
These tests pin the Unruh half: which ones are waiting for a contact, how a
'said' one closes after it's been shown, and that a 'done' one never closes
just by being shown.

Run with: cd unruh && uv run pytest tests/test_intention_next_contact.py
"""

from __future__ import annotations

import sqlite3

import pytest

from unruh import intention as intentions
from unruh.db import get_conn, run_migrations


@pytest.fixture
def conn():
    c = sqlite3.connect(":memory:")
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA foreign_keys = ON")
    run_migrations(c)
    yield c
    c.close()


def _set(conn, what, *, created_at, closes=None, kind="on_next_contact"):
    r = intentions.set_intention(conn, what=what, trigger={"kind": kind}, closes=closes)
    assert r["ok"] is True, r
    conn.execute("UPDATE intentions SET created_at=? WHERE id=?", (created_at, r["id"]))
    return r["id"]


CONTACT = "2026-12-05T18:00:00"


# ── closes ───────────────────────────────────────────────────────────


def test_closes_defaults_to_done(conn):
    iid = _set(conn, "I bring up the pantry list", created_at="2026-12-05T10:00:00")
    row = intentions.get_by_id(conn, id=iid)
    assert row["closes"] == "done"
    assert row["surfaced_at"] is None


def test_closes_said_is_kept_and_bad_values_refused(conn):
    r = intentions.set_intention(conn, what="I ask how the appointment went",
                                 trigger={"kind": "on_next_contact"}, closes="said")
    assert intentions.get_by_id(conn, id=r["id"])["closes"] == "said"
    bad = intentions.set_intention(conn, what="x", closes="maybe")
    assert bad["ok"] is False and "closes" in bad["error"]


def test_existing_rows_read_as_done_after_the_migration(conn):
    # A row written without naming the column (as every pre-0010 row was)
    # takes the column default.
    conn.execute(
        """INSERT INTO intentions (id, what, trigger_kind, created_at, updated_at)
           VALUES ('old-one-aa', 'an old intention', 'on_next_contact',
                   '2026-11-01T09:00:00', '2026-11-01T09:00:00')""")
    assert intentions.get_by_id(conn, id="old-one-aa")["closes"] == "done"


# ── next_contact_due ─────────────────────────────────────────────────


def test_only_intentions_set_before_this_contact_are_waiting(conn):
    before = _set(conn, "I tell them about the book", created_at="2026-12-05T09:00:00")
    _set(conn, "I mention the weather", created_at="2026-12-05T18:30:00")  # set during this contact
    due = intentions.next_contact_due(conn, contact_since=CONTACT)
    assert [i["id"] for i in due] == [before]


def test_no_contact_means_nothing_is_waiting(conn):
    _set(conn, "I tell them about the book", created_at="2026-12-05T09:00:00")
    assert intentions.next_contact_due(conn, contact_since=None) == []
    assert intentions.next_contact_due(conn, contact_since="") == []


def test_oldest_first_and_other_kinds_left_out(conn):
    second = _set(conn, "second", created_at="2026-12-04T09:00:00")
    first = _set(conn, "first", created_at="2026-12-01T09:00:00")
    _set(conn, "a no-time one", created_at="2026-12-01T08:00:00", kind="none")
    due = intentions.next_contact_due(conn, contact_since=CONTACT)
    assert [i["id"] for i in due] == [first, second]


def test_done_dropped_and_fired_ones_are_not_waiting(conn):
    done = _set(conn, "done one", created_at="2026-12-01T09:00:00")
    dropped = _set(conn, "dropped one", created_at="2026-12-01T09:00:00")
    fired = _set(conn, "fired one", created_at="2026-12-01T09:00:00")
    keep = _set(conn, "still open", created_at="2026-12-01T09:00:00")
    intentions.complete_intention(conn, id=done)
    intentions.drop_intention(conn, id=dropped)
    intentions.mark_fired(conn, id=fired)
    assert [i["id"] for i in intentions.next_contact_due(conn, contact_since=CONTACT)] == [keep]


def test_contact_since_with_an_offset_is_read_as_local(conn):
    iid = _set(conn, "I tell them about the book", created_at="2026-12-05T09:00:00")
    # to_local_naive canonicalises; a seconds-precision naive string is kept as is.
    assert [i["id"] for i in intentions.next_contact_due(conn, contact_since="2026-12-05T18:00:00.123")] == [iid]


# ── Where it came from decides when it's due (D2 step 2) ─────────────


def _set_from(conn, what, source, *, created_at, closes="said"):
    r = intentions.set_intention(conn, what=what, trigger={"kind": "on_next_contact"},
                                 closes=closes, source=source)
    conn.execute("UPDATE intentions SET created_at=? WHERE id=?", (created_at, r["id"]))
    return r["id"]


def test_a_quiet_moment_thought_comes_up_on_the_next_turn(conn):
    # Pondered mid-conversation, after this contact started: it's for the next
    # time my human writes, as a deferred tell always was.
    tell = _set_from(conn, "I ask how the interview went", "pondering", created_at="2026-12-05T18:20:00")
    due = intentions.next_contact_due(conn, contact_since=CONTACT, now="2026-12-05T18:25:00")
    assert [i["id"] for i in due] == [tell]


def test_one_set_in_chat_still_waits_for_the_next_conversation(conn):
    _set_from(conn, "I ask how the interview went", "chat", created_at="2026-12-05T18:20:00", closes="done")
    assert intentions.next_contact_due(conn, contact_since=CONTACT, now="2026-12-05T18:25:00") == []


def test_a_quiet_moment_thought_from_after_this_turn_is_not_due_yet(conn):
    _set_from(conn, "I ask how the interview went", "noticing", created_at="2026-12-05T18:30:00")
    assert intentions.next_contact_due(conn, contact_since=CONTACT, now="2026-12-05T18:25:00") == []


def test_background_sources_match_the_node_mirror():
    import pathlib, re
    js = (pathlib.Path(__file__).resolve().parents[2] / "src" / "schedule" / "next-contact.js").read_text(encoding="utf-8")
    m = re.search(r"BACKGROUND_SOURCES = Object\.freeze\(\[([^\]]*)\]\)", js)
    assert m, "BACKGROUND_SOURCES not found in next-contact.js"
    node = [s.strip().strip("'\"") for s in m.group(1).split(",") if s.strip()]
    assert tuple(node) == intentions.BACKGROUND_SOURCES


# ── said: shown once, then closed ────────────────────────────────────


def test_a_said_one_is_shown_once_then_closed(conn):
    said = _set(conn, "I ask how the appointment went", created_at="2026-12-05T09:00:00", closes="said")
    work = _set(conn, "I file the recipe", created_at="2026-12-05T09:00:00")

    assert {i["id"] for i in intentions.next_contact_due(conn, contact_since=CONTACT)} == {said, work}
    r = intentions.mark_surfaced(conn, ids=[said, work, said])
    assert r == {"ok": True, "updated": 1}, "only the said one is stamped, once"

    # Next lookup: the shown said one closes as done and isn't offered again.
    assert intentions.close_said_shown(conn) == 1
    assert intentions.get_by_id(conn, id=said)["status"] == "done"
    assert [i["id"] for i in intentions.next_contact_due(conn, contact_since=CONTACT)] == [work]
    # The do-one stays until I actually mark it.
    assert intentions.get_by_id(conn, id=work)["status"] == "active"


def test_a_shown_said_one_is_hidden_even_before_it_is_closed(conn):
    said = _set(conn, "I ask how the appointment went", created_at="2026-12-05T09:00:00", closes="said")
    intentions.mark_surfaced(conn, ids=[said])
    assert intentions.next_contact_due(conn, contact_since=CONTACT) == []


def test_closing_leaves_unshown_said_ones_alone(conn):
    said = _set(conn, "I ask about the trip", created_at="2026-12-05T09:00:00", closes="said")
    assert intentions.close_said_shown(conn) == 0
    assert intentions.get_by_id(conn, id=said)["status"] == "active"


def test_mark_surfaced_with_nothing_is_a_no_op(conn):
    assert intentions.mark_surfaced(conn, ids=[]) == {"ok": True, "updated": 0}
    assert intentions.mark_surfaced(conn, ids=None) == {"ok": True, "updated": 0}


# ── Through the MCP tools, against a real file DB ────────────────────


@pytest.fixture
def isolated_db(tmp_path, monkeypatch):
    db = tmp_path / "unruh.db"
    monkeypatch.setattr("unruh.db.default_db_path", lambda: db)
    return db


def test_temporal_context_round_trip(isolated_db):
    from unruh.server import intention_mark_surfaced, intention_set, temporal_context

    said = intention_set(what="I ask how the appointment went",
                         trigger={"kind": "on_next_contact"}, closes="said")["id"]
    work = intention_set(what="I file the recipe", trigger={"kind": "on_next_contact"})["id"]
    with get_conn() as c:
        c.execute("UPDATE intentions SET created_at='2026-12-05T09:00:00'")

    # Without a contact (a gated room, a background caller): nothing listed, nothing closed.
    quiet = temporal_context(now="2026-12-05T18:05:00")
    assert quiet["intentions_next_contact"] == []

    first = temporal_context(now="2026-12-05T18:05:00", contact_since=CONTACT)
    assert [i["id"] for i in first["intentions_next_contact"]] == [said, work]
    assert {i["id"]: i["closes"] for i in first["intentions_next_contact"]} == {said: "said", work: "done"}

    intention_mark_surfaced(ids=[said])
    second = temporal_context(now="2026-12-05T18:06:00", contact_since=CONTACT)
    assert [i["id"] for i in second["intentions_next_contact"]] == [work]
    with get_conn() as c:
        status = c.execute("SELECT status FROM intentions WHERE id=?", (said,)).fetchone()["status"]
    assert status == "done"


# ── free_time: a project of my own (D2 step 5) ──────────────────────


def test_a_free_time_project_is_kept_but_never_time_or_contact_due(conn):
    r = intentions.set_intention(conn, what="I sketch the gear train", trigger={"kind": "free_time"})
    assert r["ok"] is True
    assert intentions.get_by_id(conn, id=r["id"])["trigger"]["kind"] == "free_time"
    conn.execute("UPDATE intentions SET created_at='2026-12-01T09:00:00' WHERE id=?", (r["id"],))
    assert intentions.intentions_due(conn, now="2026-12-05T18:00:00", current_phase_label="evening") == []
    assert intentions.next_contact_due(conn, contact_since=CONTACT, now="2026-12-05T18:05:00") == []
