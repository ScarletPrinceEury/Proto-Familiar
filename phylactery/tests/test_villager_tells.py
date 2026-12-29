"""Villager tells (0.12.14): "what I've been meaning to bring up with them".

A tell lives in the per-villager memory store as kind='villager_tell' — invisible
to every narrative-only path — carrying the ward-content-gated audience sentinel
so a gated room's coarse floor admits it and the content-tag gate decides. It
surfaces exactly once (pending → surfaced → consumed), gated fail-closed the same
two-axis way as list_by_subject.
"""

import sqlite3
import pytest

from phylactery import memory


def _conn():
    try:
        import sqlite_vec
    except ImportError:
        pytest.skip("sqlite-vec not installed")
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
    return c


def test_create_and_list_ungated():
    c = _conn()
    assert memory.create_villager_tell("v-rowan", "ask how the gig went", conn=c)["ok"]
    items = memory.list_villager_tells("v-rowan", conn=c)
    assert [i["content"] for i in items] == ["ask how the gig went"]


def test_a_tell_is_invisible_to_the_fact_paths():
    c = _conn()
    memory.create_villager_tell("v-rowan", "ask how the gig went", conn=c)
    # list_by_subject (narrative-only) must NOT see the tell.
    assert memory.list_by_subject("v-rowan", conn=c) == []


def test_default_tag_is_open_and_surfaces_to_a_baseline_circle():
    c = _conn()
    memory.create_villager_tell("v-rowan", "everyday thing", conn=c)
    items = memory.list_villager_tells(
        "v-rowan", audiences=["ward-content-gated"], topic_grants={"general": "open"}, conn=c)
    assert [i["content"] for i in items] == ["everyday thing"], "an open tell surfaces to a general:open circle"


def test_a_sensitive_tell_is_hidden_without_the_grant():
    c = _conn()
    memory.create_villager_tell("v-rowan", "their therapy thing", content_tag="mental-health:sensitive", conn=c)
    hidden = memory.list_villager_tells(
        "v-rowan", audiences=["ward-content-gated"], topic_grants={"general": "open"}, conn=c)
    assert hidden == [], "a mental-health tell must not surface to a circle without that grant"
    shown = memory.list_villager_tells(
        "v-rowan", audiences=["ward-content-gated"], topic_grants={"mental-health": "sensitive"}, conn=c)
    assert [i["content"] for i in shown] == ["their therapy thing"]


def test_empty_grants_is_fail_closed():
    c = _conn()
    memory.create_villager_tell("v-rowan", "everyday thing", conn=c)
    assert memory.list_villager_tells("v-rowan", audiences=["ward-content-gated"], topic_grants={}, conn=c) == []


def test_reading_changes_nothing_and_saying_it_takes_it_off():
    c = _conn()
    a = memory.create_villager_tell("v-rowan", "the gig", conn=c)
    memory.create_villager_tell("v-kim", "the fence", conn=c)
    for _ in range(3):
        assert [i["id"] for i in memory.list_villager_tells("v-rowan", conn=c)] == [a["id"]]
    assert memory.drop_villager_tell(a["id"], conn=c) == {"ok": True, "deleted": 1}
    assert memory.list_villager_tells("v-rowan", conn=c) == []
    assert memory.drop_villager_tell(a["id"], conn=c)["deleted"] == 0


def test_dropping_a_tell_never_touches_a_memory():
    c = _conn()
    c.execute(
        "INSERT INTO memories(id,kind,register,granularity,date_key,content,audience,consent_pending,"
        "confidence,created_at,updated_at) VALUES('a-memory','narrative','episodic','daily','2026-01-01',"
        "'x','ward-private',0,1.0,'2026-01-01','2026-01-01')")
    assert memory.drop_villager_tell("a-memory", conn=c)["deleted"] == 0
    assert c.execute("SELECT COUNT(*) FROM memories WHERE id='a-memory'").fetchone()[0] == 1


def test_the_overview_says_who_each_one_is_for():
    c = _conn()
    memory.create_villager_tell("v-rowan", "the gig", conn=c)
    memory.create_villager_tell("v-kim", "the fence", conn=c)
    assert [(i["villager_id"], i["content"]) for i in memory.all_villager_tells(conn=c)] == [
        ("v-rowan", "the gig"), ("v-kim", "the fence")]


def test_dedup_on_repeat():
    c = _conn()
    a = memory.create_villager_tell("v-rowan", "ask how the gig went", conn=c)
    b = memory.create_villager_tell("v-rowan", "ask how the gig went", conn=c)
    assert b.get("deduped") is True and b["id"] == a["id"]
    assert len(memory.list_villager_tells("v-rowan", conn=c)) == 1


def test_one_villagers_tell_never_leaks_to_another():
    c = _conn()
    memory.create_villager_tell("v-rowan", "rowan thing", conn=c)
    assert memory.list_villager_tells("v-kim", conn=c) == []
    # substring id must not false-match either
    assert memory.list_villager_tells("v-che", conn=c) == []
