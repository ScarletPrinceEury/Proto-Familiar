"""Auto-snapshot before destructive operations.

Every destructive op (memory/identity/graph update+delete) calls
auto_snapshot() first. This preserves the 'memories-disappearing'
invariant: a bad model decision is always recoverable.

Snapshots are SQLite database files created with VACUUM INTO — a full
byte-for-byte copy of the live database at the moment of the snapshot.

Keeping them (ward decision, 0.14.166). Every destructive op used to add a
full copy and nothing ever removed one: 1,121 copies, 14 GB, by December.
Now, after each new snapshot:
  - a burst of destructive ops within COALESCE_SECONDS makes one snapshot,
    the one from before the burst (a batch delete of 100 memories used to
    make 100 copies; restoring the one copy undoes the whole burst);
  - the very first snapshot, the newest KEEP_LAST, and the newest one taken
    under each Proto-Familiar 0.X version (the one from right before the next
    big update) stay; other snapshots with a recorded version go;
  - snapshots from before versions were recorded (app_version NULL) were
    curated by hand once and are never removed here;
  - a row whose file is gone is dropped, so the restore list stays honest.
"""

from __future__ import annotations

import os
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from phylactery.db import get_conn, new_id, now_iso, default_db_path

SNAPSHOTS_DIR_NAME = "snapshots"
KEEP_LAST = 5
COALESCE_SECONDS = 60


def _snapshots_dir() -> Path:
    return default_db_path().parent / SNAPSHOTS_DIR_NAME


def create_snapshot(conn: sqlite3.Connection | None = None) -> dict:
    """Create a snapshot of the current database. Returns snapshot metadata."""
    own_conn = conn is None
    if own_conn:
        conn = get_conn()
    try:
        snap_id = new_id()
        ts = now_iso().replace(":", "-").replace("+", "Z")
        snap_dir = _snapshots_dir()
        snap_dir.mkdir(parents=True, exist_ok=True)
        snap_path = snap_dir / f"snapshot-{ts}-{snap_id[:8]}.sqlite"

        conn.execute(f"VACUUM INTO '{snap_path}'")

        size = snap_path.stat().st_size if snap_path.exists() else 0
        created_at = now_iso()
        version = (os.environ.get("PROTO_FAMILIAR_VERSION") or "").strip() or "unknown"

        with conn:
            conn.execute(
                "INSERT INTO snapshots(id, file_path, size_bytes, created_at, app_version) VALUES (?,?,?,?,?)",
                (snap_id, str(snap_path), size, created_at, version),
            )

        prune_snapshots(conn)
        return {"id": snap_id, "filePath": str(snap_path), "sizeBytes": size, "createdAt": created_at}
    finally:
        if own_conn:
            conn.close()


def list_snapshots(conn: sqlite3.Connection | None = None) -> list[dict]:
    own_conn = conn is None
    if own_conn:
        conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, file_path, size_bytes, created_at FROM snapshots ORDER BY created_at DESC"
        ).fetchall()
        return [
            {"id": r["id"], "filePath": r["file_path"], "sizeBytes": r["size_bytes"], "createdAt": r["created_at"]}
            for r in rows
        ]
    finally:
        if own_conn:
            conn.close()


def restore_snapshot(snapshot_id: str) -> dict:
    """Restore the live database from a snapshot.

    This replaces the live DB file with the snapshot. The current MCP
    connection must be re-established after restore (thalamus reconnect).
    """
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT file_path FROM snapshots WHERE id = ?", (snapshot_id,)
        ).fetchone()
        if not row:
            return {"ok": False, "error": f"snapshot {snapshot_id!r} not found"}
        snap_path = Path(row["file_path"])
        if not snap_path.exists():
            return {"ok": False, "error": f"snapshot file missing: {snap_path}"}
    finally:
        conn.close()

    import shutil
    live_path = default_db_path()
    # Copy snapshot over the live DB (WAL files will be recreated on next open).
    for suffix in ("", "-shm", "-wal"):
        victim = Path(str(live_path) + suffix)
        if victim.exists():
            victim.unlink()
    shutil.copy2(str(snap_path), str(live_path))

    return {"ok": True, "restoredFrom": str(snap_path)}


def _minor(version: str | None) -> str:
    """'0.14.166-alpha' -> '0.14'; anything else stays as it is."""
    m = re.match(r"^(\d+\.\d+)", version or "")
    return m.group(1) if m else (version or "")


def _seconds_since(iso: str | None) -> float | None:
    try:
        t = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
        if t.tzinfo is None:
            t = t.replace(tzinfo=timezone.utc)
        return (datetime.now(timezone.utc) - t).total_seconds()
    except Exception:
        return None


def prune_snapshots(conn: sqlite3.Connection, keep_last: int = KEEP_LAST) -> dict:
    """Apply the keep rule (module docstring). Never raises; returns what went."""
    removed, dropped_rows = [], 0
    try:
        rows = conn.execute(
            "SELECT id, file_path, created_at, app_version FROM snapshots ORDER BY created_at ASC"
        ).fetchall()
        live = [r for r in rows if Path(r["file_path"]).exists()]
        gone = [r["id"] for r in rows if not Path(r["file_path"]).exists()]
        keep = set()
        if live:
            keep.add(live[0]["id"])                                 # the very first
            keep.update(r["id"] for r in live[-keep_last:])         # the newest few
        newest_per_minor: dict[str, str] = {}
        for r in live:                                              # ascending: the last one wins
            if r["app_version"]:
                newest_per_minor[_minor(r["app_version"])] = r["id"]
        keep.update(newest_per_minor.values())
        victims = [r for r in live if r["app_version"] and r["id"] not in keep]
        with conn:
            for r in victims:
                try:
                    Path(r["file_path"]).unlink(missing_ok=True)
                except OSError:
                    continue                                        # file busy: keep its row, try next time
                conn.execute("DELETE FROM snapshots WHERE id = ?", (r["id"],))
                removed.append(r["id"])
            if gone:
                conn.executemany("DELETE FROM snapshots WHERE id = ?", [(i,) for i in gone])
                dropped_rows = len(gone)
    except Exception as e:
        import sys
        print(f"[phylactery] snapshot pruning failed (nothing removed): {e}", file=sys.stderr)
    return {"removed": removed, "droppedRows": dropped_rows}


def auto_snapshot(conn: sqlite3.Connection) -> None:
    """Silently snapshot before a destructive op. Errors are logged, not raised.
    A burst of destructive ops within COALESCE_SECONDS shares the snapshot taken
    before its first op."""
    try:
        newest = conn.execute("SELECT created_at FROM snapshots ORDER BY created_at DESC LIMIT 1").fetchone()
        age = _seconds_since(newest["created_at"]) if newest else None
        if age is not None and 0 <= age < COALESCE_SECONDS:
            return
        create_snapshot(conn)
    except Exception as e:
        import sys
        print(f"[phylactery] auto-snapshot failed (proceeding anyway): {e}", file=sys.stderr)
