/**
 * avatar-feed.js — the live feed an avatar app follows (docs/avatar-build-spec.md §3).
 *
 * What the Familiar is doing, as plain facts for a face: its mood (its own
 * choice, avatar-state.js), whether a turn with my human is running, whether
 * it's my human's quiet hours with nothing going on, new messages for my
 * human, and each reply to my human as it lands. Code reports these; nothing
 * here decides anything for the Familiar.
 *
 * Only turns facing my human count as busy: a Discord turn in a villager DM or
 * a group room shows nothing, so an app on my human's desk never says when
 * someone else is talking to the Familiar.
 *
 * Listeners on the mood and outbox events exist only while some app is
 * connected; the quiet-hours check runs once a minute only then.
 */

import { EventEmitter } from 'node:events';
import { readSettingsSync } from '../../settings-store.js';
import { quietConfigFromSettings, isQuietNow } from '../schedule/active-hours.js';
import { getLastUserActivity } from '../sessions/last-activity.js';
import { outboxEvents, listOutbox } from '../safety/outbox.js';
import { avatarEvents, getMoodState } from './avatar-state.js';
import { moodVocabulary } from './avatar-clients.js';

/** Quiet hours turn sleepy only after this long without a turn. */
export const SLEEPY_AFTER_MS = 30 * 60 * 1000;
export const PING_MS = 25_000;
const SLEEPY_CHECK_MS = 60_000;

const _busy = new Map();      // turnId → { surface, since }
let _lastTurnAt = 0;          // ms: the last ward-facing turn started or ended
const _feed = new EventEmitter();
_feed.setMaxListeners(50);

const iso = (ms) => new Date(ms).toISOString();

/** Does this turn face my human? */
export function isWardFacing({ surface, audienceTag } = {}) {
  if (surface === 'discord') return audienceTag === 'ward-private';
  return true;   // web, voice, the bridge: my human's own app
}

export function markTurnBusy({ turnId, surface = null, audienceTag = null, now = Date.now() } = {}) {
  if (!turnId || !isWardFacing({ surface, audienceTag })) return;
  const wasBusy = _busy.size > 0;
  _busy.set(turnId, { surface, since: iso(now) });
  _lastTurnAt = now;
  if (!wasBusy) _feed.emit('event', 'busy', { surface, since: iso(now) });
}

export function markTurnIdle({ turnId, now = Date.now() } = {}) {
  if (!_busy.has(turnId)) return;
  _busy.delete(turnId);
  _lastTurnAt = now;
  if (_busy.size === 0) _feed.emit('event', 'idle', { at: iso(now) });
}

/** The turn recorder's hook: 'busy' on begin, 'idle' when it ends. Never throws. */
export function noteTurnActivity(type, info = {}) {
  try {
    if (type === 'busy') markTurnBusy(info);
    else if (type === 'idle') markTurnIdle(info);
  } catch (err) { console.warn('[avatar] couldn\'t note turn activity:', err?.message ?? err); }
}

/**
 * What I just said to my human, so a face on their desk can say it too. Only a
 * reply to my human themselves: never a Discord room someone else is in, and
 * never a reply to someone else typing (a listed speaker in the web chat, the
 * Claude Code bridge). Never throws.
 */
export function noteReply({ text, surface = null, audienceTag = null, speaker = null, turnId = null, now = Date.now() } = {}) {
  try {
    const said = typeof text === 'string' ? text.trim() : '';
    if (!said || speaker || !isWardFacing({ surface, audienceTag })) return;
    _feed.emit('event', 'reply', { turnId, text: said, surface, at: iso(now) });
  } catch (err) { console.warn('[avatar] couldn\'t note a reply:', err?.message ?? err); }
}

export function currentBusy() {
  const first = _busy.values().next();
  return first.done ? null : { ...first.value };
}

/** Pure: quiet hours, no turn running, and nothing for a while. */
export function computeSleepy({ quiet, busy, lastActivityMs = 0, now = Date.now() }) {
  return !!quiet && !busy && now - (lastActivityMs || 0) >= SLEEPY_AFTER_MS;
}

export async function sleepyNow({ now = Date.now(), settings = readSettingsSync() } = {}) {
  const last = await getLastUserActivity().catch(() => null);
  return computeSleepy({
    quiet: isQuietNow(quietConfigFromSettings(settings), now),
    busy: _busy.size > 0,
    lastActivityMs: Math.max(_lastTurnAt, last?.ms ?? 0),
    now,
  });
}

const outboxItemForFeed = (item) => ({
  id: item.id, kind: item.kind, title: item.title, body: item.body,
  mood: typeof item.mood === 'string' ? item.mood : null, ts: item.ts,
});

/** What a client gets first, and what GET /api/avatar/state returns. */
export async function feedSnapshot({ now = Date.now(), settings = readSettingsSync(), tomesDir } = {}) {
  const [mood, sleepy, pending] = await Promise.all([
    getMoodState({ now, settings }).catch(() => null),
    sleepyNow({ now, settings }).catch(() => false),
    listOutbox({ pendingOnly: true, limit: 50, ...(tomesDir ? { tomesDir } : {}) }).catch(() => []),
  ]);
  return { mood, vocabulary: moodVocabulary({ now }), busy: currentBusy(), sleepy, unread: pending.length };
}

// ── subscriptions ───────────────────────────────────────────────────

let _subscribers = 0;
let _sleepy = null;
let _timer = null;
const onMood = (e) => _feed.emit('event', 'mood', { mood: e.mood, label: e.label, source: e.source, at: e.at });
const onOutbox = (item) => _feed.emit('event', 'outbox', outboxItemForFeed(item));
async function checkSleepy() {
  try {
    const now = await sleepyNow();
    if (_sleepy !== null && now !== _sleepy) _feed.emit('event', 'sleepy', { sleepy: now });
    _sleepy = now;
  } catch (err) { console.warn('[avatar] quiet-hours check failed:', err?.message ?? err); }
}

/**
 * listener(event, data) for every feed event. Returns the unsubscribe.
 * The first subscriber wires the sources; the last one unwires them.
 */
export function subscribeFeed(listener) {
  const wrapped = (event, data) => { try { listener(event, data); } catch { /* one broken client never stops the others */ } };
  _feed.on('event', wrapped);
  if (_subscribers++ === 0) {
    avatarEvents.on('mood', onMood);
    outboxEvents.on('enqueued', onOutbox);
    _sleepy = null;
    checkSleepy();
    _timer = setInterval(checkSleepy, SLEEPY_CHECK_MS);
    _timer.unref?.();
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    _feed.off('event', wrapped);
    if (--_subscribers === 0) {
      avatarEvents.off('mood', onMood);
      outboxEvents.off('enqueued', onOutbox);
      clearInterval(_timer);
      _timer = null;
    }
  };
}

export function __resetFeedForTest() {
  _busy.clear();
  _lastTurnAt = 0;
}
