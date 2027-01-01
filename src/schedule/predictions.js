/**
 * predictions.js — what I expected to follow from something, and whether it
 * did (0.14.199).
 *
 * A link in my schedule can carry a forecast: "skipping dinner → a crash,
 * within about 6 hours". Until now the only answer that closed one was "it
 * happened" (`observed: true`). One that turned out wrong stayed open for good,
 * and so did one that couldn't come true any more, because the dinner got eaten.
 *
 * So the rules live here once, and the briefing, the reflection and the grading
 * tool all ask them:
 *   outcome: 'happened' | 'didnt_happen', with checked_at (code-stamped).
 *   `observed` stays what it was, so older links and readers keep working.
 *
 * Pure. Times are my human's own clock, as everywhere in the schedule.
 */

const HOUR_MS = 3600_000;
// The furthest ahead a forecast's own timing can push the question.
const MAX_HORIZON_HOURS = 14 * 24;
// An open task counts as left undone once its time is this far gone. Ten
// minutes late isn't skipped.
const LEFT_UNDONE_MS = 12 * HOUR_MS;

const ms = (v) => { const t = Date.parse(v ?? ''); return Number.isFinite(t) ? t : null; };

/** Does this link say what I expect to follow? */
export const isPrediction = (p) => !!p && typeof p === 'object' && !!(p.valence || p.condition || p.certainty);

/**
 * The case it was about never came up: "if they skip it" and it got done, or
 * "once it's done" and it was called off. A reminder that fired only rang, so
 * that settles nothing. Neither does one date of something that repeats.
 */
export function neverCameUp(payload, src) {
  const res = src?.resolution;
  if (!res || src.payload?.recurrence) return false;
  if (payload?.condition === 'on_lapse') return res === 'done';
  return res === 'cancelled' || (payload?.condition === 'on_resolve' && res === 'missed');
}

/**
 * When the thing it hangs on happened (ms), or null when it hasn't yet. For a
 * task that's when it got done, or when its time ran out. The rest have a time.
 */
export function momentOf(payload, node) {
  if (!node) return null;
  const at = ms(node.when ?? node.end);
  if (node.type !== 'task') return at;
  const acted = ms(node.payload?.acted_at);
  if (node.resolution === 'done') return acted ?? at;
  if (payload?.condition === 'on_resolve') return null;
  const until = ms(node.end ?? node.when);
  if (node.resolution) return until ?? acted;
  return until == null ? null : until + LEFT_UNDONE_MS;
}

/** When I can know whether it followed: the moment plus how long I gave it. */
export function answerableAt(payload, node) {
  const moment = momentOf(payload, node);
  if (moment == null) return null;
  const hours = Number(payload?.horizon_hours);
  return moment + (Number.isFinite(hours) ? Math.min(Math.max(hours, 0), MAX_HORIZON_HOURS) : 0) * HOUR_MS;
}

/**
 * Still waiting for an answer? "It didn't happen" closes it until the thing
 * comes round again after that (a new date, the next time of a series).
 */
export function isOpenPrediction(payload, src) {
  if (!isPrediction(payload) || payload.observed === true || neverCameUp(payload, src)) return false;
  if (payload.outcome !== 'didnt_happen') return true;
  const checked = ms(payload.checked_at);
  const moment = momentOf(payload, src);
  return checked != null && moment != null && moment > checked;
}

/** true / false, or undefined when nothing says when (an undated state). */
export function timeHasCome(payload, node, nowMs = Date.now()) {
  const at = answerableAt(payload, node);
  if (at != null) return at <= nowMs;
  return node?.type === 'task' && !node.resolution ? false : undefined;
}

/** 'happened' | 'didnt_happen' | null, from what I passed. */
export function readOutcome({ outcome, observed } = {}) {
  const said = String(outcome ?? '').trim().toLowerCase().replace(/[’']/g, '').replace(/[\s-]+/g, '_');
  if (said === 'happened') return 'happened';
  if (['didnt_happen', 'did_not_happen'].includes(said)) return 'didnt_happen';
  // The old way of saying it happened. `observed: false` only ever meant "not
  // seen yet", so it isn't a verdict.
  return observed === true ? 'happened' : null;
}

/** What gets written on the link for an outcome. */
export function outcomeFields(outcome, checkedAt) {
  return outcome ? { outcome, observed: outcome === 'happened', checked_at: checkedAt } : {};
}

/**
 * One grade from a reflection, as the fields to write. "It didn't happen" only
 * counts once its time has come; the rest of the grade is kept either way.
 * @param {object} payload    what parsePondering kept
 * @param {boolean} timeHasCome  from the list I was shown; unknown counts as yes
 * @returns {object|null} null when nothing is left to write
 */
export function gradeFields(payload = {}, { timeHasCome = true, checkedAt } = {}) {
  let outcome = readOutcome(payload);
  if (outcome === 'didnt_happen' && timeHasCome === false) outcome = null;
  const out = { ...outcomeFields(outcome, checkedAt) };
  if (payload.certainty) out.certainty = payload.certainty;
  if (payload.note) out.note = payload.note;
  return Object.keys(out).length ? out : null;
}

/**
 * "So far 9 of my forecasts came true and 2 didn't." '' when none is checked.
 * A link made as "this happened" was never a forecast and doesn't count. Older
 * answers have no outcome on them; how sure I was tells those apart.
 */
export function trackRecord(edges) {
  let yes = 0, no = 0;
  for (const e of Array.isArray(edges) ? edges : []) {
    if (!isPrediction(e?.payload)) continue;
    if (e.payload.observed === true) { if (e.payload.outcome || e.payload.certainty) yes += 1; }
    else if (e.payload.outcome === 'didnt_happen') no += 1;
  }
  if (!yes && !no) return '';
  return `So far ${yes} of my forecasts came true and ${no} didn't.`;
}
