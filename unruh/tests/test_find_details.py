"""schedule_find can look past the label (0.14.161).

A name that's only in a synced event's description (who it's with) used to
find nothing. With search_details, the description, location, message and
notes count too; label matches still come first, and a details match says
where it matched.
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


def test_details_search_finds_a_name_only_in_the_description():
    _add(type="event", label="Progress review", when="2030-03-05T10:00:00",
         payload={"description": "with Dr. Example, room 4"})
    _add(type="event", label="Example club", when="2030-03-08T18:00:00")
    _add(type="reminder", label="Bag by the door", when="2030-03-04T21:00:00",
         payload={"message": "Take the Example forms too."})

    plain = server.schedule_find("Example")
    assert [m["label"] for m in plain["matches"]] == ["Example club"]
    assert plain["total"] == 1

    found = server.schedule_find("example", search_details=True)
    labels = [m["label"] for m in found["matches"]]
    assert labels[0] == "Example club", "a label match comes first"
    assert set(labels) == {"Example club", "Progress review", "Bag by the door"}
    assert found["total"] == 3
    by = {m["label"]: m.get("matched_on") for m in found["matches"]}
    assert by == {"Example club": None, "Progress review": "description", "Bag by the door": "message"}


def test_details_search_still_hides_resolved_items_unless_asked():
    nid = _add(type="event", label="Checkup", when="2030-03-05T10:00:00",
               payload={"location": "Example Street 5"})
    with get_conn() as conn:
        sched.resolve(conn, id=nid, resolution="done")
    assert server.schedule_find("Example Street", search_details=True)["matches"] == []
    got = server.schedule_find("Example Street", search_details=True, include_resolved=True)
    assert got["matches"][0]["matched_on"] == "location"
