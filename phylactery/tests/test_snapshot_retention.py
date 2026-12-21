"""Keeping snapshots without letting them pile up (ward decision, 0.14.166).

Every destructive op used to add a full copy of the database and nothing
removed one: 1,121 copies, 14 GB. Now a burst of ops shares one snapshot; the
very first, the newest five, and the newest one under each 0.X version stay;
snapshots from before versions were recorded are never removed here; a row
whose file is gone is dropped.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from phylactery import snapshot as snap
from phylactery.db import get_conn


@pytest.fixture()
def conn(tmp_path, monkeypatch):
    monkeypatch.setenv("PHYLACTERY_DB_PATH", str(tmp_path / "phylactery.db"))
    monkeypatch.setenv("PROTO_FAMILIAR_VERSION", "0.14.166-alpha")
    c = get_conn()
    yield c
    c.close()


def _fake(conn, tmp_path, i, created_at, version):
    """A snapshot row with a real (tiny) file, at a chosen time and version."""
    d = tmp_path / "snapshots"
    d.mkdir(exist_ok=True)
    f = d / f"snapshot-{i:04d}.sqlite"
    f.write_bytes(b"x")
    with conn:
        conn.execute(
            "INSERT INTO snapshots(id, file_path, size_bytes, created_at, app_version) VALUES (?,?,?,?,?)",
            (f"s{i:04d}", str(f), 1, created_at, version),
        )
    return f


def _ids(conn):
    return [r["id"] for r in conn.execute("SELECT id FROM snapshots ORDER BY created_at")]


def test_a_snapshot_records_the_app_version(conn):
    meta = snap.create_snapshot(conn)
    row = conn.execute("SELECT app_version FROM snapshots WHERE id = ?", (meta["id"],)).fetchone()
    assert row["app_version"] == "0.14.166-alpha"
    assert Path(meta["filePath"]).exists()


def test_a_burst_of_destructive_ops_makes_one_snapshot(conn):
    snap.auto_snapshot(conn)
    snap.auto_snapshot(conn)
    snap.auto_snapshot(conn)
    assert len(_ids(conn)) == 1


def test_the_keep_rule(conn, tmp_path):
    # Legacy (no version) copies: never removed here.
    legacy = [_fake(conn, tmp_path, i, f"2026-06-15T1{i}:00:00+00:00", None) for i in range(2)]
    # 0.13: three copies, the last one is "right before 0.14".
    v13 = [_fake(conn, tmp_path, 10 + i, f"2026-09-1{i}T10:00:00+00:00", "0.13.9-alpha") for i in range(3)]
    # 0.14: eight copies; the newest five stay.
    v14 = [_fake(conn, tmp_path, 20 + i, f"2026-12-0{i + 1}T10:00:00+00:00", "0.14.1-alpha") for i in range(8)]
    # A row whose file is already gone.
    with conn:
        conn.execute("INSERT INTO snapshots(id, file_path, size_bytes, created_at, app_version) VALUES ('ghost', ?, 1, '2026-07-01T00:00:00+00:00', NULL)",
                     (str(tmp_path / "snapshots" / "gone.sqlite"),))

    out = snap.prune_snapshots(conn)

    kept = set(_ids(conn))
    assert {"s0000", "s0001"} <= kept, "legacy copies stay (the first ever among them)"
    assert "s0012" in kept, "the last 0.13 copy: right before 0.14"
    assert not {"s0010", "s0011"} & kept
    assert {f"s{20 + i:04d}" for i in range(3, 8)} <= kept, "the newest five"
    assert not {f"s{20 + i:04d}" for i in range(3)} & kept
    assert "ghost" not in kept, "a row with no file is dropped"
    assert out["droppedRows"] == 1
    assert all(p.exists() for p in legacy) and v13[2].exists() and not v13[0].exists() and not v14[0].exists()


def test_after_a_new_version_the_last_copy_of_the_old_one_stays(conn, tmp_path, monkeypatch):
    for i in range(6):
        _fake(conn, tmp_path, i, f"2026-12-0{i + 1}T10:00:00+00:00", "0.14.170-alpha")
    for i in range(6):
        _fake(conn, tmp_path, 10 + i, f"2027-01-0{i + 1}T10:00:00+00:00", "0.15.2-alpha")
    snap.prune_snapshots(conn)
    kept = _ids(conn)
    assert "s0000" in kept, "the very first"
    assert "s0005" in kept, "the last one under 0.14: right before 0.15"
    assert [k for k in kept if k.startswith("s001")] == [f"s{10 + i:04d}" for i in range(1, 6)], "the newest five"
    assert len(kept) == 7
