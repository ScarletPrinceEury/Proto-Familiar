"""Unit tests for the schedule layer.

Run with: cd unruh && uv run pytest

Each test uses a fresh in-memory DB (via the `conn` fixture) so
tests are isolated and the on-disk data/unruh.db is never touched.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from unruh import schedule as sched
from unruh.db import MIGRATIONS_DIR, run_migrations, now_iso, to_local_naive, migrate_timestamps_to_local


@pytest.fixture
def conn():
    """Fresh in-memory DB with migrations applied. Uses deferred-
    transaction mode (no isolation_level=None) to match production
    db.get_conn() after the #A4 fix, so tests exercise the same
    commit/rollback semantics the real connection does."""
    c = sqlite3.connect(":memory:")
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA foreign_keys = ON")
    run_migrations(c)
    yield c
    c.close()


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


# ── Migrations ────────────────────────────────────────────────────────


class TestMigrations:
    def test_migrations_directory_exists(self):
        assert MIGRATIONS_DIR.exists()
        assert any(MIGRATIONS_DIR.glob("*.sql")), "expected at least one migration"

    def test_migrations_are_idempotent(self, conn):
        # Re-running should be a no-op (no exceptions).
        run_migrations(conn)
        run_migrations(conn)
        row = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        assert int(row["value"]) >= 1

    def test_expected_tables_exist(self, conn):
        tables = {r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"meta", "nodes", "edges"} <= tables


# ── Writes ────────────────────────────────────────────────────────────


class TestAddNode:
    def test_event_round_trip(self, conn):
        now = now_iso()
        nid = sched.add_node(conn, type="event", label="Rowan's appointment", when=now)
        row = conn.execute("SELECT * FROM nodes WHERE id = ?", (nid,)).fetchone()
        assert row["type"] == "event"
        assert row["label"] == "Rowan's appointment"
        assert row["when_ts"] == now
        assert row["layer"] == "schedule"

    def test_task_without_when_is_allowed(self, conn):
        # An open task without a deadline — the "general to do" case.
        nid = sched.add_node(conn, type="task", label="reply to email")
        row = conn.execute("SELECT when_ts, resolution FROM nodes WHERE id=?", (nid,)).fetchone()
        assert row["when_ts"] is None
        assert row["resolution"] is None

    def test_phase_requires_end(self, conn):
        with pytest.raises(ValueError, match="phase nodes require an 'end'"):
            sched.add_node(conn, type="phase", label="morning", when=now_iso())

    def test_event_requires_when(self, conn):
        with pytest.raises(ValueError, match="requires a 'when'"):
            sched.add_node(conn, type="event", label="X")

    def test_unknown_type_rejected(self, conn):
        with pytest.raises(ValueError, match="unknown schedule node type"):
            sched.add_node(conn, type="mystery", label="X", when=now_iso())

    def test_blank_label_rejected(self, conn):
        with pytest.raises(ValueError, match="label is required"):
            sched.add_node(conn, type="task", label="   ")


class TestHold:
    """M13 — 'hold' node type: a ward-protected "keep this time free" block.
    Time-occupying like an event (needs a `when`), but marks time as busy in
    availability derivations so it can't be booked over."""

    def test_hold_round_trip(self, conn):
        nid = sched.add_node(conn, type="hold", label="rest day", when="2099-07-09T00:00:00")
        row = conn.execute("SELECT * FROM nodes WHERE id = ?", (nid,)).fetchone()
        assert row["type"] == "hold"
        assert row["label"] == "rest day"
        assert row["layer"] == "schedule"

    def test_hold_requires_when(self, conn):
        with pytest.raises(ValueError, match="requires a 'when'"):
            sched.add_node(conn, type="hold", label="rest day")

    def test_hold_with_end(self, conn):
        nid = sched.add_node(
            conn,
            type="hold",
            label="buffer",
            when="2099-07-09T00:00:00",
            end="2099-07-09T23:59:59"
        )
        row = conn.execute("SELECT when_ts, end_ts FROM nodes WHERE id=?", (nid,)).fetchone()
        assert row["when_ts"] == "2099-07-09T00:00:00"
        assert row["end_ts"] == "2099-07-09T23:59:59"

    def test_hold_is_in_schedule_node_types(self):
        assert "hold" in sched.SCHEDULE_NODE_TYPES

    def test_hold_queryable_like_events(self, conn):
        now = datetime.now(timezone.utc)
        when = _iso(now + timedelta(hours=2))
        nid = sched.add_node(conn, type="hold", label="rest day", when=when)
        result = sched.get_window(conn)
        assert any(n["id"] == nid and n["type"] == "hold" for n in result["nodes"])

    def test_hold_can_be_resolved(self, conn):
        nid = sched.add_node(conn, type="hold", label="rest", when="2099-07-09T00:00:00")
        assert sched.resolve(conn, id=nid, resolution="cancelled")
        row = conn.execute("SELECT resolution FROM nodes WHERE id=?", (nid,)).fetchone()
        assert row["resolution"] == "cancelled"

    def test_hold_can_be_updated(self, conn):
        nid = sched.add_node(conn, type="hold", label="old", when="2099-07-09T00:00:00")
        assert sched.update_node(conn, id=nid, label="new hold")
        row = conn.execute("SELECT label FROM nodes WHERE id=?", (nid,)).fetchone()
        assert row["label"] == "new hold"

    def test_hold_can_be_deleted(self, conn):
        nid = sched.add_node(conn, type="hold", label="rest", when="2099-07-09T00:00:00")
        assert sched.delete_node(conn, id=nid)
        row = conn.execute("SELECT id FROM nodes WHERE id=?", (nid,)).fetchone()
        assert row is None


class TestAddEdge:
    def test_edge_round_trip(self, conn):
        a = sched.add_node(conn, type="task", label="prep")
        b = sched.add_node(conn, type="event", label="interview", when=now_iso())
        eid = sched.add_edge(conn, src=a, dst=b, kind="requires")
        row = conn.execute("SELECT * FROM edges WHERE id=?", (eid,)).fetchone()
        assert row["kind"] == "requires"
        assert row["src_id"] == a and row["dst_id"] == b

    def test_unknown_kind_rejected(self, conn):
        a = sched.add_node(conn, type="task", label="a")
        b = sched.add_node(conn, type="task", label="b")
        with pytest.raises(ValueError, match="unknown schedule edge kind"):
            sched.add_edge(conn, src=a, dst=b, kind="invents")

    def test_self_edge_rejected(self, conn):
        a = sched.add_node(conn, type="task", label="a")
        with pytest.raises(ValueError, match="cannot connect a node to itself"):
            sched.add_edge(conn, src=a, dst=a, kind="requires")

    def test_fk_violation_on_stale_id(self, conn):
        a = sched.add_node(conn, type="task", label="a")
        with pytest.raises(sqlite3.IntegrityError):
            sched.add_edge(conn, src=a, dst="00000000nope", kind="requires")

    def test_edges_cascade_when_node_deleted(self, conn):
        a = sched.add_node(conn, type="task", label="a")
        b = sched.add_node(conn, type="task", label="b")
        sched.add_edge(conn, src=a, dst=b, kind="requires")
        conn.execute("DELETE FROM nodes WHERE id = ?", (a,))
        remaining = conn.execute("SELECT COUNT(*) AS n FROM edges").fetchone()["n"]
        assert remaining == 0

    def test_delete_edge_removes_only_the_edge(self, conn):
        a = sched.add_node(conn, type="task", label="prep")
        b = sched.add_node(conn, type="event", label="interview", when=now_iso())
        eid = sched.add_edge(conn, src=a, dst=b, kind="requires")
        assert sched.delete_edge(conn, id=eid) is True
        # The edge is gone …
        assert conn.execute("SELECT COUNT(*) AS n FROM edges").fetchone()["n"] == 0
        # … but both endpoint nodes survive.
        assert conn.execute("SELECT COUNT(*) AS n FROM nodes").fetchone()["n"] == 2

    def test_delete_edge_unknown_id_returns_false(self, conn):
        assert sched.delete_edge(conn, id="00000000nope") is False


class TestConsequenceEdges:
    def test_co_occurs_with_is_a_valid_kind(self, conn):
        a = sched.add_node(conn, type="task", label="errands")
        b = sched.add_node(conn, type="state", label="low stretch", when=now_iso())
        eid = sched.add_edge(conn, src=a, dst=b, kind="co_occurs_with")
        row = conn.execute("SELECT kind FROM edges WHERE id=?", (eid,)).fetchone()
        assert row["kind"] == "co_occurs_with"

    def test_consequence_payload_round_trips(self, conn):
        a = sched.add_node(conn, type="task", label="skip dinner")
        b = sched.add_node(conn, type="state", label="crash", when=now_iso())
        eid = sched.add_edge(conn, src=a, dst=b, kind="causes", payload={
            "valence": "harm", "condition": "on_lapse", "horizon_hours": "4",
            "severity": "high", "certainty": "high", "observed": True,
        })
        import json
        p = json.loads(conn.execute("SELECT payload_json FROM edges WHERE id=?", (eid,)).fetchone()["payload_json"])
        assert p["valence"] == "harm" and p["condition"] == "on_lapse"
        assert p["horizon_hours"] == 4.0  # coerced to number
        assert p["observed"] is True

    def test_bad_valence_rejected(self, conn):
        a = sched.add_node(conn, type="task", label="a")
        b = sched.add_node(conn, type="state", label="b", when=now_iso())
        with pytest.raises(ValueError, match="unknown consequence valence"):
            sched.add_edge(conn, src=a, dst=b, kind="causes", payload={"valence": "spicy"})

    def test_bad_condition_rejected(self, conn):
        a = sched.add_node(conn, type="task", label="a")
        b = sched.add_node(conn, type="state", label="b", when=now_iso())
        with pytest.raises(ValueError, match="unknown consequence condition"):
            sched.add_edge(conn, src=a, dst=b, kind="causes", payload={"condition": "maybe"})

    def test_update_edge_merges_payload(self, conn):
        a = sched.add_node(conn, type="task", label="prep")
        b = sched.add_node(conn, type="event", label="interview", when=now_iso())
        eid = sched.add_edge(conn, src=a, dst=b, kind="requires")  # bare structural edge
        assert sched.update_edge(conn, id=eid, payload={"valence": "help", "certainty": "low"})
        import json
        p = json.loads(conn.execute("SELECT payload_json FROM edges WHERE id=?", (eid,)).fetchone()["payload_json"])
        assert p == {"valence": "help", "certainty": "low"}
        # a second partial update keeps prior keys
        sched.update_edge(conn, id=eid, payload={"certainty": "high"})
        p = json.loads(conn.execute("SELECT payload_json FROM edges WHERE id=?", (eid,)).fetchone()["payload_json"])
        assert p["valence"] == "help" and p["certainty"] == "high"

    def test_update_edge_unknown_id_returns_false(self, conn):
        assert sched.update_edge(conn, id="nope", payload={"valence": "help"}) is False


class TestResolve:
    def test_done_transition(self, conn):
        t = sched.add_node(conn, type="task", label="laundry")
        assert sched.resolve(conn, id=t, resolution="done")
        row = conn.execute("SELECT resolution FROM nodes WHERE id=?", (t,)).fetchone()
        assert row["resolution"] == "done"

    def test_unknown_id_returns_false(self, conn):
        assert sched.resolve(conn, id="not-an-id", resolution="done") is False

    def test_bad_resolution_rejected(self, conn):
        t = sched.add_node(conn, type="task", label="x")
        with pytest.raises(ValueError, match="unknown resolution"):
            sched.resolve(conn, id=t, resolution="kinda done")

    def test_resolve_stamps_acted_at(self, conn):
        import json
        t = sched.add_node(conn, type="task", label="laundry")
        sched.resolve(conn, id=t, resolution="done")
        p = json.loads(conn.execute("SELECT payload_json FROM nodes WHERE id=?", (t,)).fetchone()["payload_json"])
        assert "acted_at" in p
        # No window (no end) → no window_fraction.
        assert "window_fraction" not in p

    def test_resolve_records_window_fraction_for_a_window_task(self, conn):
        import json
        from datetime import datetime, timedelta, timezone
        # A 4-hour window opening 1h ago and closing 3h from now → acting
        # "now" lands at fraction 0.25.
        start = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(timespec="seconds")
        end   = (datetime.now(timezone.utc) + timedelta(hours=3)).isoformat(timespec="seconds")
        t = sched.add_node(conn, type="task", label="exercise", when=start, end=end)
        sched.resolve(conn, id=t, resolution="done")
        p = json.loads(conn.execute("SELECT payload_json FROM nodes WHERE id=?", (t,)).fetchone()["payload_json"])
        assert abs(p["window_fraction"] - 0.25) < 0.02

    def test_recurring_resolve_is_fail_closed_without_series(self, conn):
        # A recurring node's own resolution ends the WHOLE series — that is
        # never the silent default of an ambiguous call. resolve() must raise
        # and leave the anchor untouched, so a "cancel this week's wash day"
        # can't wipe out every future Sunday.
        t = sched.add_node(
            conn, type="task", label="Wash Day",
            payload={"recurrence": {"freq": "weekly"}},
        )
        with pytest.raises(sched.RecurringSeriesError) as exc:
            sched.resolve(conn, id=t, resolution="cancelled")
        assert exc.value.id == t
        assert exc.value.label == "Wash Day"
        # Anchor is still unresolved — the series survived.
        row = conn.execute("SELECT resolution FROM nodes WHERE id=?", (t,)).fetchone()
        assert row["resolution"] is None

    def test_recurring_resolve_with_series_true_ends_the_series(self, conn):
        # The deliberate opt-in: series=True is how the whole series is
        # intentionally cancelled.
        t = sched.add_node(
            conn, type="task", label="Bin Day",
            payload={"recurrence": {"freq": "weekly"}},
        )
        updated = sched.resolve(conn, id=t, resolution="cancelled", series=True)
        assert updated is True
        row = conn.execute("SELECT resolution FROM nodes WHERE id=?", (t,)).fetchone()
        assert row["resolution"] == "cancelled"

    def test_one_time_node_resolves_without_series_flag(self, conn):
        # The guard only fires for recurring nodes — a plain task still
        # resolves on the default (series=False) path.
        t = sched.add_node(conn, type="task", label="pay rent")
        assert sched.resolve(conn, id=t, resolution="done") is True
        row = conn.execute("SELECT resolution FROM nodes WHERE id=?", (t,)).fetchone()
        assert row["resolution"] == "done"

    def test_recurring_single_occurrence_still_resolves(self, conn):
        # The intended common path is untouched: resolving ONE occurrence
        # writes into payload.resolutions and never trips the series guard.
        import json
        t = sched.add_node(
            conn, type="task", label="weekly cleaning",
            payload={"recurrence": {"freq": "weekly"}},
        )
        assert sched.resolve_occurrence(
            conn, id=t, occurrence_date="2026-07-19", resolution="done",
        ) is True
        p = json.loads(conn.execute("SELECT payload_json FROM nodes WHERE id=?", (t,)).fetchone()["payload_json"])
        assert p["resolutions"]["2026-07-19"] == "done"
        # Series anchor itself remains unresolved.
        row = conn.execute("SELECT resolution FROM nodes WHERE id=?", (t,)).fetchone()
        assert row["resolution"] is None

    def test_occurrence_date_must_be_a_real_date(self, conn):
        # 2026-09 audit: occurrence_date used to accept any non-empty string, so
        # a garbage value wrote a key the recurrence expander never matches — a
        # silent no-op. Now rejected.
        t = sched.add_node(
            conn, type="task", label="weekly cleaning",
            payload={"recurrence": {"freq": "weekly"}},
        )
        with pytest.raises(ValueError):
            sched.resolve_occurrence(conn, id=t, occurrence_date="next sunday", resolution="done")

    def test_occurrence_date_datetime_is_normalised_to_ymd(self, conn):
        import json
        t = sched.add_node(
            conn, type="task", label="weekly cleaning",
            payload={"recurrence": {"freq": "weekly"}},
        )
        # A full datetime is truncated to its date (the key the expander matches).
        assert sched.resolve_occurrence(
            conn, id=t, occurrence_date="2026-07-19T14:00:00", resolution="done",
        ) is True
        p = json.loads(conn.execute("SELECT payload_json FROM nodes WHERE id=?", (t,)).fetchone()["payload_json"])
        assert p["resolutions"] == {"2026-07-19": "done"}


# ── Update / delete (M9b) ─────────────────────────────────────────────


class TestUpdateNode:
    def test_update_label(self, conn):
        t = sched.add_node(conn, type="task", label="old")
        assert sched.update_node(conn, id=t, label="new")
        row = conn.execute("SELECT label FROM nodes WHERE id=?", (t,)).fetchone()
        assert row["label"] == "new"

    def test_update_when_and_end(self, conn):
        # Plain local-naive input round-trips verbatim (the canonical path — the
        # Familiar writes local wall-clock; no offset to convert).
        t = sched.add_node(conn, type="task", label="x")
        assert sched.update_node(conn, id=t, when="2030-01-01T12:00:00", end="2030-01-01T13:00:00")
        row = conn.execute("SELECT when_ts, end_ts FROM nodes WHERE id=?", (t,)).fetchone()
        assert row["when_ts"] == "2030-01-01T12:00:00"
        assert row["end_ts"]  == "2030-01-01T13:00:00"

    def test_update_clears_when_with_empty_string(self, conn):
        t = sched.add_node(conn, type="event", label="x", when="2030-01-01T12:00:00+00:00")
        assert sched.update_node(conn, id=t, when="")
        row = conn.execute("SELECT when_ts FROM nodes WHERE id=?", (t,)).fetchone()
        assert row["when_ts"] is None

    def test_update_replaces_payload(self, conn):
        t = sched.add_node(conn, type="task", label="x", payload={"a": 1, "b": 2})
        assert sched.update_node(conn, id=t, payload={"c": 3})
        import json as _json
        row = conn.execute("SELECT payload_json FROM nodes WHERE id=?", (t,)).fetchone()
        assert _json.loads(row["payload_json"]) == {"c": 3}

    def test_update_unknown_id_returns_false(self, conn):
        assert sched.update_node(conn, id="nope", label="x") is False

    def test_update_no_fields_returns_false(self, conn):
        t = sched.add_node(conn, type="task", label="x")
        assert sched.update_node(conn, id=t) is False

    def test_update_empty_label_rejected(self, conn):
        t = sched.add_node(conn, type="task", label="x")
        with pytest.raises(ValueError, match="label cannot be cleared"):
            sched.update_node(conn, id=t, label="   ")

    def test_update_does_not_touch_interest_layer_nodes(self, conn):
        # Manually insert an interest-layer node and confirm update_node ignores it.
        conn.execute(
            "INSERT INTO nodes (id, layer, type, label, payload_json, created_at, updated_at) "
            "VALUES ('iv', 'interest', 'live_interest', 'curiosity', '{}', ?, ?)",
            (now_iso(), now_iso()),
        )
        assert sched.update_node(conn, id="iv", label="hijacked") is False
        row = conn.execute("SELECT label FROM nodes WHERE id='iv'").fetchone()
        assert row["label"] == "curiosity"


class TestReminders:
    """M11 — reminders are schedule nodes of type='reminder' with
    when_ts as the fire time. get_due_reminders returns the pending
    ones whose fire time has arrived; reminders_health surfaces
    counts + next/last timestamps so the scheduler can be monitored."""

    def test_reminder_requires_when(self, conn):
        with pytest.raises(ValueError, match="requires a 'when'"):
            sched.add_node(conn, type="reminder", label="ping")

    def test_get_due_returns_only_past(self, conn):
        past   = _iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        future = _iso(datetime.now(timezone.utc) + timedelta(hours=1))
        a = sched.add_node(conn, type="reminder", label="now-due",  when=past)
        b = sched.add_node(conn, type="reminder", label="not-yet",  when=future)
        due = sched.get_due_reminders(conn)
        ids = [r["id"] for r in due]
        assert a     in ids
        assert b not in ids

    def test_get_due_skips_resolved(self, conn):
        past = _iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        a = sched.add_node(conn, type="reminder", label="fired",     when=past)
        b = sched.add_node(conn, type="reminder", label="cancelled", when=past)
        c = sched.add_node(conn, type="reminder", label="pending",   when=past)
        sched.resolve(conn, id=a, resolution="fired")
        sched.resolve(conn, id=b, resolution="cancelled")
        due_ids = [r["id"] for r in sched.get_due_reminders(conn)]
        assert c     in due_ids
        assert a not in due_ids
        assert b not in due_ids

    def test_fired_resolution_is_accepted(self, conn):
        past = _iso(datetime.now(timezone.utc) - timedelta(minutes=1))
        r = sched.add_node(conn, type="reminder", label="x", when=past)
        assert sched.resolve(conn, id=r, resolution="fired")

    def test_due_sorted_by_when_ascending(self, conn):
        t1 = _iso(datetime.now(timezone.utc) - timedelta(minutes=10))
        t2 = _iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        t3 = _iso(datetime.now(timezone.utc) - timedelta(minutes=1))
        # Insert out of order
        sched.add_node(conn, type="reminder", label="b", when=t2)
        sched.add_node(conn, type="reminder", label="c", when=t3)
        sched.add_node(conn, type="reminder", label="a", when=t1)
        due = sched.get_due_reminders(conn)
        assert [r["label"] for r in due] == ["a", "b", "c"]

    def test_health_counts(self, conn):
        past   = _iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        future = _iso(datetime.now(timezone.utc) + timedelta(hours=1))
        sched.add_node(conn, type="reminder", label="overdue",  when=past)
        sched.add_node(conn, type="reminder", label="overdue2", when=past)
        sched.add_node(conn, type="reminder", label="upcoming", when=future)
        fired = sched.add_node(conn, type="reminder", label="done", when=past)
        sched.resolve(conn, id=fired, resolution="fired")

        h = sched.reminders_health(conn)
        assert h["total"]   == 4
        assert h["pending"] == 3
        assert h["overdue"] == 2
        assert h["recurring"] == 0
        assert h["next_fires_at"] is not None
        assert h["last_fired"]    is not None

    def test_due_leaves_repeating_reminders_out(self, conn):
        # A repeating reminder's when_ts is only its first date; its dates are
        # fired Node-side, each marked with resolve_occurrence. Returning the
        # anchor here used to fire it once and end the series.
        past = _iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        once = sched.add_node(conn, type="reminder", label="once", when=past)
        daily = sched.add_node(
            conn, type="reminder", label="daily", when=past,
            payload={"recurrence": {"freq": "daily"}},
        )
        due_ids = [r["id"] for r in sched.get_due_reminders(conn)]
        assert once in due_ids
        assert daily not in due_ids

    def test_health_counts_repeating_reminders_apart(self, conn):
        # A running series would otherwise sit in `overdue` forever.
        past = _iso(datetime.now(timezone.utc) - timedelta(days=3))
        sched.add_node(conn, type="reminder", label="once", when=past)
        sched.add_node(
            conn, type="reminder", label="daily", when=past,
            payload={"recurrence": {"freq": "daily"}},
        )
        ended = sched.add_node(
            conn, type="reminder", label="ended", when=past,
            payload={"recurrence": {"freq": "weekly"}},
        )
        sched.resolve(conn, id=ended, resolution="cancelled", series=True)
        h = sched.reminders_health(conn)
        assert h["total"] == 3
        assert h["pending"] == 1
        assert h["overdue"] == 1
        assert h["recurring"] == 1

    def test_a_fired_date_keeps_the_series_running(self, conn):
        past = _iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        daily = sched.add_node(
            conn, type="reminder", label="daily", when=past,
            payload={"recurrence": {"freq": "daily"}},
        )
        assert sched.resolve_occurrence(conn, id=daily, occurrence_date=past[:10], resolution="fired")
        node = sched.get_node(conn, id=daily)
        assert "resolution" not in node
        assert node["payload"]["resolutions"] == {past[:10]: "fired"}
        assert [n["id"] for n in sched.list_recurring(conn)] == [daily]


class TestListPhases:
    """list_phases is date-independent — returns every phase regardless
    of when_ts. This was added to fix the Routine-tab regression where
    phases stamped on a previous date disappeared from get_window."""

    def _phase(self, conn, label: str, when: str, end: str):
        return sched.add_node(conn, type="phase", label=label, when=when, end=end)

    def test_returns_all_phases_regardless_of_date(self, conn):
        old   = _iso(datetime.now(timezone.utc) - timedelta(days=30))
        older = _iso(datetime.now(timezone.utc) - timedelta(days=365))
        oldend   = _iso(datetime.now(timezone.utc) - timedelta(days=30) + timedelta(hours=4))
        olderend = _iso(datetime.now(timezone.utc) - timedelta(days=365) + timedelta(hours=4))
        self._phase(conn, "morning",   old, oldend)
        self._phase(conn, "afternoon", older, olderend)
        phases = sched.list_phases(conn)
        labels = sorted(p["label"] for p in phases)
        assert labels == ["afternoon", "morning"]

    def test_excludes_resolved_by_default(self, conn):
        a = self._phase(conn, "morning",  _iso(datetime.now(timezone.utc)),
                                          _iso(datetime.now(timezone.utc) + timedelta(hours=4)))
        b = self._phase(conn, "evening",  _iso(datetime.now(timezone.utc) + timedelta(hours=8)),
                                          _iso(datetime.now(timezone.utc) + timedelta(hours=12)))
        sched.resolve(conn, id=a, resolution="cancelled")
        phases = sched.list_phases(conn)
        labels = [p["label"] for p in phases]
        assert labels == ["evening"]
        assert b in [p["id"] for p in phases]

    def test_include_resolved_surfaces_them(self, conn):
        a = self._phase(conn, "morning",  _iso(datetime.now(timezone.utc)),
                                          _iso(datetime.now(timezone.utc) + timedelta(hours=4)))
        sched.resolve(conn, id=a, resolution="cancelled")
        phases = sched.list_phases(conn, include_resolved=True)
        assert any(p["label"] == "morning" for p in phases)

    def test_does_not_return_other_node_types(self, conn):
        sched.add_node(conn, type="task", label="laundry")
        sched.add_node(conn, type="event", label="dentist",
                       when=_iso(datetime.now(timezone.utc) + timedelta(days=2)))
        self._phase(conn, "morning",
                    _iso(datetime.now(timezone.utc)),
                    _iso(datetime.now(timezone.utc) + timedelta(hours=4)))
        phases = sched.list_phases(conn)
        assert all(p["type"] == "phase" for p in phases)
        assert len(phases) == 1

    def test_does_not_return_interest_layer_nodes(self, conn):
        # Mimic an interest-layer phase-typed row (shouldn't exist, but
        # defensively confirm the layer guard.)
        conn.execute(
            "INSERT INTO nodes (id, layer, type, label, payload_json, created_at, updated_at) "
            "VALUES ('iv', 'interest', 'phase', 'never-active', '{}', ?, ?)",
            (now_iso(), now_iso()),
        )
        phases = sched.list_phases(conn)
        assert phases == []


class TestDeleteNode:
    def test_delete_existing(self, conn):
        t = sched.add_node(conn, type="task", label="kill me")
        assert sched.delete_node(conn, id=t)
        row = conn.execute("SELECT id FROM nodes WHERE id=?", (t,)).fetchone()
        assert row is None

    def test_delete_cascades_edges(self, conn):
        a = sched.add_node(conn, type="task", label="a")
        b = sched.add_node(conn, type="task", label="b")
        sched.add_edge(conn, src=a, dst=b, kind="causes")
        assert sched.delete_node(conn, id=a)
        # Edge should also be gone (ON DELETE CASCADE).
        rows = conn.execute("SELECT COUNT(*) AS n FROM edges").fetchone()
        assert rows["n"] == 0

    def test_delete_unknown_id_returns_false(self, conn):
        assert sched.delete_node(conn, id="nope") is False

    def test_delete_does_not_touch_interest_layer(self, conn):
        conn.execute(
            "INSERT INTO nodes (id, layer, type, label, payload_json, created_at, updated_at) "
            "VALUES ('iv2', 'interest', 'live_interest', 'curiosity', '{}', ?, ?)",
            (now_iso(), now_iso()),
        )
        assert sched.delete_node(conn, id="iv2") is False
        row = conn.execute("SELECT id FROM nodes WHERE id='iv2'").fetchone()
        assert row is not None


class TestMarkAlerted:
    def test_event_channel_stamps_alerted_at(self, conn):
        e = sched.add_node(conn, type="event", label="appt", when="2099-07-09T14:00:00")
        assert sched.mark_alerted(conn, id=e)
        row = conn.execute("SELECT payload_json FROM nodes WHERE id=?", (e,)).fetchone()
        import json
        p = json.loads(row["payload_json"])
        assert "alerted_at" in p and "weather_alerted_at" not in p

    def test_weather_channel_is_separate(self, conn):
        e = sched.add_node(conn, type="event", label="market", when="2099-07-09T14:00:00")
        # Both channels for the same one-time event coexist without collision.
        assert sched.mark_alerted(conn, id=e, kind="event")
        assert sched.mark_alerted(conn, id=e, kind="weather")
        import json
        p = json.loads(conn.execute("SELECT payload_json FROM nodes WHERE id=?", (e,)).fetchone()["payload_json"])
        assert "alerted_at" in p and "weather_alerted_at" in p

    def test_weather_channel_per_occurrence(self, conn):
        e = sched.add_node(conn, type="event", label="walk", when="2099-07-09T14:00:00")
        assert sched.mark_alerted(conn, id=e, occurrence_date="2099-07-09", kind="weather")
        import json
        p = json.loads(conn.execute("SELECT payload_json FROM nodes WHERE id=?", (e,)).fetchone()["payload_json"])
        assert p["weather_alerts"]["2099-07-09"]
        assert "alerts" not in p   # coming-up channel untouched

    def test_unknown_id_returns_false(self, conn):
        assert sched.mark_alerted(conn, id="nope", kind="weather") is False


class TestStampElapsed:
    """Causal-chain fix piece 4 (ward-signed): payload.elapsed_at on one-off
    events past their end by more than `hours`, resolution untouched."""

    def _payload(self, conn, nid):
        import json
        row = conn.execute("SELECT payload_json FROM nodes WHERE id=?", (nid,)).fetchone()
        return json.loads(row["payload_json"] or "{}")

    def test_stamps_past_unresolved_event_and_keeps_it_unresolved(self, conn):
        e = sched.add_node(conn, type="event", label="Dentist", when="2026-07-15T14:00:00")
        out = sched.stamp_elapsed(conn, hours=24, now="2026-07-17T14:00:01")
        assert out["count"] == 1 and out["stamped"][0]["id"] == e
        assert self._payload(conn, e)["elapsed_at"]
        row = conn.execute("SELECT resolution FROM nodes WHERE id=?", (e,)).fetchone()
        assert row["resolution"] is None   # observation, never a resolution

    def test_threshold_measured_from_end_when_present(self, conn):
        # Started 30h ago but ended only 2h ago → NOT elapsed at 24h.
        sched.add_node(conn, type="event", label="Retreat",
                       when="2026-07-16T08:00:00", end="2026-07-17T12:00:00")
        out = sched.stamp_elapsed(conn, hours=24, now="2026-07-17T14:00:00")
        assert out["count"] == 0

    def test_leaves_future_recent_resolved_recurring_and_needs_alone(self, conn):
        sched.add_node(conn, type="event", label="Future", when="2099-01-01T10:00:00")
        sched.add_node(conn, type="event", label="Recent", when="2026-07-17T10:00:00")
        done = sched.add_node(conn, type="event", label="Done", when="2026-07-01T10:00:00")
        sched.resolve(conn, id=done, resolution="done")
        sched.add_node(conn, type="event", label="Weekly",
                       when="2026-01-05T10:00:00",
                       payload={"recurrence": {"freq": "weekly"}})
        sched.add_node(conn, type="task", label="Meds",
                       when="2026-07-01T09:00:00", end="2026-07-01T11:00:00",
                       payload={"need": True})
        out = sched.stamp_elapsed(conn, hours=24, now="2026-07-17T14:00:00")
        assert out["count"] == 0

    def test_idempotent(self, conn):
        sched.add_node(conn, type="event", label="Old", when="2026-07-10T10:00:00")
        first = sched.stamp_elapsed(conn, hours=24, now="2026-07-17T14:00:00")
        second = sched.stamp_elapsed(conn, hours=24, now="2026-07-17T15:00:00")
        assert first["count"] == 1 and second["count"] == 0

    def test_hours_clamped(self, conn):
        # hours=0 clamps to 1h, so a 30min-past event is NOT stamped.
        sched.add_node(conn, type="event", label="Just now", when="2026-07-17T13:30:00")
        out = sched.stamp_elapsed(conn, hours=0, now="2026-07-17T14:00:00")
        assert out["count"] == 0


# ── Reads ─────────────────────────────────────────────────────────────


class TestGetWindow:
    def test_empty_db_returns_empty_lists(self, conn):
        result = sched.get_window(conn)
        assert result["nodes"] == []
        assert result["edges"] == []
        assert "from" in result and "to" in result

    def test_node_inside_window_is_returned(self, conn):
        now = datetime.now(timezone.utc)
        nid = sched.add_node(conn, type="event", label="in-window",
                             when=_iso(now + timedelta(hours=1)))
        result = sched.get_window(conn)
        assert any(n["id"] == nid for n in result["nodes"])

    def test_node_far_outside_window_is_excluded(self, conn):
        now = datetime.now(timezone.utc)
        sched.add_node(conn, type="event", label="far past",
                       when=_iso(now - timedelta(days=10)))
        result = sched.get_window(conn)
        assert result["nodes"] == []

    def test_open_task_with_no_when_is_included_by_default(self, conn):
        nid = sched.add_node(conn, type="task", label="open task")
        result = sched.get_window(conn)
        assert any(n["id"] == nid for n in result["nodes"])

    def test_open_task_can_be_excluded(self, conn):
        sched.add_node(conn, type="task", label="open task")
        result = sched.get_window(conn, include_open_tasks=False)
        assert result["nodes"] == []

    def test_resolved_task_with_no_when_is_excluded(self, conn):
        t = sched.add_node(conn, type="task", label="done task")
        sched.resolve(conn, id=t, resolution="done")
        result = sched.get_window(conn)
        # Resolved + no when → falls out of both window and open-task branches.
        assert not any(n["id"] == t for n in result["nodes"])

    def test_edges_touching_returned_nodes_are_included(self, conn):
        now = datetime.now(timezone.utc)
        a = sched.add_node(conn, type="task", label="prep",
                           when=_iso(now + timedelta(hours=1)))
        b = sched.add_node(conn, type="event", label="interview",
                           when=_iso(now + timedelta(hours=2)))
        eid = sched.add_edge(conn, src=a, dst=b, kind="requires")
        result = sched.get_window(conn)
        assert any(e["id"] == eid for e in result["edges"])

    # ── The consequence-graph visibility regression (the "causal system
    #    doesn't work" defect). Edges must be fetched even when their
    #    endpoints are outside the time window, and those endpoints must
    #    ride along in `linked` so renderers can resolve their labels. ──

    def test_state_node_needs_no_when(self, conn):
        nid = sched.add_node(conn, type="state", label="crash")
        row = conn.execute("SELECT when_ts FROM nodes WHERE id = ?", (nid,)).fetchone()
        assert row["when_ts"] is None

    def test_edge_to_undated_state_is_returned_with_linked_endpoint(self, conn):
        now = datetime.now(timezone.utc)
        task = sched.add_node(conn, type="task", label="skip dinner",
                              when=_iso(now + timedelta(hours=1)))
        state = sched.add_node(conn, type="state", label="crash")
        eid = sched.add_edge(conn, src=task, dst=state, kind="causes",
                             payload={"valence": "harm", "condition": "on_lapse"})
        result = sched.get_window(conn)
        assert any(e["id"] == eid for e in result["edges"])
        # The undated state is not a window node — it must arrive as linked.
        assert not any(n["id"] == state for n in result["nodes"])
        assert any(n["id"] == state for n in result["linked"])

    def test_edge_between_two_out_of_window_nodes_is_still_returned(self, conn):
        # The flagship rot case: a recurring anchor stamped months ago,
        # pointing at a state authored days ago. Neither endpoint is a
        # window node; the edge and BOTH endpoints must still be visible.
        now = datetime.now(timezone.utc)
        anchor = sched.add_node(conn, type="event", label="dinner",
                                when=_iso(now - timedelta(days=90)),
                                payload={"recurrence": {"freq": "daily"}})
        state = sched.add_node(conn, type="state", label="crash")
        eid = sched.add_edge(conn, src=anchor, dst=state, kind="causes",
                             payload={"valence": "harm", "condition": "on_lapse"})
        result = sched.get_window(conn)
        assert any(e["id"] == eid for e in result["edges"])
        linked_ids = {n["id"] for n in result["linked"]}
        assert anchor in linked_ids and state in linked_ids

    def _many_links(self, conn, n=60):
        """n old links, then a forecast made last."""
        a = sched.add_node(conn, type="task", label="old chore")
        for i in range(n):
            b = sched.add_node(conn, type="state", label=f"state {i}")
            sched.add_edge(conn, src=a, dst=b, kind="co_occurs_with", payload={"note": str(i)})
        src = sched.add_node(conn, type="event", label="concert",
                             when=_iso(datetime.now(timezone.utc) - timedelta(days=30)))
        dst = sched.add_node(conn, type="state", label="calm evening")
        return sched.add_edge(conn, src=src, dst=dst, kind="causes", payload={"valence": "help"}), src, dst

    def test_all_links_hands_over_every_link_newest_first(self, conn):
        newest, src, dst = self._many_links(conn)
        result = sched.get_window(conn, limit=50, all_links=True)
        assert len(result["edges"]) == 61
        assert result["edges"][0]["id"] == newest
        # Both ends of every link can be looked up.
        known = {n["id"] for n in result["nodes"] + result["linked"]}
        assert {src, dst} <= known
        assert all(e["src"] in known and e["dst"] in known for e in result["edges"])

    def test_without_all_links_the_limit_still_caps_them(self, conn):
        self._many_links(conn)
        result = sched.get_window(conn, limit=50)
        assert len(result["edges"]) == 50
        assert len(result["linked"]) <= 50

    def test_linked_excludes_nodes_already_in_window(self, conn):
        now = datetime.now(timezone.utc)
        a = sched.add_node(conn, type="task", label="prep",
                           when=_iso(now + timedelta(hours=1)))
        b = sched.add_node(conn, type="event", label="interview",
                           when=_iso(now + timedelta(hours=2)))
        sched.add_edge(conn, src=a, dst=b, kind="requires")
        result = sched.get_window(conn)
        assert result["linked"] == []

    def test_limit_respected(self, conn):
        now = datetime.now(timezone.utc)
        for i in range(10):
            sched.add_node(conn, type="event", label=f"e{i}",
                           when=_iso(now + timedelta(minutes=i)))
        result = sched.get_window(conn, limit=3)
        assert len(result["nodes"]) == 3

    def test_explicit_window(self, conn):
        a_when = "2026-05-18T10:00:00+00:00"
        sched.add_node(conn, type="event", label="in", when=a_when)
        sched.add_node(conn, type="event", label="out", when="2026-06-01T10:00:00+00:00")
        result = sched.get_window(
            conn, from_ts="2026-05-18T00:00:00+00:00",
                  to_ts="2026-05-19T00:00:00+00:00",
        )
        labels = {n["label"] for n in result["nodes"]}
        assert labels == {"in"}


class TestCurrentPhase:
    def test_none_when_no_phase(self, conn):
        assert sched.current_phase(conn) is None

    def test_returns_containing_phase(self, conn):
        # Phase from 1h ago to 1h from now → should contain 'now'.
        now = datetime.now(timezone.utc)
        sched.add_node(conn, type="phase", label="now-phase",
                       when=_iso(now - timedelta(hours=1)),
                       end=_iso(now + timedelta(hours=1)))
        result = sched.current_phase(conn)
        assert result is not None
        assert result["label"] == "now-phase"

    def test_boundary_belongs_to_starting_phase(self, conn):
        # Two back-to-back phases. At the boundary instant, the LATER
        # one (whose when_ts equals 'at') wins. The earlier one's
        # end_ts equals 'at', and the SQL uses `at < end_ts`, so it
        # falls out — the later one's `when_ts <= at` matches.
        boundary = "2026-05-18T12:00:00+00:00"
        sched.add_node(conn, type="phase", label="morning",
                       when="2026-05-18T09:00:00+00:00", end=boundary)
        sched.add_node(conn, type="phase", label="afternoon",
                       when=boundary, end="2026-05-18T17:00:00+00:00")
        result = sched.current_phase(conn, at=boundary)
        assert result is not None
        assert result["label"] == "afternoon"


# ── Node payload round-trip ───────────────────────────────────────────


class TestPayload:
    def test_payload_round_trips(self, conn):
        nid = sched.add_node(conn, type="task", label="x",
                             payload={"source": "user", "tags": ["urgent"]})
        result = sched.get_window(conn)
        node = next(n for n in result["nodes"] if n["id"] == nid)
        assert node["payload"] == {"source": "user", "tags": ["urgent"]}

    def test_empty_payload_is_dropped_from_wire(self, conn):
        nid = sched.add_node(conn, type="task", label="x")
        result = sched.get_window(conn)
        node = next(n for n in result["nodes"] if n["id"] == nid)
        assert "payload" not in node


# ── Local-time model (the timezone-bug fix) ───────────────────────────────────

class TestLocalTime:
    """Unruh stores and compares LOCAL-naive wall-clock. The Familiar writes
    plain local time; a stray offset is normalised in code; and a reminder set
    for a past local time actually comes due (the bug: a naive when_ts that the
    old UTC string-comparison never matched)."""

    def test_to_local_naive_passes_naive_through(self):
        assert to_local_naive("2026-06-26T14:56:00") == "2026-06-26T14:56:00"
        assert to_local_naive("2026-06-26T14:56") == "2026-06-26T14:56:00"  # seconds normalised
        assert to_local_naive(None) is None

    def test_to_local_naive_converts_offset_to_local_same_instant(self):
        # An offset-bearing value loses its offset but keeps the instant: the
        # naive result, re-read in local tz, equals the original instant.
        out = to_local_naive("2026-06-26T12:00:00+00:00")
        assert "+" not in out and "Z" not in out
        expected = datetime.fromisoformat("2026-06-26T12:00:00+00:00").astimezone().replace(tzinfo=None)
        assert out == expected.isoformat(timespec="seconds")

    def test_add_node_stores_plain_local(self, conn):
        nid = sched.add_node(conn, type="event", label="x", when="2030-01-01T09:00:00")
        row = conn.execute("SELECT when_ts FROM nodes WHERE id=?", (nid,)).fetchone()
        assert row["when_ts"] == "2030-01-01T09:00:00"  # verbatim, no offset added

    def test_naive_past_reminder_is_due(self, conn):
        # THE regression: a reminder set for a local time in the past must fire.
        past = (datetime.now() - timedelta(minutes=10)).isoformat(timespec="seconds")
        sched.add_node(conn, type="reminder", label="meds", when=past)
        due = sched.get_due_reminders(conn)
        assert len(due) == 1 and due[0]["label"] == "meds"

    def test_naive_future_reminder_is_not_due(self, conn):
        future = (datetime.now() + timedelta(hours=2)).isoformat(timespec="seconds")
        sched.add_node(conn, type="reminder", label="later", when=future)
        assert sched.get_due_reminders(conn) == []

    def test_migration_normalises_offset_when_ts_to_local(self, conn):
        # Simulate a pre-migration row written under the old UTC regime by
        # inserting an offset-bearing when_ts directly (bypassing add_node).
        conn.execute(
            "INSERT INTO nodes (id, layer, type, label, payload_json, when_ts, created_at, updated_at) "
            "VALUES ('old1', 'schedule', 'event', 'legacy', '{}', '2026-06-26T12:00:00+00:00', ?, ?)",
            (now_iso(), now_iso()),
        )
        n = migrate_timestamps_to_local(conn)
        assert n == 1
        row = conn.execute("SELECT when_ts FROM nodes WHERE id='old1'").fetchone()
        assert "+" not in row["when_ts"] and "Z" not in row["when_ts"]
        expected = datetime.fromisoformat("2026-06-26T12:00:00+00:00").astimezone().replace(tzinfo=None)
        assert row["when_ts"] == expected.isoformat(timespec="seconds")
        # Idempotent: a second run touches nothing (flag is set).
        assert migrate_timestamps_to_local(conn) == 0

    def test_get_window_normalizes_utc_bounds_to_local(self, conn, monkeypatch):
        """Regression test: get_window normalizes caller-supplied UTC bounds
        through to_local_naive before string-comparing against stored local-naive
        when_ts. BEFORE the fix, a UTC-Z bound would be compared as-is against
        naive local times, sliding the window by the UTC offset on a cross-zone
        server. After the fix, both UTC and naive-local queries return the same
        event."""
        from unruh import db

        # Set the ward zone to PDT (UTC-7) and clear the cached zone.
        monkeypatch.setenv("TZ", "America/Los_Angeles")
        db._ZONE_CACHE.clear()

        # Verify the zone loaded correctly.
        zone = db._local_zone()
        assert zone is not None, "Failed to load America/Los_Angeles zone"

        # Add an event at local 2026-07-24T14:00:00.
        nid = sched.add_node(
            conn, type="event", label="PDT event", when="2026-07-24T14:00:00"
        )

        # Query with naive local bounds covering that day.
        result_naive = sched.get_window(
            conn,
            from_ts="2026-07-24T00:00:00",
            to_ts="2026-07-24T23:59:59",
        )
        naive_nodes = [n for n in result_naive["nodes"] if n["id"] == nid]
        assert (
            len(naive_nodes) == 1
        ), f"Expected 1 node in naive query, got {len(naive_nodes)}"

        # Query with UTC Z bounds covering the SAME local day.
        # PDT = UTC-7, so local 00:00 = 07:00Z, local 23:59 = 06:59Z (next day).
        result_utc = sched.get_window(
            conn,
            from_ts="2026-07-24T07:00:00Z",
            to_ts="2026-07-25T06:59:00Z",
        )
        utc_nodes = [n for n in result_utc["nodes"] if n["id"] == nid]
        assert (
            len(utc_nodes) == 1
        ), f"Expected 1 node in UTC-Z query, got {len(utc_nodes)}"

        # Both queries return the same event (same count and same node).
        assert naive_nodes[0]["id"] == utc_nodes[0]["id"]
        assert naive_nodes[0]["label"] == utc_nodes[0]["label"]


# ── Readable slug ids + schedule search (0.8.x id overhaul) ────────────


class TestSlugIds:
    def test_node_id_is_label_slug(self, conn):
        nid = sched.add_node(conn, type="event", label="Dentist appointment",
                             when="2026-07-02T14:00:00")
        assert nid.startswith("dentist-appointment-")
        assert len(nid) <= 32  # far shorter than uuid4 hex in practice

    def test_edge_id_is_kind_slug(self, conn):
        a = sched.add_node(conn, type="task", label="scan")
        b = sched.add_node(conn, type="task", label="find")
        eid = sched.add_edge(conn, src=a, dst=b, kind="requires")
        assert eid.startswith("requires-")

    def test_collision_retries_to_unique(self, conn):
        # Same label many times: every id must still be unique.
        ids = {sched.add_node(conn, type="task", label="water the plants")
               for _ in range(40)}
        assert len(ids) == 40

    def test_unicode_label_falls_back_to_kind(self, conn):
        nid = sched.add_node(conn, type="event", label="日本語のみ",
                             when="2026-07-02T14:00:00")
        assert nid.startswith("event-")  # no ascii words → kind + suffix

    def test_old_hex_ids_still_addressable(self, conn):
        # Coexistence: a legacy uuid4-hex row keeps working with every reader.
        import uuid, json
        legacy = uuid.uuid4().hex
        conn.execute(
            """INSERT INTO nodes (id, layer, type, label, payload_json, when_ts, end_ts,
                                   resolution, weight, last_touched, created_at, updated_at)
               VALUES (?, 'schedule', 'task', 'legacy row', '{}', NULL, NULL,
                       NULL, NULL, NULL, '2026-01-01T00:00:00', '2026-01-01T00:00:00')""",
            (legacy,),
        )
        assert sched.get_node(conn, id=legacy)["label"] == "legacy row"
        assert sched.resolve(conn, id=legacy, resolution="done") is True


class TestFindNodes:
    def test_finds_by_substring_any_horizon(self, conn):
        far = "2027-03-10T09:00:00"  # way beyond any briefing window
        nid = sched.add_node(conn, type="event", label="Dentist — cleaning", when=far)
        matches = sched.find_nodes(conn, query="dentist")
        assert [m["id"] for m in matches] == [nid]
        assert matches[0]["when"] == far

    def test_case_insensitive_and_resolved_excluded_by_default(self, conn):
        done = sched.add_node(conn, type="task", label="Dentist paperwork")
        sched.resolve(conn, id=done, resolution="done")
        live = sched.add_node(conn, type="task", label="dentist follow-up")
        assert [m["id"] for m in sched.find_nodes(conn, query="DENTIST")] == [live]
        both = sched.find_nodes(conn, query="dentist", include_resolved=True)
        assert {m["id"] for m in both} == {done, live}

    def test_upcoming_sorts_before_undated_and_past(self, conn):
        past = sched.add_node(conn, type="event", label="thing past", when="2020-01-01T09:00:00")
        undated = sched.add_node(conn, type="task", label="thing undated")
        soon = sched.add_node(conn, type="event", label="thing soon", when="2099-01-01T09:00:00")
        order = [m["id"] for m in sched.find_nodes(conn, query="thing")]
        assert order == [soon, undated, past]

    def test_empty_query_rejected(self, conn):
        import pytest as _pytest
        with _pytest.raises(ValueError):
            sched.find_nodes(conn, query="   ")


class TestIdsToSlugs:
    def _legacy_node(self, conn, label, hexid=None):
        import uuid, json as _json
        nid = hexid or uuid.uuid4().hex
        conn.execute(
            """INSERT INTO nodes (id, layer, type, label, payload_json, when_ts, end_ts,
                                   resolution, weight, last_touched, created_at, updated_at)
               VALUES (?, 'schedule', 'task', ?, '{}', NULL, NULL,
                       NULL, NULL, NULL, '2026-01-01T00:00:00', '2026-01-01T00:00:00')""",
            (nid, label),
        )
        return nid

    def test_rekeys_nodes_edges_and_references(self, conn):
        from unruh.db import ids_to_slugs
        import uuid
        a = self._legacy_node(conn, "water the plants")
        b = self._legacy_node(conn, "buy watering can")
        # legacy edge id + references to legacy node ids
        eid = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO edges (id, src_id, dst_id, kind, payload_json, created_at) VALUES (?,?,?,?,'{}','2026-01-01T00:00:00')",
            (eid, a, b, "requires"),
        )
        r = ids_to_slugs(conn)
        assert r["nodes"] == 2 and r["edges"] == 1
        new_a, new_b = r["mapping"][a], r["mapping"][b]
        assert new_a.startswith("water-the-plants-")
        # edge endpoints followed the re-key; edge id itself is kind-slugged
        edge = conn.execute("SELECT * FROM edges").fetchone()
        assert edge["src_id"] == new_a and edge["dst_id"] == new_b
        assert edge["id"].startswith("requires-")
        # old ids are gone
        assert sched.get_node(conn, id=a) is None
        assert sched.get_node(conn, id=new_a)["label"] == "water the plants"

    def test_idempotent_and_slug_rows_untouched(self, conn):
        from unruh.db import ids_to_slugs
        slugged = sched.add_node(conn, type="task", label="already slugged")
        legacy = self._legacy_node(conn, "old row")
        r1 = ids_to_slugs(conn)
        assert r1["nodes"] == 1 and legacy in r1["mapping"]
        assert sched.get_node(conn, id=slugged) is not None  # untouched
        r2 = ids_to_slugs(conn)
        assert r2["nodes"] == 0 and r2["edges"] == 0 and r2["mapping"] == {}


# ── Event lead-time alert marks ────────────────────────────────────────


def test_mark_alerted_one_time_and_occurrence(conn):
    nid = sched.add_node(conn, type="event", label="Dentist", when="2026-07-04T14:45:00")
    assert sched.mark_alerted(conn, id=nid) is True
    node = sched.get_node(conn, id=nid)
    assert node["payload"]["alerted_at"]

    rid = sched.add_node(
        conn, type="event", label="Standup", when="2026-06-01T14:30:00",
        payload={"recurrence": {"freq": "daily"}},
    )
    assert sched.mark_alerted(conn, id=rid, occurrence_date="2026-07-04") is True
    node = sched.get_node(conn, id=rid)
    assert "2026-07-04" in node["payload"]["alerts"]
    # A second occurrence adds a key without clobbering the first.
    sched.mark_alerted(conn, id=rid, occurrence_date="2026-07-05")
    node = sched.get_node(conn, id=rid)
    assert set(node["payload"]["alerts"]) == {"2026-07-04", "2026-07-05"}


def test_mark_alerted_missing_node(conn):
    assert sched.mark_alerted(conn, id="nope") is False


def test_set_lead_sets_clears_and_preserves_payload(conn):
    # Per-event lead (Initiative Pass 5): a read-merge-write that leaves the
    # rest of the payload intact.
    nid = sched.add_node(
        conn, type="event", label="Therapy", when="2026-07-04T17:00:00",
        payload={"obstacle_tags": ["outside"]},
    )
    assert sched.set_lead(conn, id=nid, lead_minutes=90) is True
    node = sched.get_node(conn, id=nid)
    assert node["payload"]["lead_minutes"] == 90
    assert node["payload"]["obstacle_tags"] == ["outside"], "other payload fields preserved"

    # Clearing (None) removes the override without touching the rest.
    assert sched.set_lead(conn, id=nid, lead_minutes=None) is True
    node = sched.get_node(conn, id=nid)
    assert "lead_minutes" not in node["payload"]
    assert node["payload"]["obstacle_tags"] == ["outside"]


def test_set_lead_missing_node(conn):
    assert sched.set_lead(conn, id="nope", lead_minutes=30) is False
