/**
 * all-day.js — an all-day entry, in words (0.14.187).
 *
 * All-day entries are stored as midnight to midnight, and every place that put
 * the start through relativeTime() made one read "early this morning at
 * midnight" on its own day: over before the day had begun. Here it's a day, not
 * a moment. It's coming, it's on (all of today), or it's over.
 *
 * Only entries marked `payload.all_day` count. Something added by hand at
 * midnight without the mark could really mean midnight, so it's left alone.
 *
 * Pure.
 */
import { relativeDay } from '../../relative-time.js';
import { localDateKey } from './recurrence.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}/;

/** The local day a stored time falls on. Series dates come in as UTC times. */
function dayOf(iso) {
  const s = String(iso ?? '');
  if (!DAY_RE.test(s)) return null;
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/.test(s.slice(10))) return s.slice(0, 10);
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? localDateKey(ms) : null;
}

const atMidnight = (iso) => {
  const s = String(iso);
  if (s.length <= 10) return true;
  const d = new Date(s);
  return d.getHours() === 0 && d.getMinutes() === 0;
};

/** From noon, so a day with a clock change can't tip it over the edge. */
function dayBefore(day) {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() - 1);
  return localDateKey(d.getTime());
}

/** The last day it covers. An end at midnight is the start of the day after. */
function lastDayOf(item, first) {
  const end = dayOf(item.end);
  if (!end || end <= first) return first;
  return atMidnight(item.end) ? dayBefore(end) : end;
}

/**
 * null when it isn't an all-day entry, else
 *   state: 'on' | 'coming' | 'over'
 *   day:   "today, all day" / "tomorrow, all day" / "yesterday, all day"
 *   text:  the same, and says so when it's over
 */
export function allDayWhen(item, nowMs = Date.now()) {
  const first = item?.payload?.all_day ? dayOf(item.when) : null;
  if (!first) return null;
  const last = lastDayOf(item, first);
  const today = localDateKey(nowMs);
  if (today < first) {
    const day = `${relativeDay(first, nowMs)}, all day`;
    return { state: 'coming', day, text: day };
  }
  if (today > last) {
    const day = `${relativeDay(last, nowMs)}, all day`;
    return { state: 'over', day, text: `${day}, over now` };
  }
  const day = last > today ? `today, all day, until ${relativeDay(last, nowMs)}` : 'today, all day';
  return { state: 'on', day, text: day };
}
