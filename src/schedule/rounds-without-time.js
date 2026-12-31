/**
 * rounds-without-time.js — things I meant to come back to that have nothing to
 * bring them back: tied to a time of day the routine doesn't have, or set from a
 * reflection with a date that couldn't be read. Nobody is there to read a
 * reflection's warnings, so I hear about each one once, on my next live turn with
 * my human.
 *
 * A missing time of day has to stay missing for an hour first, so moving the
 * routine around doesn't set it off. `rounds` null means the routine couldn't be
 * read, and that says nothing about what's in it.
 */
import path from 'path';
import { REPO_ROOT } from '../../repo-root.js';
import { readJsonState, writeJsonState, runtimeStatePath } from '../util/json-state.js';
import { excerpt } from '../util/excerpt.js';

const DEFAULT_FILE = runtimeStatePath(path.join(REPO_ROOT, 'tomes', '.rounds-without-time.json'), 'rounds-without-time');
export const MISSING_FOR_MS = 60 * 60_000;

let _queue = Promise.resolve();
function locked(fn) {
  const run = _queue.then(fn, fn);
  _queue = run.catch(() => {});
  return run;
}
const load = async (file) => {
  const s = await readJsonState(file, {});
  return {
    missing: s.missing && typeof s.missing === 'object' && !Array.isArray(s.missing) ? s.missing : {},
    undated: Array.isArray(s.undated) ? s.undated.filter((u) => u && typeof u.id === 'string') : [],
  };
};
const keyOf = (r) => `${r.id}|${r.phase}`;
const words = (t) => excerpt(String(t ?? '').replace(/\s+/g, ' ').trim() || 'something I meant to do', 160);

/** A reflection's date that couldn't be read: kept without a time, told once. */
export function keepUndated({ id, what, said }, { file = DEFAULT_FILE } = {}) {
  return locked(async () => {
    const s = await load(file);
    if (s.undated.some((u) => u.id === id)) return;
    await writeJsonState(file, { ...s, undated: [...s.undated, { id, what, said }] });
  });
}

/** What's new to tell, and the state after telling it. Pure. */
export function roundsStep(state, rounds, now) {
  const missing = {}, tell = [];
  if (!Array.isArray(rounds)) return { missing: state.missing, tell };
  for (const r of rounds) {
    if (!r?.id) continue;
    const was = state.missing[keyOf(r)];
    // A clock that jumped back would otherwise keep one waiting for ages.
    const since = Number.isFinite(was?.since) && was.since <= now ? was.since : now;
    const ripe = !was?.told && now - since >= MISSING_FOR_MS;
    if (ripe) tell.push(r);
    missing[keyOf(r)] = { since, told: !!was?.told || ripe };
  }
  return { missing, tell };
}

export function withoutTimeNote(tell, undated) {
  const lines = [
    ...tell.map((r) => `· ${words(r.what)} (id ${r.id}): tied to "${r.phase}", which isn't in the routine`),
    ...undated.map((u) => `· ${words(u.what)} (id ${u.id}): the app couldn't read "${u.said}" as a date, so it's kept without a time`),
  ];
  return lines.length ? `[These won't come up on their own:\n${lines.join('\n')}\nintention_set with the id gives one a time.]` : '';
}

/**
 * The note for this turn, '' for none. Never throws. The turn doesn't wait for
 * the save (a file something else holds open can take seconds); the next look
 * does, so nothing is said twice.
 */
export function takeWithoutTimeNote(rounds, { file = DEFAULT_FILE, now = Date.now() } = {}) {
  return new Promise((resolve) => {
    locked(async () => {
      const s = await load(file);
      const { missing, tell } = roundsStep(s, rounds, now);
      resolve(withoutTimeNote(tell, s.undated));
      if (s.undated.length || JSON.stringify(missing) !== JSON.stringify(s.missing)) await writeJsonState(file, { missing, undated: [] });
    }).catch((err) => {
      console.warn('[intentions] no note about lost times this turn:', err?.message ?? err);
      resolve('');
    });
  });
}
