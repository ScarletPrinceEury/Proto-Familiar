// Avatar piping, pass 2: the live feed (docs/avatar-build-spec.md §3–4).
//
// An avatar app follows what the Familiar is doing: its mood, whether a turn
// with my human is running, quiet hours, and new messages. These pin who
// counts as busy (never someone else's Discord turn), the quiet-hours rule,
// the outbox event and the seen record that never acknowledges, who a reply
// reaches the feed for (my human only), and a turn through the real recorder
// reaching a subscriber as busy → mood → reply → idle.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';

const feed = await import('../src/avatar/avatar-feed.js');
const clients = await import('../src/avatar/avatar-clients.js');
const state = await import('../src/avatar/avatar-state.js');
const { createTurnRecorder } = await import('../src/sessions/turn-record.js');
const { enqueueOutbox, markOutboxSeen, listOutbox } = await import('../src/safety/outbox.js');
const activeHours = await import('../src/schedule/active-hours.js');
const gauge = await import('../src/schedule/gauge-crisis.js');

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-avatar-feed-'));
let n = 0;
beforeEach(() => {
  n++;
  clients.__setClientsFileForTest(path.join(tmp, `clients-${n}.json`));
  state.__setStateFileForTest(path.join(tmp, `state-${n}.json`));
  feed.__resetFeedForTest();
});
const BUDDY = { moods: ['neutral', 'happy', { name: 'sparkle', label: 'sparkly-eyed' }], resting: 'neutral' };
const waitFor = async (pred, ms = 1000) => {
  for (let i = 0; i < ms / 10; i++) { if (pred()) return true; await new Promise(r => setTimeout(r, 10)); }
  return pred();
};
const collect = () => {
  const events = [];
  const off = feed.subscribeFeed((event, data) => events.push({ event, data }));
  return { events, off, names: () => events.map(e => e.event) };
};

// ── who counts as busy ──────────────────────────────────────────────

test('only turns facing my human count as busy', () => {
  assert.equal(feed.isWardFacing({ surface: 'web', audienceTag: 'ward-private' }), true);
  assert.equal(feed.isWardFacing({ surface: 'voice' }), true);
  assert.equal(feed.isWardFacing({ surface: 'discord', audienceTag: 'ward-private' }), true);
  assert.equal(feed.isWardFacing({ surface: 'discord', audienceTag: 'friends' }), false);
  assert.equal(feed.isWardFacing({ surface: 'discord', audienceTag: null }), false);
});

test('busy once for overlapping turns, idle after the last; a villager turn shows nothing', () => {
  const c = collect();
  try {
    feed.markTurnBusy({ turnId: 'v1', surface: 'discord', audienceTag: 'friends' });
    assert.deepEqual(c.names(), [], 'someone else talking to the Familiar shows nothing');
    feed.markTurnBusy({ turnId: 'a', surface: 'web' });
    feed.markTurnBusy({ turnId: 'b', surface: 'discord', audienceTag: 'ward-private' });
    assert.deepEqual(c.names(), ['busy']);
    assert.equal(feed.currentBusy().surface, 'web');
    feed.markTurnIdle({ turnId: 'a' });
    assert.deepEqual(c.names(), ['busy'], 'still busy with the other turn');
    feed.markTurnIdle({ turnId: 'b' });
    feed.markTurnIdle({ turnId: 'b' });
    feed.markTurnIdle({ turnId: 'v1' });
    assert.deepEqual(c.names(), ['busy', 'idle']);
    assert.equal(feed.currentBusy(), null);
  } finally { c.off(); }
});

// ── quiet hours ─────────────────────────────────────────────────────

test('sleepy = quiet hours, no turn running, and 30 minutes without one', () => {
  const now = Date.parse('2026-12-06T01:00:00Z');
  assert.equal(feed.computeSleepy({ quiet: true, busy: false, lastActivityMs: now - 31 * 60_000, now }), true);
  assert.equal(feed.computeSleepy({ quiet: true, busy: false, lastActivityMs: now - 29 * 60_000, now }), false);
  assert.equal(feed.computeSleepy({ quiet: true, busy: true, lastActivityMs: 0, now }), false);
  assert.equal(feed.computeSleepy({ quiet: false, busy: false, lastActivityMs: 0, now }), false);
});

test('quiet hours are read on my human\'s clock, through the one shared parser', () => {
  const cfg = activeHours.quietConfigFromSettings({ warmthQuietHoursStart: 23, warmthQuietHoursEnd: 8, wardTimeZone: 'Europe/Berlin' });
  // 23:30 UTC is 00:30 in Berlin (winter): quiet there.
  assert.equal(activeHours.isQuietNow(cfg, Date.parse('2026-12-05T23:30:00Z')), true);
  // 12:00 UTC is 13:00 in Berlin: not quiet.
  assert.equal(activeHours.isQuietNow(cfg, Date.parse('2026-12-05T12:00:00Z')), false);
  // start === end switches the window off.
  assert.equal(activeHours.isQuietNow({ quietStart: 5, quietEnd: 5, tz: null }, Date.now()), false);
  // The gauge escalation still reads the same function.
  assert.equal(gauge.quietConfigFromSettings, activeHours.quietConfigFromSettings);
});

// ── messages for my human ───────────────────────────────────────────

test('a new outbox item reaches the feed with its mood; a dedup doesn\'t', async () => {
  const tomesDir = await fsp.mkdtemp(path.join(tmp, 'outbox-'));
  const c = collect();
  try {
    await enqueueOutbox({ kind: 'reachout', originId: 'k1', title: 'a thought from me', body: 'hi!', meta: { mood: 'sparkle' }, tomesDir });
    await enqueueOutbox({ kind: 'reachout', originId: 'k1', title: 'a thought from me', body: 'hi!', tomesDir });
    await waitFor(() => c.names().includes('outbox'));
    await new Promise(r => setTimeout(r, 30));
    const items = c.events.filter(e => e.event === 'outbox');
    assert.equal(items.length, 1);
    assert.deepEqual({ kind: items[0].data.kind, body: items[0].data.body, mood: items[0].data.mood }, { kind: 'reachout', body: 'hi!', mood: 'sparkle' });
  } finally { c.off(); }
});

test('seen is recorded per surface and never acknowledges, triage included', async () => {
  const tomesDir = await fsp.mkdtemp(path.join(tmp, 'outbox-'));
  const { id } = await enqueueOutbox({ kind: 'triage', originId: 't1', title: 'checking in', body: 'are you ok?', tomesDir });
  assert.deepEqual(await markOutboxSeen({ id, surface: 'desk-buddy', at: '2026-12-05T10:00:00.000Z', tomesDir }), { ok: true, found: true });
  await markOutboxSeen({ id, surface: 'phone', at: '2026-12-05T10:05:00.000Z', tomesDir });
  const [item] = await listOutbox({ pendingOnly: true, tomesDir });
  assert.equal(item.id, id, 'still pending');
  assert.equal(item.acknowledged, false);
  assert.deepEqual(item.seenBy, { 'desk-buddy': '2026-12-05T10:00:00.000Z', phone: '2026-12-05T10:05:00.000Z' });
  assert.equal((await markOutboxSeen({ id: 'nope', surface: 'x', tomesDir })).found, false);
  assert.match((await markOutboxSeen({ id, surface: '', tomesDir })).error, /required/);
});

test('the snapshot counts unread messages and shows the mood', async () => {
  const tomesDir = await fsp.mkdtemp(path.join(tmp, 'outbox-'));
  await clients.registerClient('desk-buddy', BUDDY);
  await enqueueOutbox({ kind: 'reminder', originId: 'r1', title: 'water', tomesDir });
  await enqueueOutbox({ kind: 'reminder', originId: 'r2', title: 'meds', tomesDir });
  const snap = await feed.feedSnapshot({ tomesDir, settings: { avatarEnabled: true } });
  assert.equal(snap.unread, 2);
  assert.equal(snap.busy, null);
  assert.equal(snap.mood.mood, 'neutral');
  assert.deepEqual(snap.vocabulary.map(m => m.name), ['neutral', 'happy', 'sparkle']);
});

// ── a turn, through the real recorder (pipeline) ────────────────────

test('pipeline: a ward turn through the recorder reaches a subscriber as busy, mood, idle', async () => {
  await clients.registerClient('desk-buddy', BUDDY);
  const c = collect();
  try {
    const rec = createTurnRecorder({
      envelope: { turnId: 'turn-feed-1', userMessage: { id: 'u', role: 'user', content: 'hey' }, replyMessageId: 'r', location: { platform: 'web' } },
      meta: { audienceTag: 'ward-private' },
      write: async () => ({ ok: true }),
    });
    await rec.begin();
    assert.deepEqual(c.names(), ['busy']);
    assert.equal(c.events[0].data.surface, 'web');
    await rec.finish('[mood:sparkle] there you are!');
    await rec.settle();
    await waitFor(() => c.names().includes('mood'));
    const names = c.names();
    assert.deepEqual([...names].sort(), ['busy', 'idle', 'mood', 'reply']);
    assert.ok(names.indexOf('busy') < names.indexOf('reply'));
    assert.ok(names.indexOf('reply') < names.indexOf('idle'), 'the words land before the dots go');
    assert.deepEqual(c.events.find(e => e.event === 'mood').data.mood, 'sparkle');
    const reply = c.events.find(e => e.event === 'reply').data;
    assert.equal(reply.text, 'there you are!', 'the mood tag never reaches the feed');
    assert.equal(reply.surface, 'web');
    assert.equal(reply.turnId, 'turn-feed-1');
  } finally { c.off(); }
});

test('a villager turn through the recorder never shows as busy', async () => {
  const c = collect();
  try {
    const rec = createTurnRecorder({
      envelope: { turnId: 'turn-feed-2', userMessage: { id: 'u', role: 'user', content: 'yo' }, replyMessageId: 'r' },
      meta: { surface: 'discord', audienceTag: 'friends' },
      write: async () => ({ ok: true }),
    });
    await rec.begin();
    await rec.finish('hey!');
    await rec.settle();
    assert.deepEqual(c.names(), []);
  } finally { c.off(); }
});

test('a reply reaches the feed only when it was said to my human', () => {
  const c = collect();
  try {
    feed.noteReply({ text: 'hi you', surface: 'web', turnId: 't1' });
    feed.noteReply({ text: 'hey', surface: 'discord', audienceTag: 'ward-private', turnId: 't2' });
    feed.noteReply({ text: 'hey all', surface: 'discord', audienceTag: 'friends', turnId: 't3' });
    feed.noteReply({ text: 'hey', surface: 'discord', audienceTag: null, turnId: 't4' });
    feed.noteReply({ text: 'sure, Claude', surface: 'bridge', speaker: 'Claude Code', turnId: 't5' });
    feed.noteReply({ text: 'hi Sam', surface: 'web', speaker: 'Sam', turnId: 't6' });
    feed.noteReply({ text: '   ', surface: 'web', turnId: 't7' });
    assert.deepEqual(c.events.map(e => e.data.turnId), ['t1', 't2']);
    assert.equal(c.events[0].data.text, 'hi you');
  } finally { c.off(); }
});

test('pipeline: a reply to Claude Code over the bridge never reaches the feed', async () => {
  const c = collect();
  try {
    const rec = createTurnRecorder({
      envelope: { turnId: 'turn-feed-3', userMessage: { id: 'u', role: 'user', content: 'hello', speaker: 'Claude Code' }, replyMessageId: 'r', location: { platform: 'bridge' } },
      meta: { audienceTag: null },
      write: async () => ({ ok: true }),
    });
    await rec.begin();
    await rec.finish('hey Claude');
    await rec.settle();
    assert.ok(!c.names().includes('reply'));
  } finally { c.off(); }
});

test('the last unsubscribe unwires the sources', async () => {
  const before = state.avatarEvents.listenerCount('mood');
  const a = collect();
  const b = collect();
  assert.equal(state.avatarEvents.listenerCount('mood'), before + 1, 'wired once');
  a.off();
  assert.equal(state.avatarEvents.listenerCount('mood'), before + 1);
  b.off();
  b.off();
  assert.equal(state.avatarEvents.listenerCount('mood'), before);
});
