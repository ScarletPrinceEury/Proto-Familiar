/**
 * Every schedule item in a span of time, repeating ones included, and the
 * "coming up" lines my quiet-moment look reads (0.14.163).
 *
 * Unruh's window read takes explicit bounds (its default is only the 24 hours
 * around now) and returns a repeating item once, at its first date. This reads
 * the span and expands each series into its dates in it. Shared by the
 * availability views (schedule-availability.js) and the quiet-moment brief.
 * Same frame as the rest of the schedule code: local-naive strings, read with
 * local getters.
 */
import { expandOccurrences, localNaiveIso } from './recurrence.js';

const startOf = (n) => String(n?.when ?? n?.when_ts ?? '').replace('Z', '').slice(0, 19);
const endOf   = (n) => String(n?.end ?? n?.end_ts ?? '').replace('Z', '').slice(0, 19);

/**
 * @param {object} p
 * @param {number} p.fromMs, p.toMs  the span
 * @param {Function} p.getWindow     thalamus getScheduleWindow
 * @param {Function} [p.listRecurring] thalamus listRecurring
 * @param {Function} [p.keep]        which items count (applied to series too)
 * @returns {Promise<{ok:boolean, error?:string, nodes:Array}>}
 */
export async function nodesInSpan({ fromMs, toMs, getWindow, listRecurring = null, keep = () => true, limit = 400, includeResolved = false }) {
  const [win, rec] = await Promise.all([
    getWindow({ from_ts: localNaiveIso(fromMs), to_ts: localNaiveIso(toMs), limit }),
    typeof listRecurring === 'function' ? listRecurring({ includeResolved }).catch((err) => ({ ok: false, error: err?.message, nodes: [] })) : { nodes: [] },
  ]);
  if (win?.ok === false) return { ok: false, error: win.error ?? 'Unruh unavailable', nodes: [] };
  const windowNodes = (Array.isArray(win) ? win : (win?.nodes ?? []))
    .filter(n => n && !n.payload?.recurrence && keep(n));
  const series = Array.isArray(rec) ? rec : (rec?.nodes ?? []);
  const occurrences = [];
  for (const n of series) {
    if (!n?.payload?.recurrence || !keep(n)) continue;
    const startMs = new Date(startOf(n)).getTime();
    const endMs = endOf(n) ? new Date(endOf(n)).getTime() : NaN;
    const lengthMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : null;
    const { recurrence, ...payload } = n.payload;
    for (const occ of expandOccurrences(n, fromMs, toMs, { includeResolved })) {
      const when = localNaiveIso(occ);
      // A series that ended has no dates after it ended, and how it ended says
      // nothing about its other dates.
      if (n.resolution && n.updated_at && when > String(n.updated_at).slice(0, 19) && occ !== startMs) continue;
      const resolution = payload.resolutions?.[when.slice(0, 10)] ?? (occ === startMs ? n.resolution : null) ?? null;
      occurrences.push({
        ...n, when, end: lengthMs != null ? localNaiveIso(occ + lengthMs) : null, payload, resolution,
        repeats: recurrence.freq, ...(n.resolution ? { seriesEnded: n.resolution } : {}),
      });
    }
  }
  const partial = [
    ...(rec?.ok === false ? ['repeating items couldn\'t be read'] : []),
    ...((win?.nodes ?? []).length >= limit ? [`only the first ${limit} were read`] : []),
  ];
  return { ok: true, nodes: [...windowNodes, ...occurrences], ...(partial.length ? { partial } : {}) };
}

// What "coming up" means: anything with a time that's still open. Phases are
// my human's daily rhythm, not things coming up; resolved items are done.
const COMING_UP_TYPES = new Set(['event', 'task', 'reminder', 'hold']);
export const isComingUp = (n) => !!n && COMING_UP_TYPES.has(n.type) && !n.resolution && !!startOf(n);

const DAY = { weekday: 'short', day: 'numeric', month: 'short' };

/**
 * One line per item, soonest first: "- Tue 16 Dec, 09:15 · Teeth line
 * [reminder] (id …)". Day and time are code's, from the stored time; all-day
 * items say so. Items already started before `nowMs` are left out.
 */
export function formatComingUp(nodes = [], { nowMs = Date.now(), max = 40 } = {}) {
  const rows = (Array.isArray(nodes) ? nodes : [])
    .filter(isComingUp)
    .map(n => ({ n, at: new Date(startOf(n)).getTime(), raw: startOf(n) }))
    .filter(r => Number.isFinite(r.at) && r.at >= nowMs - 60_000)
    .sort((a, b) => a.at - b.at);
  const lines = rows.slice(0, max).map(({ n, at, raw }) => {
    const day = new Date(at).toLocaleDateString('en-GB', DAY).replace(',', '');
    const allDay = n.payload?.all_day || raw.length <= 10;
    const time = allDay ? 'all day' : raw.slice(11, 16);
    return `- ${day}, ${time} · ${n.label ?? '(untitled)'} [${n.type}] (id ${n.id})`;
  });
  if (rows.length > max) lines.push(`- …and ${rows.length - max} more (schedule_find or my briefing shows them).`);
  return lines;
}
