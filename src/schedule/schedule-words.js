/**
 * schedule-words.js — a schedule search by its words, for when the phrase finds nothing.
 *
 * schedule_find looks for what I typed as one piece, so "tea order" never found
 * "Tea: big ORDER, waiting till May". When the piece isn't anywhere, this looks for
 * its words instead, and each result says which of them it has, so a near miss
 * doesn't pass for the thing itself.
 *
 * Only in my human's own room: on a gated turn the search stays as narrow as it was.
 */

export const WORDS_MAX = 6;
export const SHOWN_MAX = 8;
const PER_WORD = 200;
/** From this length on a word counts inside a longer one too ("impfung" in "Grippeimpfung"). */
const INSIDE_FROM = 5;
const SMALL = new Set(('a an and at by for from in is it my of on or our s the this to with '
  + 'one two three four five '
  + 'am an auf aus bei bis das dem den der des die ein eine einen für im in ist mein meine mit oder und vom von zu zum zur '
  // The day something is on goes in from and to; in a name it fits everything on that day.
  + 'mon tue wed thu fri sat sun monday tuesday wednesday thursday friday saturday sunday '
  + 'jan feb mar apr jun jul aug sep sept oct nov dec january february march april june july august september october november december').split(' '));

/** The words of a search worth looking for: no filler, no weekday or month, no bare one- or two-digit number. */
export function wordsOf(query) {
  const all = String(query ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(all)].filter((w) => w.length >= 2 && !SMALL.has(w) && !/^\d{1,2}$/.test(w)).slice(0, WORDS_MAX);
}

/** Are at least a third of a title's words in `text`? Enough to be worth a closer look, no more. */
export function namesSome(title, text) {
  const words = wordsOf(title);
  const there = words.filter((w) => hasWord(text, w)).length;
  return there > 0 && there * 3 >= words.length;
}

/** Is `word` in `text`? A short one has to start a word: "rest" isn't in "forest". */
export function hasWord(text, word) {
  const t = String(text ?? '').toLowerCase();
  for (let at = t.indexOf(word); at >= 0; at = t.indexOf(word, at + 1)) {
    if (word.length >= INSIDE_FROM || at === 0 || !/[\p{L}\p{N}]/u.test(t[at - 1])) return true;
  }
  return false;
}

/**
 * The items that have the most of `words` (a third of them at least), rarest word
 * first, same-named ones once. Order within that stays as it came.
 * @returns {{ words: string[], hits: Array<{ item, has: string[], alike: number }>, all: boolean, more: number }}
 */
export function rankByWords(items, words, textOf = (n) => n.label) {
  const scored = items.map((item) => ({ item, has: words.filter((w) => hasWord(textOf(item), w)) }));
  const best = Math.max(0, ...scored.map((s) => s.has.length));
  if (!best || best * 3 < words.length) return { words, hits: [], all: false, more: 0 };
  const named = new Map();
  for (const s of scored) {
    if (s.has.length < best) continue;
    const key = `${s.item.type}:${String(s.item.label ?? '').trim().toLowerCase()}`;
    if (named.has(key)) named.get(key).alike++;
    else named.set(key, { ...s, alike: 1 });
  }
  const found = [...named.values()];
  const in_ = new Map(words.map((w) => [w, found.filter((s) => s.has.includes(w)).length]));
  const rarest = (s) => Math.min(...s.has.map((w) => in_.get(w)));
  const hits = found.map((s, i) => [s, i]).sort(([a, i], [b, j]) => rarest(a) - rarest(b) || i - j).map(([s]) => s);
  return { words, hits: hits.slice(0, SHOWN_MAX), all: best === words.length, more: Math.max(0, hits.length - SHOWN_MAX) };
}

/** What stands above the results. It names the words, since a date in the search isn't one of them. */
export const nearLead = ({ words, all }) => (all ? `These have ${words.join(', ')}, just not in one piece:` : 'These only have part of it:');

/** Which of the words an item has, for the end of its line. Nothing when it has them all. */
export function hasNote({ item, has, alike }, all) {
  const which = all ? '' : ` (has: ${has.map((w) => (hasWord(item.label, w) ? w : `${w}, in its details`)).join('; ')})`;
  return `${which}${alike > 1 ? ` (${alike} with this name)` : ''}`;
}

/** What a found item had the word in: its label, or the detail the search names. */
const foundIn = (n) => (n.matched_on ? `${n.label} ${n.payload?.[n.matched_on] ?? ''}` : n.label);

/**
 * Look for the words of `query` across the whole schedule. `find` is
 * findScheduleNodes. null when there's nothing more to try than the phrase
 * itself, or when a search didn't go through.
 */
export async function findByWords({ query, includeResolved = false, find }) {
  const words = wordsOf(query);
  if (!words.length || (words.length === 1 && words[0] === String(query).trim().toLowerCase())) return null;
  const answers = await Promise.all(words.map((w) => find({ query: w, includeResolved, limit: PER_WORD, searchDetails: true })));
  if (answers.some((a) => !a?.ok)) return null;
  const byId = new Map();
  for (const n of answers.flatMap((a) => a.matches ?? [])) {
    const had = byId.get(n.id);
    if (had) had.text += ` ${foundIn(n)}`;
    else byId.set(n.id, { n, text: foundIn(n) });
  }
  const text = new Map([...byId.values()].map(({ n, text: t }) => [n, t]));
  return rankByWords([...text.keys()], words, (n) => text.get(n));
}

/**
 * What schedule_find says when the phrase is nowhere: finished things that have
 * it, or else what has its words.
 * @param {(node, note) => string} lineOf  one result as a line
 * @returns {Promise<{ text, lines, nodes }>}
 */
export async function insteadOfNothing({ query, includeResolved = false, find, lineOf }) {
  const finished = includeResolved ? null : await find({ query, includeResolved: true, limit: 1, searchDetails: true });
  const done = finished?.ok ? Number(finished.total) || 0 : 0;
  const near = await findByWords({ query, includeResolved, find });
  const nothing = done
    ? `Nothing open on the schedule matches "${query}", but ${done === 1 ? '1 finished thing does' : `${done} finished things do`} (include_resolved shows ${done === 1 ? 'it' : 'them'}).`
    : `Nothing on the schedule matches "${query}"${includeResolved ? '' : ' (unresolved items only — pass include_resolved to search finished ones too)'}.`;
  // With the thing itself among the finished ones, half a match is only noise.
  if (!near?.hits.length || (done && !near.all)) return { text: nothing, lines: [], nodes: [] };
  const lines = near.hits.map((h) => lineOf({ ...h.item, matched_on: undefined }, hasNote(h, near.all)));
  const more = near.more ? `\n(${near.more} more like these. Fewer or rarer words narrow it.)` : '';
  return {
    text: `${nothing} ${nearLead(near)}\n${lines.join('\n')}${more}`,
    lines, nodes: near.hits.map((h) => h.item),
  };
}
