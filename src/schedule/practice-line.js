/**
 * practice-line.js — one habit of mine, when the moment is about it (0.14.170,
 * ward decision: habits get something like a tracker, not a growing pile in my
 * notes about myself).
 *
 * At most one habit comes up on a live turn, only when what's being said shares
 * real words with it, and each one at most once a day. It rides in the per-turn
 * section, so it never touches the cached part of the prompt, and however many
 * I keep, a turn never carries more than one line. A habit not caught for a
 * while stops coming up on its own and stays in my list.
 */
import { contentWords } from '../pondering/interest-plans.js';
import { markLine } from './intention-list.js';

export const RESTS_AFTER_DAYS = 45;
const SHARED_WORDS = 2;
const _shownOn = new Map();   // id → local day

export function __resetPracticeLinesForTest() { _shownOn.clear(); }

/** The habit this moment is about, or null. `today` is my human's local day. Pure but for the once-a-day memory. */
export function practiceFor(practices, text, { today, remember = true } = {}) {
  const said = contentWords(text);
  let best = null;
  for (const p of Array.isArray(practices) ? practices : []) {
    if (!p?.id || _shownOn.get(p.id) === today) continue;
    const touched = p.marks?.at(-1)?.at ?? p.created_at;
    if (Date.parse(today) - Date.parse(String(touched).slice(0, 10)) > RESTS_AFTER_DAYS * 86_400_000) continue;
    const words = contentWords(p.what);
    let shared = 0;
    for (const w of words) if (said.has(w)) shared += 1;
    if (shared >= Math.min(SHARED_WORDS, words.size) && shared > 0 && (!best || shared > best.shared)) best = { p, shared };
  }
  if (best && remember) _shownOn.set(best.p.id, today);
  return best?.p ?? null;
}

/** The line itself. Pure. */
export function formatPracticeLine(p) {
  if (!p) return '';
  return `[A habit I'm working on] (${p.id}) ${p.what} — ${markLine(p.marks)}. When I catch it, intention_mark_fired with this id and a few words.`;
}
