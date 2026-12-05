// Three faults from one evening (2026-12-05), each seen live:
//   1. Three set_mood calls in one reply ran at once. Each read the old mood
//      before any had saved, so the last (hearts) thought it was already
//      showing and stayed silent: the face stuck on the second, and every later
//      hearts looked like "no change". Mood changes now run one at a time.
//   2. Replies opened with [mad], [hearts]… instead of [mood:mad]: the bracket
//      posted as text and the face never moved. A leading [name] for a mood the
//      face has now counts, on every path (finished text and the live stream).
//   3. A whole answer written in a round that also filed memories never reached
//      the Discord DM: only the last round's text was posted. Each round's text
//      now goes out when the round ends, cleaned like any reply.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

const clients = await import('../src/avatar/avatar-clients.js');
const state = await import('../src/avatar/avatar-state.js');
const { takeLeadingMoodShorthand, createMoodShorthandGuard } = await import('../src/avatar/mood-tag.js');
const { postRoundText } = await import('../src/discord/discord-gateway.js');

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-mood-burst-'));
let n = 0;
const BUDDY = { moods: ['neutral', 'happy', { name: 'hearts', label: 'loving' }, 'sad', 'mad'], resting: 'neutral' };
beforeEach(async () => {
  n++;
  clients.__setClientsFileForTest(path.join(tmp, `clients-${n}.json`));
  state.__setStateFileForTest(path.join(tmp, `state-${n}.json`));
  await clients.registerClient('desk-buddy', BUDDY);
});
const heard = () => {
  const moods = [];
  const on = (e) => moods.push(e.mood);
  state.avatarEvents.on('mood', on);
  return { moods, off: () => state.avatarEvents.off('mood', on) };
};

// ── 1. the burst ────────────────────────────────────────────────────

test('three moods at once reach the face in order, and the last one sticks', async () => {
  await state.setMood('hearts');
  const h = heard();
  try {
    const r = await Promise.all([state.setMood('mad'), state.setMood('sad'), state.setMood('hearts')]);
    assert.deepEqual(r.map(x => x.ok), [true, true, true]);
    assert.deepEqual(h.moods, ['mad', 'sad', 'hearts'], 'hearts is announced, not swallowed as "no change"');
    assert.equal((await state.getMoodState()).mood, 'hearts');
    await state.setMood('hearts');
    assert.deepEqual(h.moods, ['mad', 'sad', 'hearts'], 'the same mood again only restarts the hold');
  } finally { h.off(); }
});

// ── 2. the [name] shorthand ─────────────────────────────────────────

test('a reply opening with known [name] tags sets the mood and loses the tags', () => {
  const known = ['neutral', 'hearts', 'loving', 'mad', 'sad'];
  assert.deepEqual(takeLeadingMoodShorthand('[hearts]\n\nCaught. You said it.', known), { text: 'Caught. You said it.', mood: 'hearts' });
  assert.deepEqual(takeLeadingMoodShorthand('[mad] [sad] [hearts] Just ran the gauntlet.', known), { text: 'Just ran the gauntlet.', mood: 'hearts' });
  assert.equal(takeLeadingMoodShorthand('[22:29] Mon, Tue, Wed.', known).mood, null, 'a timestamp is not a mood');
  assert.equal(takeLeadingMoodShorthand('[pass]', known).mood, null, 'a control tag is not a mood');
  assert.equal(takeLeadingMoodShorthand('Hands on hips [mad]', known).mood, null, 'only at the very start');
  assert.equal(takeLeadingMoodShorthand('[sparkle] hi', known).mood, null, 'only moods the face has');
});

test('takeReplyMood: the shorthand changes the face like the full tag', async () => {
  await state.setMood('neutral');
  const h = heard();
  try {
    assert.equal(state.takeReplyMood('[mad]\n\nHands on hips.', { surface: 'discord' }), 'Hands on hips.');
    for (let i = 0; i < 20 && !h.moods.length; i++) await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(h.moods, ['mad']);
    assert.equal(state.takeReplyMood('[22:29] Mon, Tue.', { surface: 'discord' }), '[22:29] Mon, Tue.', 'other brackets stay text');
  } finally { h.off(); }
});

test('the live stream drops a leading [name] split across deltas, and leaves anything else alone', () => {
  const run = (deltas, known = ['hearts', 'mad']) => {
    const tags = [];
    const g = createMoodShorthandGuard({ known, onTag: (t) => tags.push(t) });
    const out = deltas.map(d => g.push(d)).join('') + g.end();
    return { out, tags };
  };
  assert.deepEqual(run(['[he', 'arts]', '\n\nCaught', ' you.']), { out: 'Caught you.', tags: ['hearts'] });
  assert.deepEqual(run(['[mad] [hearts] ok']), { out: 'ok', tags: ['mad', 'hearts'] });
  assert.deepEqual(run(['[22', ':29] hi']), { out: '[22:29] hi', tags: [] });
  assert.deepEqual(run(['hi [mad]']), { out: 'hi [mad]', tags: [] });
  assert.deepEqual(run(['[he']), { out: '[he', tags: [] }, 'an unfinished bracket at the end is still shown');
});

// ── 3. a tool round's text reaches the room ─────────────────────────

test('pipeline: the text written with a tool round is cleaned and posted to the room', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    sent.push({ url: String(url), body: JSON.parse(opts?.body ?? '{}') });
    return new Response(JSON.stringify({ id: '1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const args = { audienceTag: 'ward-private', apiMessages: [], conn: {}, settings: { hippocampusEnabled: false }, channelId: '42', locationKey: 'discord:dm:42' };
    await postRoundText({ config: { token: 't' } }, { ...args, content: '[22:29] [hearts] Mon, Tue, Wed, nine to twelve. Got it.' });
    await postRoundText({ config: { token: 't' } }, { ...args, content: null });
    await postRoundText({ config: { token: 't' } }, { ...args, content: '[pass]' });
    assert.equal(sent.length, 1, 'only the round that said something posts');
    assert.match(sent[0].url, /\/channels\/42\/messages$/);
    assert.equal(sent[0].body.content, 'Mon, Tue, Wed, nine to twelve. Got it.', 'timestamp and mood tag off');
  } finally { globalThis.fetch = realFetch; }
});
