"""When a time of day is on, and which one a word means.

A phase is stored with the date it was entered on, but it runs every day: only
its clock times count. `schedule.current_phase` names ONE phase (for the "I am
here" mark), so where two overlap the other one never got its turn. Rounds use
this module instead: a round comes up whenever its own phase is on.

A run belongs to the day it started on, so a night phase is one run and not two.
"""

from __future__ import annotations

import re
from datetime import date, timedelta
from typing import Any

# The noticing loop looks every 20 minutes and can miss one look, so a phase
# shorter than this stays open this long.
MIN_OPEN_MINUTES = 45
DAY = 24 * 60

_CLOCK = re.compile(r"(?:^|[T ])(\d{2}):(\d{2})")


def _minute(ts: Any) -> int | None:
    m = _CLOCK.search(str(ts or ""))
    if not m or int(m[1]) > 23 or int(m[2]) > 59:
        return None
    return int(m[1]) * 60 + int(m[2])


def plain(text: Any) -> str:
    """Lowercase words with one space between them: "slow-evening" and
    "Slow Evening" are the same name."""
    return re.sub(r"[\W_]+", " ", str(text or "").lower()).strip()


def phase_matches(trigger_phase: str | None, label: str | None) -> bool:
    """Does this word mean this phase? Case and punctuation don't matter, and
    either may be the longer one ('evening' ~ 'Slow Evening'). Empty on
    either side is no match, also when only symbols are left out of it."""
    t = (trigger_phase or "").strip().lower()
    c = (label or "").strip().lower()
    if not t or not c:
        return False
    if t in c or c in t:
        return True
    a, b = plain(t), plain(c)
    return bool(a and b) and (a in b or b in a)


def fits(typed: str | None, labels: list | None) -> list[str]:
    """The phases a word can mean, each once."""
    out: list[str] = []
    for label in labels or []:
        if isinstance(label, str) and label.strip() and label.strip() not in out and phase_matches(typed, label):
            out.append(label.strip())
    return out


def resolve_phase(typed: str, available_labels: list[str]) -> tuple[str, bool]:
    """Resolve a typed phase word to a real routine-phase label at SET time, so
    a round is stored against the exact label it will later be checked against.
    The exact name wins, then the same words written differently, then the only
    one it fits. Returns (label, matched); no match or several keeps the typed
    word and matched=False."""
    t = (typed or "").strip()
    labels = [l.strip() for l in (available_labels or []) if isinstance(l, str) and l.strip()]
    exact = [l for l in labels if l.lower() == t.lower()]
    if exact:
        return exact[0], True
    same = {l for l in labels if plain(t) and plain(l) == plain(t)}
    if len(same) == 1:
        return same.pop(), True
    tl = t.lower()
    subs = [l for l in labels if tl and (tl in l.lower() or l.lower() in tl)] or fits(t, labels)
    if len(set(subs)) == 1:
        return subs[0], True
    return t, False


def _run(phase: dict, now: str) -> tuple[int, int, date] | None:
    """(minutes since it last started, how long it stays open, the day of that
    start), or None for a phase or a time that can't be read."""
    start, end, x = _minute(phase.get("when")), _minute(phase.get("end")), _minute(now)
    if start is None or end is None or x is None:
        return None
    try:
        today = date.fromisoformat(str(now)[:10])
    except ValueError:
        return None
    since = (x - start) % DAY
    length = max((end - start) % DAY or DAY, MIN_OPEN_MINUTES)
    return since, length, today - timedelta(days=1) if since > x else today


def _mine(trigger_phase: str | None, phases: list | None, now: str) -> list[tuple[int, int, date]]:
    runs = [_run(p, now) for p in phases or [] if isinstance(p, dict) and phase_matches(trigger_phase, p.get("label"))]
    return [r for r in runs if r]


def open_run(trigger_phase: str | None, phases: list | None, now: str) -> str | None:
    """The day (YYYY-MM-DD) the run I'm in started, or None when none is on."""
    days = [day for since, length, day in _mine(trigger_phase, phases, now) if since < length]
    return max(days).isoformat() if days else None


def marked_run(trigger_phase: str | None, phases: list | None, now: str) -> str | None:
    """The run a mark made now is for: the one that's on, else today's coming one
    or the last one, whichever is closer. So an evening round marked at 00:05
    counts for the evening before and tonight's still comes up, and a morning
    round done at 06:30 counts for that morning."""
    on = open_run(trigger_phase, phases, now)
    if on:
        return on
    x = _minute(now) or 0
    days = [day + timedelta(days=1) if since > x and DAY - since <= since - length else day
            for since, length, day in _mine(trigger_phase, phases, now)]
    return max(days).isoformat() if days else None


def seen_to(last_marked: str | None, run: str, now: str) -> bool:
    """Has this run been marked? A mark further ahead than tomorrow is a clock
    that was wrong once, and doesn't silence a round."""
    if not last_marked or last_marked < run:
        return False
    try:
        return date.fromisoformat(last_marked) <= date.fromisoformat(str(now)[:10]) + timedelta(days=1)
    except ValueError:
        return last_marked == run
