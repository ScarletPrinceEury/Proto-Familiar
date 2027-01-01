"""Tests for the temporal_context tool's M3-onwards behaviour.

The shape contract is the boundary with thalamus.js's formatter
(temporal-format.js) — if the keys here drift, the formatter
silently mis-renders or produces an empty section.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from unruh import schedule as sched
from unruh.server import temporal_context
from unruh.db import default_db_path, get_conn


@pytest.fixture
def isolated_db(tmp_path, monkeypatch):
    """Point the default DB path at a temp file for the duration of
    the test. The server's tool functions use get_conn() with no
    args, which resolves via default_db_path() — monkeypatching
    that lets us drive the public API without touching the real DB."""
    db = tmp_path / "test.db"
    monkeypatch.setattr("unruh.db.default_db_path", lambda: db)
    yield db


class TestAllLinks:
    def test_only_when_asked_for(self, isolated_db):
        with get_conn() as conn:
            a = sched.add_node(conn, type="task", label="old chore")
            for i in range(60):
                b = sched.add_node(conn, type="state", label=f"state {i}")
                sched.add_edge(conn, src=a, dst=b, kind="co_occurs_with")
        assert len(temporal_context(all_links=True)["schedule"]["edges"]) == 60
        assert len(temporal_context()["schedule"]["edges"]) == 50


class TestShape:
    def test_returns_stable_top_level_keys(self, isolated_db):
        result = temporal_context()
        assert set(result.keys()) >= {"ts", "schedule", "interests", "handoff"}

    def test_schedule_block_has_phase_and_window(self, isolated_db):
        result = temporal_context()
        assert "phase" in result["schedule"]
        assert "window" in result["schedule"]
        assert isinstance(result["schedule"]["window"], list)

    def test_interest_block_still_empty_in_m3(self, isolated_db):
        # M4 will populate these. Until then they're empty — the
        # thalamus.js formatter omits the interest sub-section when
        # both lists are empty, so this is the contract.
        result = temporal_context()
        assert result["interests"]["standing"] == []
        assert result["interests"]["live"] == []

    def test_handoff_block_still_empty_in_m3(self, isolated_db):
        # M6 will populate these.
        result = temporal_context()
        assert result["handoff"]["intent"] is None
        assert result["handoff"]["open_threads"] == []


class TestSchedulePopulation:
    def test_empty_schedule_returns_empty_window(self, isolated_db):
        result = temporal_context()
        assert result["schedule"]["phase"] is None
        assert result["schedule"]["window"] == []

    def test_added_event_shows_in_window(self, isolated_db):
        with get_conn() as conn:
            now = datetime.now(timezone.utc)
            sched.add_node(
                conn, type="event", label="Rowan's appointment",
                when=(now + timedelta(hours=1)).isoformat(timespec="seconds"),
            )
        result = temporal_context()
        labels = [n["label"] for n in result["schedule"]["window"]]
        assert "Rowan's appointment" in labels

    def test_event_a_few_days_out_now_shows(self, isolated_db):
        # The chat window reaches 7 days forward (not just ±12h), so a synced
        # calendar appointment next week surfaces in the briefing.
        with get_conn() as conn:
            now = datetime.now()
            sched.add_node(
                conn, type="event", label="Dentist next week",
                when=(now + timedelta(days=3)).isoformat(timespec="seconds"),
            )
        result = temporal_context()
        labels = [n["label"] for n in result["schedule"]["window"]]
        assert "Dentist next week" in labels

    def test_event_beyond_the_window_stays_out_of_chat(self, isolated_db):
        # …but a far-future event does NOT bloat the per-turn briefing (it
        # lives in the wider schedule/Map view instead).
        with get_conn() as conn:
            now = datetime.now()
            sched.add_node(
                conn, type="event", label="Far future thing",
                when=(now + timedelta(days=60)).isoformat(timespec="seconds"),
            )
        result = temporal_context()
        labels = [n["label"] for n in result["schedule"]["window"]]
        assert "Far future thing" not in labels

    def test_resolved_task_drops_out(self, isolated_db):
        with get_conn() as conn:
            t = sched.add_node(conn, type="task", label="laundry")
            sched.resolve(conn, id=t, resolution="done")
        result = temporal_context()
        labels = [n["label"] for n in result["schedule"]["window"]]
        assert "laundry" not in labels

    def test_current_phase_surfaces(self, isolated_db):
        with get_conn() as conn:
            now = datetime.now(timezone.utc)
            sched.add_node(
                conn, type="phase", label="afternoon work",
                when=(now - timedelta(hours=1)).isoformat(timespec="seconds"),
                end=(now + timedelta(hours=1)).isoformat(timespec="seconds"),
            )
        result = temporal_context()
        assert result["schedule"]["phase"] is not None
        assert result["schedule"]["phase"]["label"] == "afternoon work"
