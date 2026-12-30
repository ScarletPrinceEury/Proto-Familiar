"""A memory kept as just between my human and me (`stays_private` in source_json).

Nothing may open it for sharing later: not the pass that looks through older notes,
not a weekly summary it ends up in, not the same thing noted a second time by the
memorizer. And something I put down on purpose is always stored (on_duplicate
"keep"), with a pointer to the one it resembles.

Embeddings are made up: texts that share a first word point the same way.
"""

import json
import sqlite3
from datetime import date
from unittest.mock import patch

import pytest

from phylactery import consolidate, memory, server

PRIVATE = {"stays_private": True}


def _fake_embed(text):
    """Same first word → the same direction; the longer a text, the further it leans
    off: over 30 characters it still counts as the same (0.85), over 50 it's below
    where the store folds two into one (0.74)."""
    axis = {"kettle": 0, "garden": 1, "lamp": 2}.get(text.lstrip("- ").split()[0].lower(), 3)
    v = [0.0] * 4
    v[axis] = 1.0
    v[(axis + 1) % 4] = 0.57 if len(text) > 50 else 0.3 if len(text) > 30 else 0.0
    n = sum(x * x for x in v) ** 0.5
    return json.dumps([x / n for x in v])


@pytest.fixture
def conn():
    sqlite_vec = pytest.importorskip("sqlite_vec")
    c = sqlite3.connect(":memory:")
    c.row_factory = sqlite3.Row
    c.enable_load_extension(True)
    sqlite_vec.load(c)
    c.enable_load_extension(False)
    c.execute("""
        CREATE TABLE memories(
            id TEXT PRIMARY KEY, kind TEXT, register TEXT, granularity TEXT,
            date_key TEXT, slug TEXT, content TEXT, audience TEXT,
            subjects_json TEXT, care_weight TEXT, category TEXT, content_tag TEXT,
            consent_pending INTEGER DEFAULT 0, confidence REAL DEFAULT 1.0, attribution_confidence REAL,
            source_json TEXT, created_at TEXT, updated_at TEXT,
            recall_count INTEGER DEFAULT 0, last_recalled_at TEXT
        )
    """)
    c.execute("CREATE VIRTUAL TABLE memory_vecs USING vec0(memory_id TEXT PRIMARY KEY, embedding float[4])")
    with patch("phylactery.embed.embed_text", _fake_embed):
        yield c


def _rows(c):
    return {r["id"]: dict(r) for r in c.execute("SELECT * FROM memories")}


def _keep(c, text, **kw):
    return memory.create(text, "daily", standalone=True, on_duplicate="keep", conn=c, **kw)


def _open_ones(c):
    return {r["id"] for r in memory.list_content_gate_candidates(conn=c)}


def test_the_pass_that_opens_older_notes_never_sees_it(conn):
    mine = _keep(conn, "Kettle talk, between us.", source_meta=PRIVATE)
    other = _keep(conn, "Garden plans.")
    broken = _keep(conn, "Lamp on.")
    conn.execute("UPDATE memories SET source_json='not json' WHERE id=?", (broken["id"],))
    assert _open_ones(conn) == {other["id"], broken["id"]}
    assert mine["id"] in _rows(conn)


@pytest.mark.parametrize("already_rolled", [None, "ward-content-gated"])
def test_a_weekly_summary_with_it_inside_stays_private_too(conn, already_rolled):
    if already_rolled:
        memory.create("The week so far.", "weekly", date_key="2026-06-01", audience=already_rolled, conn=conn)
    _keep(conn, "Kettle talk, between us.", date_key="2026-06-02", source_meta=PRIVATE)
    _keep(conn, "Garden plans.", date_key="2026-06-03")
    with patch.object(consolidate, "_call_llm", lambda *_: "Kettle and garden, the week."):
        assert consolidate.consolidate_to_weekly(conn, {}, date(2026, 6, 4))["ok"]
    [week] = [r for r in _rows(conn).values() if r["granularity"] == "weekly"]
    assert week["content"] == "Kettle and garden, the week."
    assert week["audience"] == "ward-private"
    assert json.loads(week["source_json"])["stays_private"] is True


def test_a_week_with_nothing_private_in_it_is_as_before(conn):
    memory.create("The week so far.", "weekly", date_key="2026-06-01", audience="ward-content-gated", conn=conn)
    for d, text in (("2026-06-02", "Lamp on."), ("2026-06-03", "Garden plans.")):
        _keep(conn, text, date_key=d)
    with patch.object(consolidate, "_call_llm", lambda *_: "Lamp and garden."):
        consolidate.consolidate_to_weekly(conn, {}, date(2026, 6, 4))
    [week] = [r for r in _rows(conn).values() if r["granularity"] == "weekly"]
    assert (week["content"], week["audience"]) == ("Lamp and garden.", "ward-content-gated")
    assert "stays_private" not in (week["source_json"] or "")


def test_a_pattern_drawn_from_it_stays_private(conn):
    _keep(conn, "Kettle talk, between us.", date_key="2026-01-02", source_meta=PRIVATE)
    with patch.object(consolidate, "_distill_enabled", lambda: True):
        out = consolidate.run_distillation(
            conn, {}, call_llm=lambda *_: '[{"index":0,"pattern":"Lamp light helps."}]',
            now=date(2026, 9, 1))
    assert out["distilled"] == 1, out
    assert _open_ones(conn) == set()


def test_the_memorizer_noting_the_same_thing_doesnt_open_it(conn):
    _keep(conn, "Kettle talk, between us.", source_meta=PRIVATE)
    # Alike enough to be folded in, and one that's a memory of its own.
    for text, own in (("kettle talk, between us", False), ("Kettle talk in the evening.", False),
                      ("Kettle talk came up in the evening, and again after the walk.", True)):
        r = memory.create(text, "daily", standalone=True, audience="ward-content-gated", conn=conn)
        assert bool(r.get("merged")) is not own, text
        assert _rows(conn)[r["id"]]["audience"] == "ward-private", text
    other = memory.create("Garden plans.", "daily", standalone=True, audience="ward-content-gated", conn=conn)
    assert _rows(conn)[other["id"]]["audience"] == "ward-content-gated"
    assert _open_ones(conn) == set()


def test_something_like_it_is_kept_and_named(conn):
    first = _keep(conn, "Garden plans.")
    second = _keep(conn, "Garden plans, now with a bench by the wall.")
    assert second["similar"] == first["id"] != second["id"]
    assert [r["content"] for r in _rows(conn).values()] == ["Garden plans.", "Garden plans, now with a bench by the wall."]


def test_word_for_word_again_isnt_stored_twice(conn):
    first = _keep(conn, "Garden plans.", audience="ward-content-gated")
    again = _keep(conn, "garden plans", source_meta=PRIVATE)
    assert again == {"ok": True, "id": first["id"], "dateKey": again["dateKey"], "repeat": True}
    [row] = _rows(conn).values()
    assert (row["content"], row["audience"]) == ("Garden plans.", "ward-private"), "said to be private the second time"
    assert _open_ones(conn) == set()


def test_the_days_notes_take_a_repeat_only_once(conn):
    save = lambda text, **kw: memory.create(text, "daily", date_key="2026-06-02", conn=conn, **kw)
    save("- Garden plans.\n- Lamp on.")
    assert save("- Lamp on.", on_duplicate="keep")["repeat"] is True
    assert save("- Lamp", on_duplicate="keep")["appended"] is True
    save("- Lamp on.")
    [row] = _rows(conn).values()
    assert row["content"] == "- Garden plans.\n- Lamp on.\n- Lamp\n- Lamp on."


def test_the_tool_says_which(conn):
    with patch.object(server, "_c", lambda: conn):
        save = lambda text, **kw: server.memory_create(text, "daily", standalone=True, on_duplicate="keep", **kw)
        first = save("Garden plans.")
        new_id = first.removeprefix("Memory saved id=").removesuffix(".")
        assert new_id in _rows(conn), first
        assert save("Garden plans.") == f"Memory already there word for word id={new_id}."
        assert save("Garden plans, now with a bench by the wall.").endswith(f" One like it: id={new_id}.")
        assert "merged into existing" in server.memory_create("Garden plans", "daily", standalone=True)
