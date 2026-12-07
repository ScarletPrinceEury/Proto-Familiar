// recurring-reminders.js — repeating reminders fire on every date (0.14.146).
//
// A repeating reminder is one schedule node: its `when` is the first fire,
// payload.recurrence the rule. Each date in the series fires on its own, and
// firing marks THAT date only (payload.resolutions[YYYY-MM-DD] = 'fired', via
// resolve_occurrence), so the series carries on to its next date and stops
// only where its rule does (`until`, see recurrence.js).
//
// Before this, Unruh's due query only looked at the first date and the
// scheduler resolved the whole node when it fired, so every repeating
// reminder fired once and was gone.
//
// Which date fires:
//   - only the most recent date that has arrived. After the app was off
//     for three days, a daily reminder sends one late message, not three;
//   - never a date from before the reminder existed (created_at), except
//     its own first date, which fires late the way a one-time reminder
//     with a past time does;
//   - never a date that already has a resolution (fired, or my human
//     marking that day done or skipped ahead of time).
//
// The scheduler's source (reminderSource) joins these with the one-time
// reminders Unruh reports due, and marks each one fired the right way.
// Everything that touches Unruh comes in from the caller, so this module
// is pure apart from that and the pipeline test can drive the real thing.

import { expandOccurrences, localDateKey, localNaiveIso } from './recurrence.js';

const DAY_MS = 86_400_000;

/**
 * How far back to look for a series' most recent date: one step of its
 * rule, plus slack for DST and for monthly rules whose gap varies ("first
 * Monday" can be 35 days from the last one). 0 for a rule I can't read.
 */
export function lookbackMs(rec) {
  const n = Math.max(1, Math.floor(Number(rec?.interval) || 1));
  switch (String(rec?.freq || '').toLowerCase()) {
    case 'daily':   return n * DAY_MS + DAY_MS;
    case 'weekly':  return n * 7 * DAY_MS + DAY_MS;
    case 'monthly': return n * 31 * DAY_MS + 7 * DAY_MS;
    case 'yearly':  return n * 366 * DAY_MS + DAY_MS;
    default:        return 0;
  }
}

const hasOwn = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

/**
 * The dates of repeating reminders that are due now. Pure.
 *
 * All times share one frame: the ward's wall clock read as server-local
 * (stored times are local-naive; `nowMs` is new Date(wardLocalNowISO).getTime()).
 *
 * @param {object} p
 * @param {Array}  p.recurringNodes  listRecurring output (any type; only
 *                                   unresolved reminders are considered)
 * @param {number} p.nowMs
 * @returns {Array} one item per due date: the node with `when` set to that
 *                  date's time, plus `occurrenceDate` (YYYY-MM-DD) and
 *                  `__occurrence_of`. Oldest first.
 */
export function selectDueRecurringReminders({ recurringNodes, nowMs }) {
  const out = [];
  if (!Number.isFinite(nowMs)) return out;
  for (const n of Array.isArray(recurringNodes) ? recurringNodes : []) {
    const rec = n?.payload?.recurrence;
    if (!n || n.type !== 'reminder' || n.resolution || !rec || typeof rec !== 'object') continue;
    const anchorMs = new Date(n.when ?? '').getTime();
    if (!Number.isFinite(anchorMs) || anchorMs > nowMs) continue;
    const back = lookbackMs(rec);
    if (!back) continue;
    const occs = expandOccurrences(n, Math.max(anchorMs, nowMs - back), nowMs, { includeResolved: true });
    const latest = occs[occs.length - 1];
    if (latest == null) continue;
    const occurrenceDate = localDateKey(latest);
    if (hasOwn(n.payload.resolutions, occurrenceDate)) continue;
    const createdMs = new Date(n.created_at ?? '').getTime();
    if (latest !== anchorMs && Number.isFinite(createdMs) && latest < createdMs) continue;
    out.push({ ...n, when: localNaiveIso(latest), occurrenceDate, __occurrence_of: n.id });
  }
  return out.sort((a, b) => String(a.when).localeCompare(String(b.when)));
}

/**
 * Everything the scheduler should fire this tick: Unruh's due one-time
 * reminders, then the due dates of repeating ones. A one-time list that
 * still carries a repeating node (an older Unruh) leaves it out here, so
 * it can never be fired the old, series-ending way.
 */
export function dueReminders({ oneTime, recurringNodes, nowMs }) {
  const once = (Array.isArray(oneTime) ? oneTime : []).filter((r) => r && !r.payload?.recurrence);
  return [...once, ...selectDueRecurringReminders({ recurringNodes, nowMs })];
}

let _recurringFailing = false;

/**
 * The reminders loop's getDueReminders / fireReminder pair, built on the
 * Unruh calls the caller passes in (thalamus wrappers in the app, the same
 * wrappers against a throwaway store in the pipeline test).
 *
 *   getDueOneTime({now, limit})                   → {reminders:[...]}
 *   listRecurring()                               → {ok, nodes:[...]}
 *   resolveNode({id, resolution, series})         → {ok, error?}
 *   resolveOccurrence({id, occurrence_date, resolution}) → {ok, error?}
 *   nowIso()                                      → ward-local-naive now
 *
 * A failed recurring read never stops one-time reminders from firing; it's
 * logged once when it starts failing and once when it recovers.
 */
export function reminderSource({ getDueOneTime, listRecurring, resolveNode, resolveOccurrence, nowIso }) {
  return {
    getDueReminders: async () => {
      const now = nowIso();
      const [one, rec] = await Promise.all([
        getDueOneTime({ now, limit: 50 }),
        listRecurring().catch((err) => ({ ok: false, error: err?.message ?? String(err), nodes: [] })),
      ]);
      if (rec?.ok === false) {
        if (!_recurringFailing) console.warn(`[reminders] couldn't read repeating reminders: ${rec.error ?? 'unknown error'}`);
        _recurringFailing = true;
      } else if (_recurringFailing) {
        console.log('[reminders] repeating reminders readable again');
        _recurringFailing = false;
      }
      return dueReminders({
        oneTime: Array.isArray(one?.reminders) ? one.reminders : [],
        recurringNodes: Array.isArray(rec?.nodes) ? rec.nodes : [],
        nowMs: new Date(now).getTime(),
      });
    },
    fireReminder: async ({ id, occurrenceDate }) => {
      // A repeating reminder is marked fired for its date only. A one-time
      // reminder is resolved whole, without the series opt-in: if it turned
      // out to repeat after all, Unruh refuses and it's retried next tick
      // through the repeating path, instead of the series ending.
      const r = occurrenceDate
        ? await resolveOccurrence({ id, occurrence_date: occurrenceDate, resolution: 'fired' })
        : await resolveNode({ id, resolution: 'fired', series: false });
      if (!r?.ok) throw new Error(r?.error || 'resolve failed');
    },
  };
}
