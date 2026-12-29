"""Next-contact intentions come back (D2 step 1, known-issues-fix-plans.md).

An 'on_next_contact' intention used to have no way back into a conversation.
These tests pin the Unruh half: which ones are waiting for a contact, how often
a 'said' one comes up, and that nothing closes just by being shown (0.14.170).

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


# ── said: closed by being said, not by being shown (0.14.170) ────────


def _turns(conn, id, *stamps, since=CONTACT):
    for t in stamps:
        intentions.mark_surfaced(conn, ids=[id], now=t, contact_since=since)


def _due(conn, since=CONTACT, now=None):
    return [i["id"] for i in intentions.next_contact_due(conn, contact_since=since, now=now)]


def test_being_shown_never_closes_one(conn):
    said = _set(conn, "I ask how the appointment went", created_at="2026-12-05T09:00:00", closes="said")
    work = _set(conn, "I file the recipe", created_at="2026-12-05T09:00:00")
    r = intentions.mark_surfaced(conn, ids=[said, work, said], now="2026-12-05T18:01:00", contact_since=CONTACT)
    assert r == {"ok": True, "updated": 1}, "only the said one is counted, once"
    assert intentions.get_by_id(conn, id=said)["status"] == "active"
    assert set(_due(conn)) == {said, work}, "still there to say on the next turn"


def test_it_rests_after_three_turns_and_comes_back_next_conversation(conn):
    said = _set(conn, "I ask how the appointment went", created_at="2026-12-05T09:00:00", closes="said")
    _turns(conn, said, "2026-12-05T18:01:00", "2026-12-05T18:03:00")
    assert _due(conn) == [said]
    _turns(conn, said, "2026-12-05T18:05:00")
    assert _due(conn) == [], "three turns of one conversation is enough"
    tomorrow = "2026-12-06T10:00:00"
    assert _due(conn, since=tomorrow) == [said]
    _turns(conn, said, "2026-12-06T10:01:00", since=tomorrow)
    row = intentions.get_by_id(conn, id=said)
    assert (row["contacts_shown"], row["shown_in_contact"]) == (2, 1)


def test_rest_leaves_it_until_the_next_conversation(conn):
    said = _set(conn, "I ask about the trip", created_at="2026-12-05T09:00:00", closes="said")
    _turns(conn, said, "2026-12-05T18:01:00")
    intentions.mark_surfaced(conn, ids=[said], rest=True)
    assert _due(conn) == []
    assert _due(conn, since="2026-12-06T10:00:00") == [said]


def test_saying_it_closes_it(conn):
    said = _set(conn, "I ask about the trip", created_at="2026-12-05T09:00:00", closes="said")
    intentions.complete_intention(conn, id=said, outcome="said")
    row = intentions.get_by_id(conn, id=said)
    assert (row["status"], row["outcome"]) == ("done", "said")
    assert _due(conn) == []


def test_ones_that_came_up_least_go_first(conn):
    old = _set(conn, "I ask about the trip", created_at="2026-12-01T09:00:00", closes="said")
    new = _set(conn, "I ask about the cat", created_at="2026-12-04T09:00:00", closes="said")
    _turns(conn, old, "2026-12-05T18:01:00")
    assert _due(conn, since="2026-12-06T10:00:00") == [new, old]
    assert _due(conn) == [old, new], "but within a conversation the one already up stays first"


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
    from unruh.server import intention_done, intention_mark_surfaced, intention_set, temporal_context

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

    intention_mark_surfaced(ids=[said], now="2026-12-05T18:05:00", contact_since=CONTACT)
    second = temporal_context(now="2026-12-05T18:06:00", contact_since=CONTACT)
    assert [i["id"] for i in second["intentions_next_contact"]] == [said, work], "shown isn't said"
    intention_done(id=said, outcome="said")
    third = temporal_context(now="2026-12-05T18:07:00", contact_since=CONTACT)
    assert [i["id"] for i in third["intentions_next_contact"]] == [work]


# ── free_time: a project of my own (D2 step 5) ──────────────────────


def test_a_free_time_project_is_kept_but_never_time_or_contact_due(conn):
    r = intentions.set_intention(conn, what="I sketch the gear train", trigger={"kind": "free_time"})
    assert r["ok"] is True
    assert intentions.get_by_id(conn, id=r["id"])["trigger"]["kind"] == "free_time"
    conn.execute("UPDATE intentions SET created_at='2026-12-01T09:00:00' WHERE id=?", (r["id"],))
    assert intentions.intentions_due(conn, now="2026-12-05T18:00:00", current_phase_label="evening") == []
    assert intentions.next_contact_due(conn, contact_since=CONTACT, now="2026-12-05T18:05:00") == []
