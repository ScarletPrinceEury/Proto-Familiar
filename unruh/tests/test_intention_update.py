"""An intention needs words, and a waiting one can be updated in place (0.14.164).

A malformed tell came through as an intention whose what and why were both
"...". And a new tell from the same pondering thread as one already waiting
now joins it instead of queueing beside it, which needs an in-place update that
keeps the id.
"""

from __future__ import annotations

import pytest

from unruh import server
from unruh import intention as intentions_mod
from unruh.db import get_conn


@pytest.fixture(autouse=True)
def temp_db(tmp_path, monkeypatch):
    monkeypatch.setenv("UNRUH_DB_PATH", str(tmp_path / "unruh.db"))
    yield


def test_punctuation_only_is_refused():
    for what in ("...", " ?! ", "—", "…"):
        r = server.intention_set(what=what, trigger={"kind": "on_next_contact"})
        assert r.get("ok") is False, what
    assert server.intention_set(what="Ask about the bus pass", trigger={"kind": "on_next_contact"})["ok"]
    assert server.intention_set(what="Frage 2", trigger={"kind": "on_next_contact"})["ok"], "digits and any script count"


def test_update_changes_what_in_place_and_keeps_the_id():
    made = server.intention_set(what="Tell her about the heron", trigger={"kind": "on_next_contact"}, closes="said")
    r = server.intention_update(made["id"], what="Tell her about the heron\n+ and the second one at dusk")
    assert r["ok"] and r["updated"] == 1
    got = [i for i in server.intention_list()["intentions"] if i["id"] == made["id"]][0]
    assert got["what"].endswith("second one at dusk")


def test_update_refuses_nonsense_and_leaves_closed_ones_alone():
    made = server.intention_set(what="Ask about the bus pass", trigger={"kind": "on_next_contact"})
    assert server.intention_update(made["id"], what="...").get("ok") is False
    assert server.intention_update(made["id"]).get("ok") is False
    with get_conn() as conn:
        intentions_mod.drop_intention(conn, id=made["id"])
        assert intentions_mod.update_intention(conn, id=made["id"], what="new words")["updated"] == 0


def test_a_change_says_what_was_on_it_and_deletes_nothing_by_itself():
    made = server.intention_set(what="Sort the notes on bridges", trigger={"kind": "free_time"})["id"]
    server.intention_sitting(made, "blocked", note="Two of seven merged.", blocked_on="the library's answer")
    had = {"note": "Two of seven merged.", "blocked_on": "the library's answer"}
    r = server.intention_update(made, what="Sort all my notes on bridges", trigger={"kind": "at", "at": "2030-01-04T09:00:00"})
    assert r["had"] == had
    got = [i for i in server.intention_list()["intentions"] if i["id"] == made][0]
    assert {k: got[k] for k in had} == had, "rewording one keeps where I got to"
    r = server.intention_update(made, blocked_on="")
    assert r["had"] == had, "what it was, before this change"
    got = [i for i in server.intention_list()["intentions"] if i["id"] == made][0]
    assert (got["blocked_on"], got["note"]) == (None, had["note"])
    assert "had" not in server.intention_update("no-such-one", why="because")
