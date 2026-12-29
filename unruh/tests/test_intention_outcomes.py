"""Intentions get acted on, and say how they ended (0.14.170).

Projects keep where I got to and what they wait for, an answered or folded
question needs to say where it went, habits are marked instead of finished, and
nothing I write is cut short.
"""

from __future__ import annotations

import pytest

from unruh import server
from unruh.db import get_conn
from unruh.intention import MAX_WHAT_CHARS, count_open_oneshots


@pytest.fixture(autouse=True)
def temp_db(tmp_path, monkeypatch):
    monkeypatch.setenv("UNRUH_DB_PATH", str(tmp_path / "unruh.db"))
    yield


def _one(id):
    return [i for i in server.intention_list(include_done=True, include_dropped=True)["intentions"] if i["id"] == id][0]


def _project(what="I sort the notes on bridges"):
    return server.intention_set(what=what, trigger={"kind": "free_time"})["id"]


def test_a_long_intention_is_kept_whole():
    what = "I write down what the map taught me. " + "x" * 3000 + " And this is the end of it."
    made = server.intention_set(what=what, why="w" * 2000)
    got = _one(made["id"])
    assert got["what"] == what
    assert len(got["why"]) == 2000


def test_too_long_is_refused_with_the_count_never_cut():
    r = server.intention_set(what="a" * (MAX_WHAT_CHARS + 1))
    assert r["ok"] is False and str(MAX_WHAT_CHARS + 1) in r["error"] and "Nothing was saved" in r["error"]
    made = _project()
    r = server.intention_update(made, why="b" * 5000)
    assert r["ok"] is False
    assert _one(made)["why"] is None


def test_a_sitting_keeps_where_i_got_to_and_what_it_waits_for():
    p = _project()
    assert server.intention_sitting(p, "progress", note="Merged two of the seven.", now="2026-12-05T18:00:00")["ok"]
    got = _one(p)
    assert (got["status"], got["note"], got["worked_at"]) == ("active", "Merged two of the seven.", "2026-12-05T18:00:00")
    server.intention_sitting(p, "blocked", note="Can't tell which is right.", blocked_on="the library's answer")
    assert _one(p)["blocked_on"] == "the library's answer"
    server.intention_sitting(p, "progress")
    got = _one(p)
    assert got["blocked_on"] is None, "working on it again means it isn't waiting"
    assert got["note"] == "Can't tell which is right.", "no new note keeps the last one"
    server.intention_sitting(p, "done", note="All seven are one now.")
    got = _one(p)
    assert (got["status"], got["outcome"], got["note"]) == ("done", "did", "All seven are one now.")


def test_a_sitting_needs_a_real_outcome():
    p = _project()
    assert server.intention_sitting(p, "finished")["ok"] is False
    assert server.intention_sitting(p, "blocked")["ok"] is False, "blocked needs what it's waiting for"
    assert _one(p)["status"] == "active"


def test_answered_or_folded_needs_a_trace():
    q = server.intention_set(what="I ask which bridge they like best", trigger={"kind": "on_next_contact"}, closes="said")["id"]
    for how in ("answered", "folded", "moved"):
        assert server.intention_done(q, outcome=how)["ok"] is False
    assert server.intention_done(q, outcome="vanished")["ok"] is False
    assert _one(q)["status"] == "active"
    assert server.intention_done(q, outcome="answered", went_into="the-footbridge-x2")["ok"]
    got = _one(q)
    assert (got["status"], got["outcome"], got["went_into"]) == ("done", "answered", "the-footbridge-x2")


def test_a_habit_is_marked_not_finished_and_never_a_to_do():
    h = server.intention_set(what="I stop re-checking the kettle", trigger={"kind": "practice"})["id"]
    wish = server.intention_set(what="I cross a rope bridge once", trigger={"kind": "wish"})["id"]
    todo = _project()
    r = server.intention_mark_fired(h, now="2026-12-05T18:00:00", note="caught it with the laundry")
    assert r["marks"] == 1
    assert server.intention_mark_fired(h, now="2026-12-06T09:00:00")["marks"] == 2
    got = _one(h)
    assert got["marks"] == [{"at": "2026-12-05T18:00:00", "note": "caught it with the laundry"}, {"at": "2026-12-06T09:00:00"}]
    assert (got["status"], got["last_fired_date"]) == ("active", None)
    with get_conn() as c:
        assert count_open_oneshots(c) == 1, f"only {todo}, not {h} or {wish}"
    assert server.intention_due(now="2026-12-06T09:00:00")["due"] == []


def test_a_to_do_can_become_a_habit_and_keeps_its_id():
    p = _project("Next time I reach for the kettle twice, I catch it")
    assert server.intention_update(p, trigger={"kind": "practice"})["updated"] == 1
    got = _one(p)
    assert got["trigger"]["kind"] == "practice"
    assert server.intention_update(p, trigger={"kind": "sometimes"})["ok"] is False


def test_habits_ride_along_only_when_a_conversation_is_on():
    h = server.intention_set(what="I leave the kettle lid open", trigger={"kind": "practice"})["id"]
    assert server.temporal_context(now="2026-12-05T18:05:00")["intentions_practice"] == []
    got = server.temporal_context(now="2026-12-05T18:05:00", contact_since="2026-12-05T18:00:00")
    assert [i["id"] for i in got["intentions_practice"]] == [h]
