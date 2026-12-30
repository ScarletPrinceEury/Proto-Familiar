/**
 * schedule-dates.js — what's on the schedule between two dates.
 *
 * schedule_find only knew names, so "what's on from the 1st to the 3rd" had no
 * answer. This lists everything that touches those days: each date of a repeating
 * item, things that began earlier and are still going, all-day items on their own
 * days only. When part of the schedule can't be read, or the list is cut, it says
 * so: "nothing there" has to mean nothing is there.
 */
import { localNaiveIso } from './recurrence.js';
import { nodesInSpan } from './schedule-span.js';

const DAY_MS = 86_400_000;
export const MAX_SPAN_DAYS = 92;
export const LIST_MAX = 60;
/** How far back a thing that's still going may have begun. */
const LOOK_BACK_DAYS = 31;
const READ_LIMIT = 1_000;
const LISTED = new Set(['event', 'task', 'reminder', 'hold']);

const startOf = (n) => String(n?.when ?? n?.when_ts ?? '').slice(0, 19);
const endOf = (n) => String(n?.end ?? n?.end_ts ?? '').slice(0, 19);
const allDay = (n) => !!n.payload?.all_day || startOf(n).length <= 10
  || (startOf(n).slice(11, 16) === '00:00' && endOf(n).slice(11, 16) === '00:00' && endOf(n) > startOf(n));

/** 'YYYY-MM-DD…' → local midnight of that day, or null. */
function dayStart(s) {
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(String(s ?? ''));
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d : null;
}

/** The days asked for → { from, to } (to = the last moment), or { error }. */
export function readSpan({ from, to } = {}) {
  const given = [from, to].filter((x) => String(x ?? '').trim());
  const days = given.map(dayStart);
  if (!days.length || days.includes(null)) return { error: 'The days go in as YYYY-MM-DD, like 2026-03-05.' };
  const [a, z] = days.map((d) => d.getTime()).sort((x, y) => x - y).concat(days.length === 1 ? [days[0].getTime()] : []);
  if (z - a > MAX_SPAN_DAYS * DAY_MS) return { error: `That's more than ${MAX_SPAN_DAYS} days. A shorter stretch works.` };
  const last = new Date(z);
  return { from: a, to: new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1).getTime() - 1 };
}

/** @returns {Promise<{ok, error?, items, partial: string[]}>} soonest first */
export async function itemsBetween({ from, to, includeResolved = false, getWindow, listRecurring }) {
  const r = await nodesInSpan({
    fromMs: from - LOOK_BACK_DAYS * DAY_MS, toMs: to, getWindow, listRecurring, includeResolved, limit: READ_LIMIT,
    keep: (n) => LISTED.has(n.type) && (includeResolved || !n.resolution) && !!startOf(n),
  });
  if (!r.ok) return { ok: false, error: r.error, items: [], partial: [] };
  const at = (s) => new Date(s.length <= 10 ? `${s}T00:00:00` : s).getTime();
  const items = r.nodes.filter((n) => {
    const a = at(startOf(n)), z = endOf(n) ? at(endOf(n)) : a;
    return a <= to && (z > a ? z > from : a >= from);
  }).sort((x, y) => at(startOf(x)) - at(startOf(y)));
  return { ok: true, items, partial: r.partial ?? [] };
}

const DAY = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' };
const dayName = (iso) => new Date(`${iso.slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', DAY).replace(',', '');

/** "Fri 8 Jan 2027, 16:00 until Sun 10 Jan 2027, 12:00". Without the end, a visit over three days reads as one. */
export function dateOf(n) {
  const start = startOf(n), end = endOf(n), whole = allDay(n);
  const head = `${dayName(start)}, ${whole ? 'all day' : start.slice(11, 16)}`;
  if (!end || end <= start) return head;
  // Midnight belongs to the day before it.
  const last = localNaiveIso(new Date(end.length <= 10 ? `${end}T00:00:00` : end).getTime() - 1);
  if (last.slice(0, 10) === start.slice(0, 10)) return whole ? head : `${head}–${end.slice(11, 16)}`;
  return whole ? `${head} until ${dayName(last)}` : `${head} until ${dayName(end)}, ${end.slice(11, 16)}`;
}
