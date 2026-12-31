"""Rounds and their times of day: which are on, what a mark counts for, names, renames, dates."""
import sqlite3
from datetime import datetime, timedelta

import pytest

from unruh import intention as I
from unruh import schedule as sc
from unruh.db import run_migrations
from unruh.phases import fits, marked_run, open_run, phase_matches, resolve_phase, seen_to


@pytest.fixture
def conn():
    c = sqlite3.connect(":memory:")
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA foreign_keys = ON")
    run_migrations(c)
    yield c
    c.close()


def phase(c, label, start, end, day="2026-06-03"):
    return sc.add_node(c, type="phase", label=label, when=f"{day}T{start}:00", end=f"{day}T{end}:00")


def due(c, now):
    ph = sc.current_phase(c, at=now)
    return sorted(d["what"] for d in I.intentions_due(c, now=now, current_phase_label=(ph or {}).get("label"), phases=sc.list_phases(c)))


def labels(c):
    return [p["label"] for p in sc.list_phases(c)]


def hold(c, what, trigger):
    return I.set_intention(c, what=what, trigger=trigger, available_phases=labels(c))


def daily(c, what, name):
    return hold(c, what, {"kind": "phase", "phase": name, "recurring": True})["id"]


def mark(c, id, now):
    return I.mark_fired(c, id=id, now=now, phases=sc.list_phases(c))


def test_an_overlapped_time_gets_its_turn(conn):
    phase(conn, "Garden", "14:00", "22:00", "2026-06-01")
    phase(conn, "Tidy", "13:00", "18:00", "2026-06-02")   # entered later: the only one "I am here" names
    daily(conn, "water", "Garden"); daily(conn, "sweep", "Tidy")
    assert due(conn, "2027-01-04T15:00:00") == ["sweep", "water"]
    assert due(conn, "2027-01-04T19:00:00") == ["water"]
    assert due(conn, "2027-01-04T12:59:00") == []


def test_a_short_time_stays_open_for_45_minutes(conn):
    phase(conn, "Kettle", "22:00", "22:15")
    daily(conn, "play", "Kettle")
    assert due(conn, "2027-01-04T22:44:00") == ["play"]
    assert due(conn, "2027-01-04T22:45:00") == []
    assert due(conn, "2027-01-04T21:59:00") == []


def test_a_night_is_one_run(conn):
    phase(conn, "Late Rounds", "23:00", "03:00")
    i = daily(conn, "listen", "Late Rounds")
    seen, t = [], datetime(2027, 1, 4, 9, 7)
    while t < datetime(2027, 1, 9, 9, 0):
        if due(conn, t.isoformat()):
            seen.append(t.isoformat()[5:16]); mark(conn, i, t.isoformat())
        t += timedelta(minutes=20)
    assert seen == [f"01-0{d}T23:07" for d in range(4, 9)]


@pytest.mark.parametrize("when,counts_for", [
    ("2027-01-02T00:05:00", "2027-01-01"),   # just after it ended, past midnight
    ("2027-01-01T22:10:00", "2027-01-01"),   # while it's on
    ("2027-01-02T14:00:00", "2027-01-02"),   # done early the same day
    ("2027-01-02T09:00:00", "2027-01-01"),   # closer to last night
])
def test_what_a_mark_on_an_evening_round_counts_for(conn, when, counts_for):
    phase(conn, "Evening", "22:00", "23:59")
    assert marked_run("Evening", sc.list_phases(conn), when) == counts_for


@pytest.mark.parametrize("when,counts_for", [
    ("2027-01-02T06:30:00", "2027-01-02"), ("2027-01-02T10:30:00", "2027-01-02"), ("2027-01-02T23:00:00", "2027-01-02"),
])
def test_a_morning_round_counts_for_its_own_day_like_before(conn, when, counts_for):
    phase(conn, "Morning", "10:00", "11:00")
    assert marked_run("Morning", sc.list_phases(conn), when) == counts_for


def test_marked_after_midnight_the_next_evening_still_comes(conn):
    phase(conn, "Evening", "22:00", "23:59")
    i = daily(conn, "tea", "Evening")
    mark(conn, i, "2027-01-02T00:05:00")
    assert due(conn, "2027-01-02T22:10:00") == ["tea"]
    mark(conn, i, "2027-01-02T22:12:00")
    assert due(conn, "2027-01-02T22:30:00") == []


def test_a_mark_from_a_clock_that_was_wrong_doesnt_silence_it():
    assert seen_to("2027-01-04", "2027-01-04", "2027-01-04T10:00:00")
    assert not seen_to("2031-01-04", "2027-01-04", "2027-01-04T10:00:00")
    assert not seen_to("garbage", "2027-01-04", "2027-01-04T10:00:00")


def test_names_written_differently(conn):
    phase(conn, "Slow Evening", "22:00", "23:59"); phase(conn, "🌙", "01:00", "02:00")
    phase(conn, "Early Rounds", "10:00", "11:00"); phase(conn, "Late Rounds", "23:00", "03:00")
    assert resolve_phase("slow-evening", labels(conn)) == ("Slow Evening", True)
    assert resolve_phase("SLOW evening_", labels(conn)) == ("Slow Evening", True)
    assert resolve_phase("🌙", labels(conn)) == ("🌙", True)
    assert fits("rounds", labels(conn)) == fits("Rounds!", labels(conn)) and len(fits("rounds", labels(conn))) == 2
    assert not phase_matches("🌙", "Early Rounds") and not phase_matches("---", "Early Rounds") and not phase_matches("", "x")


def test_a_word_for_two_times_comes_in_the_first_and_isnt_called_missing(conn):
    phase(conn, "Early Rounds", "10:00", "11:00"); phase(conn, "Late Rounds", "23:00", "03:00")
    r = hold(conn, "look", {"kind": "phase", "phase": "rounds", "recurring": True})
    assert "warning" not in r and I.without_a_time(conn, labels(conn)) == []
    assert due(conn, "2027-01-04T10:10:00") == ["look"]


def test_a_time_that_isnt_there(conn):
    phase(conn, "Early Rounds", "10:00", "11:00")
    r = hold(conn, "look", {"kind": "phase", "phase": "low-tide", "recurring": True})
    assert "There's no 'low-tide'" in r["warning"] and "Early Rounds" in r["warning"] and "add a" not in r["warning"]
    assert [x["phase"] for x in I.without_a_time(conn, labels(conn))] == ["low-tide"]
    # The routine couldn't be read: nothing is claimed.
    assert "warning" not in I.set_intention(conn, what="x", trigger={"kind": "phase", "phase": "nope"}, available_phases=None)


@pytest.mark.parametrize("given,kept", [
    ("2027-01-04T09:00:00", "2027-01-04T09:00:00"), ("2027-01-04T09:00", "2027-01-04T09:00:00"), ("2027-01-04 09:00", "2027-01-04T09:00:00"),
    ("2027-01-04", "2027-01-04T08:00:00"), (" 2027-01-04 ", "2027-01-04T08:00:00"),
])
def test_dates_it_can_read(conn, given, kept):
    r = hold(conn, "call", {"kind": "at", "at": given})
    assert I.get_by_id(conn, id=r["id"])["trigger"]["at"] == kept == r["trigger"]["at"] and "warning" not in r


@pytest.mark.parametrize("given", ["Jan 4 9:00", "2027-13-40T09:00:00", "4.1.2027", "tomorrow", "2027-02-29"])
def test_dates_it_cant_read_are_kept_without_one_and_said(conn, given):
    r = hold(conn, "call", {"kind": "at", "at": given})
    assert r["ok"] and r["unreadable"] == given and given in r["warning"]
    assert I.get_by_id(conn, id=r["id"])["trigger"]["kind"] == "none"


def test_changing_to_a_date_it_cant_read_changes_nothing(conn):
    i = hold(conn, "call", {"kind": "at", "at": "2027-01-04T09:00:00"})["id"]
    r = I.update_intention(conn, id=i, what="ring", trigger={"kind": "at", "at": "soonish"})
    assert not r["ok"] and "nothing was changed" in r["error"]
    assert (I.get_by_id(conn, id=i)["what"], I.get_by_id(conn, id=i)["trigger"]["at"]) == ("call", "2027-01-04T09:00:00")


def rename(c, id, old, new):
    sc.update_node(c, id=id, label=new)
    return I.follow_rename(c, old=old, new=new, labels=labels(c))


def test_rounds_go_along_with_a_new_name(conn):
    n = phase(conn, "Slow Evening", "22:00", "23:59")
    phase(conn, "Morning", "10:00", "11:00")
    a = daily(conn, "tea", "Slow Evening"); daily(conn, "wake", "Morning")
    mark(conn, a, "2027-01-04T22:05:00")
    assert rename(conn, n, "Slow Evening", "Bedtime") == 1
    assert due(conn, "2027-01-04T22:30:00") == []            # tonight stays seen to
    assert due(conn, "2027-01-05T22:10:00") == ["tea"] and due(conn, "2027-01-05T10:10:00") == ["wake"]


def test_a_rename_leaves_what_still_fits(conn):
    n = phase(conn, "Morning", "10:00", "11:00"); phase(conn, "Morning", "12:00", "13:00", "2026-06-06")
    daily(conn, "wake", "Morning")
    assert rename(conn, n, "Morning", "Slow start") == 0      # the other Morning keeps it
    assert due(conn, "2027-01-05T12:10:00") == ["wake"]


def test_a_renamed_phase_through_the_service(monkeypatch, tmp_path):
    from unruh import db, server
    monkeypatch.setattr(db, "db_path", lambda: tmp_path / "t.db", raising=False)
    monkeypatch.setenv("UNRUH_DB_PATH", str(tmp_path / "t.db"))
    nid = server.schedule_add_node(type="phase", label="Evening", when="2026-06-03T22:00:00", end="2026-06-03T23:59:00")["id"]
    server.intention_set(what="tea", trigger={"kind": "phase", "phase": "evening", "recurring": True})
    assert server.schedule_update_node(id=nid, label="Bedtime")["updated"] is True
    assert [i["trigger"]["phase"] for i in server.intention_list()["intentions"]] == ["Bedtime"]
    # Its hours change, its name doesn't: nothing to follow.
    server.schedule_update_node(id=nid, label="Bedtime", when="2026-06-03T21:00:00")
    assert [d["what"] for d in server.intention_due(now="2027-01-04T21:30:00")["due"]] == ["tea"]
    # A rename survives trouble with the rounds.
    monkeypatch.setattr(server.intentions_mod, "follow_rename", lambda *a, **k: 1 / 0)
    assert server.schedule_update_node(id=nid, label="Late")["updated"] is True
