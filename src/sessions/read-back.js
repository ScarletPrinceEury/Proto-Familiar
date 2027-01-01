/**
 * read-back.js — reading back a stretch of what was said, a batch at a time
 * (0.14.195). The asking and paging half of search_conversation; the search
 * itself is session-search.js.
 *
 * The tool said it reads back everything from the last hours and brought the
 * newest 20 messages, with no way to the older ones: on a busy evening that's
 * about the last hour, and an answer from before it read as no answer at all.
 * A batch now ends with the exact `before` that brings the next one, and how
 * many come at once is the caller's to choose (ward decision).
 *
 * The times I write are my human's clock. The ones the app hands out carry their
 * offset and milliseconds, so no message falls between two batches.
 *
 * Pure.
 */
import { wardLocalNowISO } from '../../relative-time.js';

export const STRETCH_AT_ONCE = 20;
export const WORDS_AT_ONCE = 8;
export const AT_ONCE_MAX = 200;
/** My butler reads whole messages, not their first line, so it takes them in smaller batches. */
export const BUTLER_AT_ONCE_MAX = 20;

const MIN = 60_000;
const TIME_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(\.\d{1,3})?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;

/** How far `timeZone` is ahead of UTC at that moment, in minutes. */
const offsetAt = (ms, timeZone) => Math.round((Date.parse(`${wardLocalNowISO(timeZone, ms)}Z`) - Math.floor(ms / 1000) * 1000) / MIN);

/** A moment as a `before` that leads back to exactly that moment. */
export function momentOf(ms, timeZone = null) {
  const off = offsetAt(ms, timeZone);
  const p2 = (n) => String(n).padStart(2, '0');
  const at = new Date(ms + off * MIN).toISOString().slice(0, 23);
  return `${at}${off < 0 ? '-' : '+'}${p2(Math.floor(Math.abs(off) / 60))}:${p2(Math.abs(off) % 60)}`;
}

/** A day, or a day and time, as ms. Without an offset it's my human's clock. null when it isn't one. */
export function readMoment(text, timeZone = null) {
  const m = TIME_RE.exec(String(text ?? '').trim());
  if (!m) return null;
  const [, day, hm = '00:00', s = '00', frac = '', zone] = m;
  const utc = Date.parse(`${day}T${hm}:${s}${frac}Z`);
  // A 31st of February rolls over instead of failing.
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== day) return null;
  if (zone) {
    if (/^z$/i.test(zone)) return utc;
    const [, sign, h, min] = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
    return utc - (sign === '-' ? -1 : 1) * (Number(h) * 60 + Number(min)) * MIN;
  }
  const guess = utc - offsetAt(utc, timeZone) * MIN;
  return utc - offsetAt(guess, timeZone) * MIN;   // once more: the clock may change in between
}

/**
 * What was asked → what to search for, or { error }.
 * @returns {{error?: string, query?, sinceMs?, beforeMs?, days?, limit?, max?, stretch?: boolean}}
 */
export function readBackRequest({ query, since_hours, days, before, limit } = {}, { nowMs = Date.now(), timeZone = null, max = AT_ONCE_MAX } = {}) {
  const q = String(query ?? '').trim();
  const positive = (x) => (Number(x) > 0 && Number.isFinite(Number(x)) ? Number(x) : null);
  const hours = positive(since_hours), dayN = positive(days);
  let beforeMs = null;
  if (String(before ?? '').trim()) {
    beforeMs = readMoment(before, timeZone);
    if (beforeMs == null) return { error: 'before is a day and a time, like 2026-03-05T22:30. Or the one under the last batch, copied as it is.' };
  }
  if (!q && hours == null && dayN == null && beforeMs == null) {
    return { error: 'I need either something to search for, or a stretch of time to look back over (since_hours, or before).' };
  }
  const sinceMs = hours != null ? nowMs - hours * 60 * MIN : dayN != null ? nowMs - dayN * 1440 * MIN : null;
  if (beforeMs != null && sinceMs != null && beforeMs <= sinceMs) {
    return { error: `That before is further back than the last ${hours != null ? `${hours} hour${hours === 1 ? '' : 's'}` : `${dayN} day${dayN === 1 ? '' : 's'}`}, so there's nothing in between. A longer stretch, or before on its own, gets there.` };
  }
  const wanted = positive(limit);
  return {
    query: q, sinceMs, beforeMs, stretch: !q, max,
    limit: Math.min(max, Math.max(1, Math.floor(wanted ?? (q ? WORDS_AT_ONCE : STRETCH_AT_ONCE)))),
  };
}

/** The line under a batch that wasn't all of it: what's left, and how to get it. */
export function moreLine({ left, stretch, limit, max, lastMs, timeZone = null }) {
  if (!(left > 0)) return '';
  const room = limit < max;
  if (stretch) {
    return `\n(${left} older one${left === 1 ? '' : 's'} in that stretch. The same call with before: "${momentOf(lastMs, timeZone)}" brings the next ones${room ? `, and limit can go up to ${max} at once` : ''}.)`;
  }
  const ways = [...(room ? [`a higher limit (up to ${max})`] : []), 'other words', 'a shorter time'];
  const list = `${ways.slice(0, -1).join(', ')} or ${ways.at(-1)}`;
  return `\n(${left} more fit${left === 1 ? 's' : ''} just as well. ${list[0].toUpperCase()}${list.slice(1)} shows ${left === 1 ? 'it' : 'them'}.)`;
}
