"""Intentions layer (Initiative Pass 3) — a future the Familiar writes for
itself.

A first-class "my intention" object with a what, a why, refs, a trigger, and
an optional condition. The substrate for planning, follow-through, and
*rounds* (phase-bound standing intentions — "every morning I go over the
calendar", "every noon I check in on my human if we haven't talked in an hour").

Pure functions over a sqlite3.Connection, same shape as schedule.py /
interest.py / handoff.py — trivially unit-testable with an in-memory DB.

Division of labour (deliberate): this module owns STORAGE and TRIGGER
TIMING (is an 'at' time past? is this the intention's phase right now? has
this occurrence already fired?). It does NOT evaluate the `condition`
vocabulary — that gate needs live signals (the ward's contact gap, the needs
ledger, whether a ref is still unresolved) that live on the Node side, so
`intentions_due` returns each due intention WITH its condition attached for
the caller to apply. Keeping the live-signal gate where the signals are is
the "gate in code, near the data" discipline.

Refs are stored as slug ids and NEVER snapshotted — they are dereferenced
fresh whenever the intention surfaces, so a payoff turn reasons over the
current state of the thing, not a stale copy.

Time is LOCAL-naive throughout (the ward's wall-clock, no offset), exactly
like schedule.py — the Familiar writes plain local time and does no tz math.
"""

from __future__ import annotations

import json
import re
import sqlite3
from datetime import date, datetime
from typing import Any

from .db import insert_with_slug_retry, now_iso, to_local_naive
from .phases import fits, marked_run, open_run, phase_matches, plain, resolve_phase, seen_to

# ── Allowed values (surfaced so the MCP layer + tests validate without
# re-typing strings) ─────────────────────────────────────────────────

TRIGGER_KINDS   = {"at", "phase", "on_next_contact", "free_time", "practice", "wish", "none"}
# Kinds that are never a to-do: a habit I'm working on, and something I'd like
# that I can't do from here (0.14.170). Mirrored in src/schedule/intention-kinds.js.
NOT_TO_DO_KINDS = {"practice", "wish"}
# How one ended (complete_intention). 'answered' and 'folded' carry went_into.
OUTCOMES        = {"did", "said", "answered", "folded", "moved"}
INTENTION_STATUSES = {"active", "done", "dropped"}
VISIBILITIES    = {"shared", "private"}
# How an intention closes (D2 step 1). 'done': it needs a real act, so it stays
# until I mark it done or drop it. 'said': the whole action is saying it, so the
# app closes it once my reply really said it (src/schedule/said-check.js,
# 0.14.170). Being shown used to count as said: most of those never were.
CLOSES          = {"said", "done"}
DEFAULT_CLOSES  = "done"
# Most ids one mark_surfaced call takes (a live turn shows a handful at most).
MAX_SURFACED_IDS = 50
# How many live turns of one conversation a "say" one comes up in before it rests
# until the next conversation.
MAX_SHOWS_PER_CONTACT = 3
MAX_MARKS = 200
# Sources that write intentions outside a conversation, in my quiet moments.
# A next-contact intention from one of these is for the next time my human
# writes, even mid-conversation (the old deferred-tell timing); one set in chat
# is for the next conversation. Mirrored in src/schedule/next-contact.js.
BACKGROUND_SOURCES = ("pondering", "reflection", "noticing")
# The condition vocabulary — a tiny rules-engine tripwire. Each key is an
# extra gate the Node side applies to a trigger-due intention before it acts.
CONDITION_KEYS  = {"minContactGapMs", "needsStatus", "unresolvedRefs"}

# Defensive caps at the storage boundary (what/why can come from an LLM). Over
# the cap is refused with the count, never cut: these used to lose their ends
# silently at 400 and 600 characters (0.14.170).
MAX_WHAT_CHARS = 4000
MAX_WHY_CHARS  = 4000
MAX_NOTE_CHARS = 4000
MAX_REFS       = 12

DEFAULT_ROUNDS_VISIBILITY = "shared"  # transparency unless the Familiar opts out


def _today_local(now: str | None = None) -> str:
    """The local calendar date (YYYY-MM-DD) of `now` (or now())."""
    return (now or now_iso())[:10]


def _clean_refs(refs: list | None) -> list[str]:
    out: list[str] = []
    for r in (refs or []):
        s = str(r).strip()
        if s:
            out.append(s)
        if len(out) >= MAX_REFS:
            break
    return out


def _clean_condition(condition: dict | None) -> dict:
    """Keep only recognised vocab keys; drop anything else silently (an
    unknown key would be a gate nobody evaluates — a silent no-op that
    reads as a constraint). Values are passed through as-is; the Node-side
    evaluator validates their types when it applies them."""
    if not isinstance(condition, dict):
        return {}
    return {k: condition[k] for k in condition if k in CONDITION_KEYS}


def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id":            row["id"],
        "what":          row["what"],
        "why":           row["why"],
        "refs":          json.loads(row["refs_json"] or "[]"),
        "trigger": {
            "kind":      row["trigger_kind"],
            "at":        row["trigger_at"],
            "phase":     row["trigger_phase"],
            "recurring": bool(row["recurring"]),
        },
        "condition":     json.loads(row["condition_json"] or "{}"),
        "status":        row["status"],
        "source":        row["source"],
        "visibility":    row["visibility"],
        "closes":        row["closes"],
        "surfaced_at":   row["surfaced_at"],
        "shown_in_contact": row["shown_in_contact"],
        "contacts_shown": row["contacts_shown"],
        "note":          row["note"],
        "blocked_on":    row["blocked_on"],
        "worked_at":     row["worked_at"],
        "outcome":       row["outcome"],
        "went_into":     row["went_into"],
        "marks":         json.loads(row["marks_json"] or "[]"),
        "last_fired_date": row["last_fired_date"],
        "created_at":    row["created_at"],
        "updated_at":    row["updated_at"],
    }


# ── Writes ────────────────────────────────────────────────────────────


def _too_long(name: str, text: str, cap: int) -> str | None:
    """A refusal that says how long it is, or None when it fits."""
    if len(text) <= cap:
        return None
    return f"{name} is {len(text)} characters and I can keep {cap}. Nothing was saved."


# A day without a time is that day's morning (the same 08:00 as a promise caught
# from chat, promise-time.js), never midnight.
MORNING = "08:00:00"


def read_at(raw: Any) -> str | None:
    """A trigger's date and time as local-naive, or None when it can't be read.
    One that can't be read used to be stored as it was and never came up."""
    text = str(raw or "").strip()
    try:
        return f"{date.fromisoformat(text).isoformat()}T{MORNING}"
    except ValueError:
        pass
    local = to_local_naive(text)
    try:
        return datetime.fromisoformat(local or "").isoformat(timespec="seconds")
    except ValueError:
        return None


def _kept(trig: dict[str, Any]) -> dict[str, Any]:
    """The trigger as it was stored, for telling me what I really set."""
    return {"kind": trig["kind"], "at": trig["at"], "phase": trig["phase"], "recurring": bool(trig["recurring"])}


def _parse_trigger(trigger: dict | None, available_phases: list[str] | None) -> dict[str, Any]:
    """Validate a trigger and work out its columns. Returns
    {ok, kind, at, phase, recurring, warning} or {ok: False, error}."""
    trig = trigger or {"kind": "none"}
    kind = trig.get("kind", "none")
    if kind not in TRIGGER_KINDS:
        return {"ok": False, "error": f"trigger.kind must be one of {sorted(TRIGGER_KINDS)}"}
    at = None
    if kind == "at":
        raw = str(trig.get("at") or "").strip()
        if not raw:
            return {"ok": False, "error": "trigger.at is required (local ISO) when kind='at'"}
        at = read_at(raw)
        if not at:
            return {"ok": True, "kind": "none", "at": None, "phase": None, "recurring": 0, "unreadable": raw[:60],
                    "warning": f"I couldn't read '{raw[:60]}' as a date, so this has no time and won't come up on its own. "
                               "Dates go like 2027-01-04T09:00:00."}
    phase = (trig.get("phase") or "").strip() or None if kind == "phase" else None
    if kind == "phase" and not phase:
        return {"ok": False, "error": "trigger.phase is required when kind='phase'"}
    # Canonicalise a phase round to a real routine-phase label at set time, so it
    # is stored against the exact label intentions_due checks. A word that fits
    # several comes up in the first of them each day; one that fits none would
    # never come up, so I hear about that. None = the routine couldn't be
    # read, which is no reason to claim anything about it.
    warning = None
    if kind == "phase" and phase and available_phases is not None:
        phase, matched = resolve_phase(phase, available_phases)
        if not matched and not fits(phase, available_phases):
            labs = ", ".join(dict.fromkeys(l.strip() for l in available_phases if isinstance(l, str) and l.strip()))
            warning = (f"There's no '{phase}' in the routine, so this won't come up on its own. "
                       + (f"The times of day there are: {labs}. " if labs else "There are no times of day in it at all. ")
                       + "A day and time works too.")
    # recurring only means anything for a phase round; force 0 otherwise so a
    # one-shot 'at' can't accidentally read as re-firing.
    recurring = 1 if (kind == "phase" and trig.get("recurring")) else 0
    return {"ok": True, "kind": kind, "at": at, "phase": phase, "recurring": recurring, "warning": warning, "unreadable": None}


def set_intention(
    conn: sqlite3.Connection,
    *,
    what: str,
    why: str | None = None,
    refs: list | None = None,
    trigger: dict | None = None,
    condition: dict | None = None,
    source: str | None = None,
    visibility: str | None = None,
    available_phases: list[str] | None = None,
    closes: str | None = None,
) -> dict[str, Any]:
    """Record a new intention. `trigger` is a dict:
        {"kind": "at",   "at": "2026-07-16T09:00:00"}
        {"kind": "phase","phase": "morning", "recurring": true}   # a round
        {"kind": "on_next_contact"}
        {"kind": "free_time"}   # a project of my own: pondering picks it up
        {"kind": "practice"}    # a habit I'm working on: marks, never due
        {"kind": "wish"}        # something I'd like and can't do from here
        {"kind": "none"}   # a tell-shaped intention with no when
    `closes` is 'said' or 'done' (default 'done'; see CLOSES).
    Returns {ok, id} or {ok: False, error}.
    """
    what_clean = (what or "").strip()
    if not what_clean:
        return {"ok": False, "error": "what is required"}
    why_clean = (why or "").strip() or None
    long = _too_long("what", what_clean, MAX_WHAT_CHARS) or _too_long("why", why_clean or "", MAX_WHY_CHARS)
    if long:
        return {"ok": False, "error": long}
    # An intention needs actual words: "..." or "?!" came through from a
    # malformed tell and was kept as an intention nobody could act on (0.14.164).
    if not _HAS_WORDS.search(what_clean):
        return {"ok": False, "error": "what needs some words, not just punctuation"}

    trig = _parse_trigger(trigger, available_phases)
    if not trig["ok"]:
        return trig

    if visibility is not None and visibility not in VISIBILITIES:
        return {"ok": False, "error": f"visibility must be one of {sorted(VISIBILITIES)} or omitted"}
    closes_clean = DEFAULT_CLOSES if closes is None else str(closes).strip().lower()
    if closes_clean not in CLOSES:
        return {"ok": False, "error": f"closes must be one of {sorted(CLOSES)} or omitted"}

    ts = now_iso()
    refs_clean = _clean_refs(refs)
    cond_clean = _clean_condition(condition)

    new_id = insert_with_slug_retry(
        conn,
        """INSERT INTO intentions
               (id, what, why, refs_json, trigger_kind, trigger_at, trigger_phase,
                recurring, condition_json, status, source, visibility, closes,
                last_fired_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, ?, ?)""",
        lambda nid: (nid, what_clean, why_clean, json.dumps(refs_clean), trig["kind"],
                     trig["at"], trig["phase"], trig["recurring"], json.dumps(cond_clean),
                     source, visibility, closes_clean, ts, ts),
        label=what_clean, kind="intention",
    )
    result = {"ok": True, "id": new_id, "trigger": _kept(trig)}
    if trig["warning"]:
        result["warning"] = trig["warning"]
    if trig["unreadable"]:
        result["unreadable"] = trig["unreadable"]
    return result


# At least one letter or digit, in any script.
_HAS_WORDS = re.compile(r"[^\W_]")


def update_intention(
    conn: sqlite3.Connection,
    *,
    id: str,
    what: str | None = None,
    why: str | None = None,
    trigger: dict | None = None,
    closes: str | None = None,
    note: str | None = None,
    blocked_on: str | None = None,
    available_phases: list[str] | None = None,
) -> dict[str, Any]:
    """Change an ACTIVE intention in place: its words, when it comes back, how
    it closes, where I got to, what it waits for ('' clears the last two). It
    keeps its id and its place. Returns {ok, updated, had} or {ok: False, error};
    `had` is the note and blocked_on from before, so whoever changed it hears
    what is or was on it."""
    sets, params = [], []
    if what is not None:
        w = what.strip()
        if not w or not _HAS_WORDS.search(w):
            return {"ok": False, "error": "what needs some words, not just punctuation"}
        sets.append("what=?"); params.append(w)
    for col, text in (("why", why), ("note", note), ("blocked_on", blocked_on)):
        if text is not None:
            sets.append(f"{col}=?"); params.append(text.strip() or None)
    for name, text, cap in (("what", what, MAX_WHAT_CHARS), ("why", why, MAX_WHY_CHARS),
                            ("note", note, MAX_NOTE_CHARS), ("blocked_on", blocked_on, MAX_NOTE_CHARS)):
        long = _too_long(name, (text or "").strip(), cap)
        if long:
            return {"ok": False, "error": long}
    warning = None
    if trigger is not None:
        trig = _parse_trigger(trigger, available_phases)
        if not trig["ok"]:
            return trig
        if trig["unreadable"]:
            # Changing one keeps the time it has rather than losing it to a typo.
            return {"ok": False, "error": f"I couldn't read '{trig['unreadable']}' as a date, so nothing was changed. "
                                          "Dates go like 2027-01-04T09:00:00."}
        warning = trig["warning"]
        sets.append("trigger_kind=?, trigger_at=?, trigger_phase=?, recurring=?, last_fired_date=NULL")
        params += [trig["kind"], trig["at"], trig["phase"], trig["recurring"]]
    if closes is not None:
        c = str(closes).strip().lower()
        if c not in CLOSES:
            return {"ok": False, "error": f"closes must be one of {sorted(CLOSES)}"}
        sets.append("closes=?"); params.append(c)
    if not sets:
        return {"ok": False, "error": "nothing to change"}
    sets.append("updated_at=?"); params.append(now_iso())
    had = conn.execute("SELECT note, blocked_on FROM intentions WHERE id=? AND status='active'", (id,)).fetchone()
    cur = conn.execute(
        f"UPDATE intentions SET {', '.join(sets)} WHERE id=? AND status='active'",
        (*params, id),
    )
    return {"ok": True, "updated": cur.rowcount, **({"had": dict(had)} if had else {}),
            **({"trigger": _kept(trig)} if trigger is not None else {}),
            **({"warning": warning} if warning else {})}


def record_sitting(
    conn: sqlite3.Connection,
    *,
    id: str,
    outcome: str,
    note: str | None = None,
    blocked_on: str | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    """How a sitting on one of my projects ended (0.14.170): 'done' closes it,
    'progress' keeps where I got to, 'blocked' keeps what it waits for too. A
    note is never lost: 'done' keeps it as well. Returns {ok, updated}."""
    if outcome not in {"done", "progress", "blocked"}:
        return {"ok": False, "error": "outcome must be 'done', 'progress' or 'blocked'"}
    if outcome == "blocked" and not (blocked_on or "").strip():
        return {"ok": False, "error": "blocked needs what it's waiting for"}
    note_clean = (note or "").strip()[:MAX_NOTE_CHARS] or None
    ts = to_local_naive(now) or now_iso()
    cur = conn.execute(
        """UPDATE intentions SET note=COALESCE(?, note), blocked_on=?, worked_at=?, updated_at=?,
                  status=CASE WHEN ? THEN 'done' ELSE status END,
                  outcome=CASE WHEN ? THEN 'did' ELSE outcome END
            WHERE id=? AND status='active'""",
        (note_clean, blocked_on.strip()[:MAX_NOTE_CHARS] if outcome == "blocked" else None, ts, ts,
         outcome == "done", outcome == "done", id),
    )
    return {"ok": True, "updated": cur.rowcount}


def drop_intention(conn: sqlite3.Connection, *, id: str) -> dict[str, Any]:
    """Let go of an intention (status='dropped'). Idempotent. Returns
    {ok, updated}."""
    ts = now_iso()
    cur = conn.execute(
        "UPDATE intentions SET status='dropped', updated_at=? WHERE id=? AND status!='dropped'",
        (ts, id),
    )
    return {"ok": True, "updated": cur.rowcount}


def complete_intention(
    conn: sqlite3.Connection, *, id: str, outcome: str | None = None, went_into: str | None = None,
) -> dict[str, Any]:
    """Mark an intention done — the payoff, once genuinely acted on. `outcome`
    says how (OUTCOMES; default 'did'), `went_into` where an answered, folded or
    moved one went: those need it, so nothing closes without a trace. For a
    recurring round this is a rare hard stop (the round is retired), not the
    per-occurrence dedup (that's mark_fired). Returns {ok, updated,
    already_done}."""
    how = (outcome or "did").strip().lower()
    if how not in OUTCOMES:
        return {"ok": False, "error": f"outcome must be one of {sorted(OUTCOMES)}"}
    into = (went_into or "").strip() or None
    if how in {"answered", "folded", "moved"} and not into:
        return {"ok": False, "error": f"'{how}' needs went_into: where it went"}
    row = conn.execute("SELECT status FROM intentions WHERE id=?", (id,)).fetchone()
    if row is None:
        return {"ok": False, "error": "not found"}
    if row["status"] == "done":
        return {"ok": True, "updated": 0, "already_done": True}
    ts = now_iso()
    cur = conn.execute(
        "UPDATE intentions SET status='done', outcome=?, went_into=?, updated_at=? WHERE id=?",
        (how, into, ts, id),
    )
    return {"ok": True, "updated": cur.rowcount, "already_done": False}


def mark_fired(
    conn: sqlite3.Connection, *, id: str, now: str | None = None, note: str | None = None,
    phases: list | None = None,
) -> dict[str, Any]:
    """Record that this occurrence fired, for per-occurrence dedup. Stamps
    last_fired_date with today's local date (for a round, the day its run
    started: phases.marked_run) so `intentions_due` won't re-offer
    the same occurrence (a recurring round re-fires next day; a one-shot never
    re-fires once stamped). Firing is NOT completing — the Familiar still
    calls complete_intention when the intention is genuinely done. On a
    practice it's one more time I caught it: each one is kept with its few
    words, and the result carries the count. Returns {ok, updated, marks?}."""
    ts = now_iso()
    row = conn.execute("SELECT trigger_kind, trigger_phase, marks_json FROM intentions WHERE id=?", (id,)).fetchone()
    if row is not None and row["trigger_kind"] == "practice":
        marks = json.loads(row["marks_json"] or "[]")
        marks.append({"at": to_local_naive(now) or ts, **({"note": note.strip()[:300]} if (note or "").strip() else {})})
        cur = conn.execute(
            "UPDATE intentions SET marks_json=?, updated_at=? WHERE id=?",
            (json.dumps(marks[-MAX_MARKS:]), ts, id),
        )
        return {"ok": True, "updated": cur.rowcount, "marks": len(marks)}
    day = _today_local(now)
    if row is not None and row["trigger_kind"] == "phase":
        day = marked_run(row["trigger_phase"], phases, to_local_naive(now) or ts) or day
    cur = conn.execute(
        "UPDATE intentions SET last_fired_date=?, updated_at=? WHERE id=?",
        (day, ts, id),
    )
    return {"ok": True, "updated": cur.rowcount}


# ── Reads ─────────────────────────────────────────────────────────────


def list_intentions(
    conn: sqlite3.Connection,
    *,
    include_done: bool = False,
    include_dropped: bool = False,
    phase: str | None = None,
    ids: list[str] | None = None,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """List intentions, newest first. Active-only by default.

    `ids` asks for exactly those, whatever their status and however old: past
    `limit` newer ones, an old round couldn't be read by its id any more."""
    clauses, params = [], []
    if ids is not None:
        if not ids:
            return []
        clauses.append(f"id IN ({','.join('?' * len(ids))})")
        params.extend(ids)
    else:
        if not include_done:    clauses.append("status != 'done'")
        if not include_dropped: clauses.append("status != 'dropped'")
    if phase is not None:
        clauses.append("trigger_kind='phase' AND trigger_phase=?")
        params.append(phase.strip())
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    rows = conn.execute(
        f"SELECT * FROM intentions{where} ORDER BY created_at DESC, id DESC LIMIT ?",
        (*params, limit),
    ).fetchall()
    return [_row_to_dict(r) for r in rows]


def intentions_due(
    conn: sqlite3.Connection,
    *,
    now: str | None = None,
    current_phase_label: str | None = None,
    phases: list | None = None,
) -> list[dict[str, Any]]:
    """Active intentions whose TRIGGER TIMING is satisfied right now. The
    caller still applies the `condition` gate (returned on each) using live
    signals this module doesn't have.

    Timing rules:
      - kind='at': trigger_at <= now, and not already fired (last_fired_date
        is NULL — a one-shot 'at' fires once; a stamp retires it from due).
      - kind='phase': its phase is on (`phases`, the routine), whatever else is
        on at the same time. Recurring rounds are due once per run of it; a
        non-recurring phase intention is due until it has ever fired.
        `current_phase_label` alone still counts, for a phase whose times
        can't be read.
      - kind='on_next_contact': never time-due here. They come back at a
        contact instead, through next_contact_due (temporal_context, on my
        human's own live turns only). Noticing reads this function, so keeping
        them out of it keeps noticing's wake conditions unchanged.
      - kind='free_time': never due here. A project of my own; the pondering
        loop picks it up as a topic in my free time (D2 step 5) and marks it
        fired, at most once a day.
      - kind='practice' / 'wish': never due, not to-dos (0.14.170).
      - kind='none': never due; noticing's aging check offers old ones.
    """
    now = now or now_iso()
    today = _today_local(now)
    local = to_local_naive(now) or now
    out: list[dict[str, Any]] = []
    rows = conn.execute("SELECT * FROM intentions WHERE status='active'").fetchall()
    for row in rows:
        kind = row["trigger_kind"]
        if kind == "at":
            if row["trigger_at"] and row["trigger_at"] <= now and not row["last_fired_date"]:
                out.append(_row_to_dict(row))
        elif kind == "phase":
            run = open_run(row["trigger_phase"], phases, local)
            if not run and phase_matches(row["trigger_phase"], current_phase_label):
                run = today
            if run:
                if row["recurring"]:
                    if not seen_to(row["last_fired_date"], run, local):
                        out.append(_row_to_dict(row))
                elif not row["last_fired_date"]:
                    out.append(_row_to_dict(row))
    return out


def without_a_time(conn: sqlite3.Connection, labels: list[str]) -> list[dict[str, Any]]:
    """Active intentions tied to a time of day that isn't in the routine
    (`labels`), so nothing will ever bring them up."""
    rows = conn.execute(
        "SELECT id, what, trigger_phase FROM intentions WHERE status='active' AND trigger_kind='phase' ORDER BY created_at",
    ).fetchall()
    return [{"id": r["id"], "what": r["what"], "phase": r["trigger_phase"]} for r in rows if not fits(r["trigger_phase"], labels)]


def follow_rename(conn: sqlite3.Connection, *, old: str, new: str, labels: list[str]) -> int:
    """A time of day got a new name: what was tied to the old one goes along.
    `labels` is the routine after the rename. Another phase that still has the
    old name keeps them, and a loose word ('evening') stays while it fits."""
    if old.strip().lower() in {l.strip().lower() for l in labels}:
        return 0
    moved = 0
    for r in conn.execute("SELECT id, trigger_phase FROM intentions WHERE status='active' AND trigger_kind='phase'").fetchall():
        mine = plain(r["trigger_phase"]) == plain(old) and bool(plain(old)) or r["trigger_phase"].strip().lower() == old.strip().lower()
        if mine or (phase_matches(r["trigger_phase"], old) and not fits(r["trigger_phase"], labels)):
            conn.execute("UPDATE intentions SET trigger_phase=? WHERE id=?", (new.strip(), r["id"]))
            moved += 1
    return moved


def next_contact_due(
    conn: sqlite3.Connection,
    *,
    contact_since: str | None,
    now: str | None = None,
) -> list[dict[str, Any]]:
    """The 'on_next_contact' intentions waiting for this turn: the ones that
    have come up in the fewest conversations first, then oldest first. Still
    active and never fired. A 'said' one comes up on MAX_SHOWS_PER_CONTACT
    turns of a conversation at most, then rests until the next. When one is
    due depends on where it came from:
      - set in a conversation (chat, a caught promise): set before the current
        contact started (`contact_since`, local-naive; code works it out from
        my human's activity clock, never the model). One set during this
        contact waits for the next: that's what "next time we talk" means
        there.
      - noted in a quiet moment (BACKGROUND_SOURCES): set before this turn
        (`now`), so it comes up the next time my human writes, as a deferred
        tell always did.
    No contact (a gated room, someone else speaking, a background caller)
    means nothing is due. The Node side caps how many it renders and marks the
    'said' ones it actually showed (mark_surfaced)."""
    since = to_local_naive(contact_since) if contact_since else None
    if not since:
        return []
    turn = to_local_naive(now) or now_iso()
    marks = ",".join("?" * len(BACKGROUND_SOURCES))
    rows = conn.execute(
        f"""SELECT * FROM intentions
           WHERE status='active' AND trigger_kind='on_next_contact'
             AND last_fired_date IS NULL
             AND (created_at < ? OR (source IN ({marks}) AND created_at <= ?))
             AND NOT (closes='said' AND surfaced_at IS NOT NULL
                      AND surfaced_at >= ? AND shown_in_contact >= ?)
           ORDER BY CASE WHEN surfaced_at IS NOT NULL AND surfaced_at >= ? THEN 0 ELSE 1 END,
                    contacts_shown ASC, created_at ASC, id ASC""",
        (since, *BACKGROUND_SOURCES, turn, since, MAX_SHOWS_PER_CONTACT, since),
    ).fetchall()
    return [_row_to_dict(r) for r in rows]


def mark_surfaced(
    conn: sqlite3.Connection,
    *,
    ids: list | None,
    now: str | None = None,
    contact_since: str | None = None,
    rest: bool = False,
) -> dict[str, Any]:
    """Count the 'said' intentions a live turn just showed me: how many turns of
    this conversation, and how many conversations. Showing never closes one;
    saying it does (complete_intention with outcome 'said', 0.14.170). `rest`
    leaves them alone until the next conversation. Only active 'said' rows are
    touched. Returns {ok, updated}."""
    clean: list[str] = []
    for i in (ids or []):
        sid = str(i).strip()
        if sid and sid not in clean:
            clean.append(sid)
        if len(clean) >= MAX_SURFACED_IDS:
            break
    if not clean:
        return {"ok": True, "updated": 0}
    stamp = to_local_naive(now) or now_iso()
    since = to_local_naive(contact_since) if contact_since else None
    marks = ",".join("?" * len(clean))
    # "This conversation" is anything at or after its start. With no start known,
    # a first showing opens one and later ones stay in it.
    same = "(surfaced_at IS NOT NULL AND surfaced_at >= COALESCE(?, surfaced_at))"
    if rest:
        sets, params = "shown_in_contact=?", [MAX_SHOWS_PER_CONTACT]
        extra = " AND surfaced_at IS NOT NULL"
    else:
        sets = (f"shown_in_contact=CASE WHEN {same} THEN shown_in_contact + 1 ELSE 1 END, "
                f"contacts_shown=CASE WHEN {same} THEN contacts_shown ELSE contacts_shown + 1 END, "
                "surfaced_at=?")
        params, extra = [since, since, stamp], ""
    cur = conn.execute(
        f"""UPDATE intentions SET {sets}, updated_at=?
            WHERE id IN ({marks}) AND closes='said' AND status='active'{extra}""",
        (*params, now_iso(), *clean),
    )
    return {"ok": True, "updated": cur.rowcount}


def practices(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """The habits I'm working on, for the one-line reminder (0.14.170)."""
    rows = conn.execute(
        "SELECT * FROM intentions WHERE status='active' AND trigger_kind='practice' ORDER BY created_at ASC",
    ).fetchall()
    return [_row_to_dict(r) for r in rows]


def get_by_id(conn: sqlite3.Connection, *, id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM intentions WHERE id=?", (id,)).fetchone()
    return _row_to_dict(row) if row else None


# ── Budget count helpers (the Node side enforces the caps) ───────────


def count_standing_in_phase(conn: sqlite3.Connection, *, phase: str) -> int:
    """How many active standing rounds are bound to a phase — for the
    standing-intentions-per-phase budget."""
    return conn.execute(
        """SELECT COUNT(*) AS n FROM intentions
            WHERE status='active' AND trigger_kind='phase' AND recurring=1 AND trigger_phase=?""",
        (phase.strip(),),
    ).fetchone()["n"]


def count_open_oneshots(conn: sqlite3.Connection) -> int:
    """Active, non-recurring to-dos — for the open-one-shots budget. Practices
    and wishes aren't to-dos."""
    return conn.execute(
        """SELECT COUNT(*) AS n FROM intentions
            WHERE status='active' AND recurring=0 AND trigger_kind NOT IN ('practice','wish')""",
    ).fetchone()["n"]


# ── Rounds visibility (the Familiar owns whether the ward sees its rounds) ─


def get_rounds_visibility(conn: sqlite3.Connection) -> str:
    """The GLOBAL rounds-visibility default from meta ('shared' unless the
    Familiar has chosen otherwise). Per-intention `visibility` overrides
    this for a single round."""
    row = conn.execute("SELECT value FROM meta WHERE key='rounds_visibility'").fetchone()
    val = row["value"] if row else None
    return val if val in VISIBILITIES else DEFAULT_ROUNDS_VISIBILITY


def set_rounds_visibility(conn: sqlite3.Connection, *, value: str) -> dict[str, Any]:
    """Set the global rounds-visibility default. The Familiar's call: whether
    its standing rounds are legible to the ward by default."""
    if value not in VISIBILITIES:
        return {"ok": False, "error": f"value must be one of {sorted(VISIBILITIES)}"}
    conn.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES('rounds_visibility', ?)", (value,),
    )
    return {"ok": True, "visibility": value}


def rounds_for_ward(conn: sqlite3.Connection) -> dict[str, Any]:
    """The ward-facing "the Familiar's rounds" view. Standing rounds (active,
    recurring, phase-bound), respecting the Familiar's visibility choice:
    the GLOBAL default, overridable per-intention. A round the Familiar has
    made private is counted (its EXISTENCE is never hidden — no covert
    cognition) but its contents are withheld. Returns:
      { visibility, rounds: [{id, what, phase}], hidden_count }
    """
    global_vis = get_rounds_visibility(conn)
    rows = conn.execute(
        """SELECT * FROM intentions
            WHERE status='active' AND trigger_kind='phase' AND recurring=1
            ORDER BY trigger_phase, created_at""",
    ).fetchall()
    shown, hidden = [], 0
    for r in rows:
        effective = r["visibility"] or global_vis
        if effective == "private":
            hidden += 1
            continue
        shown.append({"id": r["id"], "what": r["what"], "phase": r["trigger_phase"]})
    return {"visibility": global_vis, "rounds": shown, "hidden_count": hidden}
