"""Resolving a one-time item "for a date", and schedule_find saying when it cut
the list short.

The Google account sync stores each occurrence of a Google series as its own
one-time item. The Familiar resolves those with an occurrence_date, which used
to fail ("no recurrence rule") and reach it as "[object Object]".
"""

from __future__ import annotations

import pytest

from unruh import server
from unruh import schedule as sched
from unruh.db import get_conn


@pytest.fixture(autouse=True)
def temp_db(tmp_path, monkeypatch):
    monkeypatch.setenv("UNRUH_DB_PATH", str(tmp_path / "unruh.db"))
    yield


def _add(**kw):
    with get_conn() as conn:
        return sched.add_node(conn, **kw)


def _node(id):
    with get_conn() as conn:
        return sched.get_node(conn, id=id)


def test_a_one_time_item_resolved_on_its_own_date_is_resolved():
    nid = _add(type="event", label="Team standup", when="2030-03-04T09:00:00", end="2030-03-04T12:00:00",
               payload={"source": "gcal", "gcal_uid": "abc_20300304T080000Z"})
    r = server.schedule_resolve_occurrence(id=nid, occurrence_date="2030-03-04", resolution="done")
    assert r == {"ok": True, "updated": True, "one_time": True}
    assert _node(nid)["resolution"] == "done"


def test_a_one_time_item_asked_about_another_date_says_its_own_date():
    nid = _add(type="event", label="Team standup", when="2030-03-04T09:00:00")
    r = server.schedule_resolve_occurrence(id=nid, occurrence_date="2030-03-05", resolution="done")
    assert r["ok"] is False
    assert r["error"]["code"] == "not_recurring"
    assert "one-time item on 2030-03-04" in r["error"]["message"]
    assert "leave out occurrence_date" in r["error"]["message"]
    assert "resolution" not in _node(nid)


def test_a_repeating_item_still_resolves_one_occurrence():
    nid = _add(type="task", label="Wash day", when="2030-02-24T10:00:00", payload={"recurrence": {"freq": "weekly"}})
    r = server.schedule_resolve_occurrence(id=nid, occurrence_date="2030-03-03", resolution="done")
    assert r == {"ok": True, "updated": True}
    node = _node(nid)
    assert "resolution" not in node
    assert node["payload"]["resolutions"] == {"2030-03-03": "done"}


def test_an_unknown_id_is_not_found_not_a_crash():
    r = server.schedule_resolve_occurrence(id="no-such-node", occurrence_date="2030-03-04", resolution="done")
    assert r == {"ok": True, "updated": False}


def test_schedule_find_says_how_many_matched_past_the_limit():
    for d in ("2030-01-05", "2030-01-06", "2030-01-07"):
        _add(type="event", label="Team standup", when=f"{d}T13:00:00")
    _add(type="event", label="Team standup", when="2020-12-14T09:00:00")   # still open, in the past
    r = server.schedule_find(query="team standup", limit=3)
    assert len(r["matches"]) == 3
    assert r["total"] == 4, "the past one that fell off the end is still counted"
