/**
 * intention-change.js — changing an intention I already hold (0.14.196).
 *
 * One turned into something else kept the old one's "waiting for" and progress
 * note: nobody said so, and only a sitting could take them off. Most changes are
 * the same thing in better words, though, and there the note is where I got to.
 * So nothing is taken off by itself. What's still on it is said right away, and
 * `clear` takes it off.
 *
 * `clear` names what goes, because an empty field is no sign: models fill fields
 * they don't use with empty text.
 *
 * Pure.
 */

// What I call it → the column it's in, and how it reads.
const ON_IT = {
  waiting_for: { column: 'blocked_on', says: 'waiting for' },
  note: { column: 'note', says: 'where I got to:' },
};
export const CLEARABLE = Object.keys(ON_IT);

const SHOWN = 200;
const clip = (s) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > SHOWN ? `${t.slice(0, SHOWN).trimEnd()}…` : t; };
const words = (s) => (typeof s === 'string' && s.trim() ? s : undefined);

/** What I asked to change → { error } or { update, cleared, ignored }, `update` for updateIntention. */
export function readChange({ what, why, trigger, closes, clear, refs, condition, visibility } = {}) {
  const cleared = [clear].flat().filter((c) => String(c ?? '').trim()).map((c) => String(c).trim().toLowerCase().replace(/\s+/g, '_'));
  const unknown = cleared.filter((c) => !CLEARABLE.includes(c));
  if (unknown.length) return { error: `clear takes ${CLEARABLE.join(' and ')}, not ${unknown.join(', ')}.` };
  const given = (v) => v != null && v !== '' && !(typeof v === 'object' && !Object.keys(v).length);
  return {
    update: {
      what: words(what), why: words(why), trigger, closes: words(closes),
      ...Object.fromEntries(cleared.map((c) => [ON_IT[c].column, ''])),
    },
    cleared,
    ignored: Object.entries({ refs, condition, visibility }).filter(([, v]) => given(v)).map(([k]) => k),
  };
}

/** What the change left on it and what it took off, as sentences. `had` is what was on it before. */
export function changeNotes({ had, update, cleared, ignored }) {
  const say = (c) => `${ON_IT[c].says} "${clip(had[ON_IT[c].column])}"`;
  const there = CLEARABLE.filter((c) => had?.[ON_IT[c].column]);
  const gone = there.filter((c) => cleared.includes(c));
  // New words can make both of them old. A new time only matters for what it waits for.
  const left = there.filter((c) => !cleared.includes(c) && (update.what || (update.trigger && c === 'waiting_for')));
  return [
    gone.length ? `Taken off: ${gone.map(say).join(', ')}.` : '',
    cleared.length && !gone.length ? 'There was nothing there to take off.' : '',
    left.length ? `Still on it: ${left.map(say).join(', ')}. If that's not true any more, clear takes it off.` : '',
    ignored.length ? `Not changed: ${ignored.join(', ')}. That only goes on a new one.` : '',
  ].filter(Boolean).map((s) => ` ${s}`).join('');
}
