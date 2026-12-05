/**
 * avatar-state.js — the Familiar's current mood (docs/avatar-build-spec.md §2).
 *
 * The mood is the Familiar's own: set by the [mood:…] tag on a reply or by
 * set_mood, never picked by the app. It holds until the Familiar changes it;
 * after avatarMoodHoldHours with no new mood it reads as the resting face.
 *
 * Nothing here can break a reply: every entry point a reply path calls
 * swallows its own errors and logs.
 */

import path from 'node:path';
import { EventEmitter } from 'node:events';
import { REPO_ROOT } from '../../repo-root.js';
import { readJsonState, writeJsonState, runtimeStatePath } from '../util/json-state.js';
import { readSettingsSync } from '../../settings-store.js';
import { takeMoodTag, takeLeadingMoodShorthand } from './mood-tag.js';
import { moodVocabulary, resolveMood, restingMood } from './avatar-clients.js';

const LIVE_FILE = path.join(REPO_ROOT, 'tomes', '.avatar-state.json');
const _paths = { file: runtimeStatePath(LIVE_FILE, 'avatar-state') };

export const DEFAULT_HOLD_HOURS = 4;
export const MIN_HOLD_HOURS = 0.5;
export const MAX_HOLD_HOURS = 48;

/** mood → { mood, label, source, surface, at } (the live feed listens, pass 2). */
export const avatarEvents = new EventEmitter();
avatarEvents.setMaxListeners(50);

export function avatarEnabled(settings = readSettingsSync()) {
  return process.env.PROTO_FAMILIAR_AVATAR_DISABLED !== '1' && settings?.avatarEnabled !== false;
}

export function moodHoldMs(settings = readSettingsSync()) {
  const h = Number(settings?.avatarMoodHoldHours);
  const hours = Number.isFinite(h) ? Math.min(MAX_HOLD_HOURS, Math.max(MIN_HOLD_HOURS, h)) : DEFAULT_HOLD_HOURS;
  return hours * 60 * 60 * 1000;
}

let _state;   // undefined = not read yet

async function readState(file) {
  if (_state === undefined) {
    const raw = await readJsonState(file, null);
    _state = raw && typeof raw.mood === 'string' ? raw : null;
  }
  return _state;
}

/**
 * Set the mood. Returns what happened, for the tool's plain-fact result.
 * @returns {Promise<{ok:true, mood, label}|{ok:false, reason:'disabled'|'no-clients'|'unknown', vocabulary}>}
 */
// One mood change at a time. Three set_mood calls in one reply ran at once on
// 2026-12-05: each read the old mood before any had saved, so the last one
// (hearts) thought it was already showing and stayed silent. The face stuck on
// the second, and every later hearts call looked like "no change".
let _moodChain = Promise.resolve();
export function setMood(raw, opts = {}) {
  const run = _moodChain.then(() => setMoodNow(raw, opts));
  _moodChain = run.catch(() => {});
  return run;
}

async function setMoodNow(raw, { source = 'tool', surface = null, now = Date.now(), settings = readSettingsSync(), file = _paths.file } = {}) {
  const vocabulary = moodVocabulary({ now });
  if (!avatarEnabled(settings)) return { ok: false, reason: 'disabled', vocabulary };
  if (!vocabulary.length) return { ok: false, reason: 'no-clients', vocabulary };
  const hit = resolveMood(raw, vocabulary);
  if (!hit) return { ok: false, reason: 'unknown', vocabulary };
  const at = new Date(now).toISOString();
  // The same mood again (a streamed reply's tag is seen twice: as it streams
  // and as it's stored) only restarts the hold; apps hear about changes.
  let prev = null;
  try { prev = await readState(file); } catch { /* unreadable: treat as no mood */ }
  const same = prev?.mood === hit.name && Date.parse(prev.setAt) && now - Date.parse(prev.setAt) < moodHoldMs(settings);
  _state = { mood: hit.name, setAt: at, source, surface };
  await writeJsonState(file, _state);
  if (!same) avatarEvents.emit('mood', { mood: hit.name, label: hit.label, source, surface, at });
  return { ok: true, mood: hit.name, label: hit.label };
}

/**
 * The mood as an avatar app should show it now.
 * @returns {Promise<{mood, label, setAt, source, surface, resting:boolean}|null>}  null = no active client
 */
export async function getMoodState({ now = Date.now(), settings = readSettingsSync(), file = _paths.file } = {}) {
  const vocabulary = moodVocabulary({ now });
  if (!vocabulary.length) return null;
  const restName = restingMood({ now }) ?? vocabulary[0].name;
  const rest = vocabulary.find(m => m.name === restName) ?? vocabulary[0];
  let st = null;
  try { st = await readState(file); }
  catch (err) { console.warn('[avatar] mood state unreadable, showing the resting face:', err?.message ?? err); }
  const fresh = st && Date.parse(st.setAt) && now - Date.parse(st.setAt) < moodHoldMs(settings);
  const hit = fresh ? vocabulary.find(m => m.name === st.mood) : null;
  if (!hit) return { mood: rest.name, label: rest.label, setAt: st?.setAt ?? null, source: null, surface: null, resting: true };
  return { mood: hit.name, label: hit.label, setAt: st.setAt, source: st.source, surface: st.surface, resting: false };
}

/**
 * A reply's tag set the mood. Fire-and-forget from the reply paths: an
 * unknown name, no client, or the piping switched off just changes nothing.
 */
export function noteReplyMood(name, { surface = null, source = 'reply' } = {}) {
  if (!name) return;
  setMood(name, { source, surface }).then((r) => {
    if (r.ok) console.log(`[avatar] mood → ${r.mood} (from a ${source} on ${surface ?? 'an unknown surface'})`);
  }).catch(err => console.warn('[avatar] couldn\'t set the mood:', err?.message ?? err));
}

/** The names and labels of the moods the face has right now (for the [name] shorthand). */
export function knownMoodWords({ now = Date.now() } = {}) {
  return moodVocabulary({ now }).flatMap(m => [m.name, m.label]).filter(Boolean);
}

/**
 * A reply's mood, whichever way it was written: [mood:name] anywhere, or a
 * leading [name] for a mood the face has. Returns { text, mood }. No side effects.
 */
export function splitReplyMood(text, { now = Date.now() } = {}) {
  const tagged = takeMoodTag(text);
  if (tagged.mood) return tagged;
  return takeLeadingMoodShorthand(text, knownMoodWords({ now }));
}

/**
 * Strip the tag from a reply on its way out and set the mood from it.
 * Returns the clean text. The one call for every outgoing reply boundary.
 */
export function takeReplyMood(text, { surface = null } = {}) {
  const { text: clean, mood } = splitReplyMood(text);
  if (mood) noteReplyMood(mood, { surface });
  return clean;
}

/** Same, for a chat-completion choice (in place): the non-streamed paths. */
export function takeChoiceMood(choice, { surface = null } = {}) {
  const msg = choice?.message;
  if (msg && typeof msg.content === 'string') msg.content = takeReplyMood(msg.content, { surface });
}

/**
 * Just the face's mood, resolved, for an outbox item a client will show.
 * @returns {string|null}
 */
export function moodForItem(name, { now = Date.now() } = {}) {
  if (!name) return null;
  return resolveMood(name, moodVocabulary({ now }))?.name ?? null;
}

export function __setStateFileForTest(file) {
  _paths.file = file;
  _state = undefined;
}
