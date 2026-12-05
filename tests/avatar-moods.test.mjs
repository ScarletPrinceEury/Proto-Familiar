// Avatar piping, pass 1: the Familiar's own mood (docs/avatar-build-spec.md).
//
// The Familiar can change the face an avatar app shows: a [mood:name] tag on a
// reply, or set_mood. The tag must never reach a person, a store or TTS, the
// mood names are a closed list from the registered apps, and nothing here may
// break a reply. These pin the tag handling, the registry, the state, the
// recorder seam every surface stores through, the stream as the server forwards
// it, and the tool.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';

const { takeMoodTag, createMoodStreamGuard, chainStreamGuards, normalizeMoodName } = await import('../src/avatar/mood-tag.js');
const clients = await import('../src/avatar/avatar-clients.js');
const state = await import('../src/avatar/avatar-state.js');
const { createTurnRecorder } = await import('../src/sessions/turn-record.js');
const { createDsmlStreamGuard, guardStreamEvent } = await import('../src/util/text-tool-calls.js');
const { parseReachoutDecision } = await import('../src/warmth/reachout.js');
const { speakableText } = await import('../src/voice/voice-speech.js');
const { BUILTIN_TOOLS, executeToolCall, composeActiveTools, composeDiscordTools } = await import('../cerebellum.js');
const { TOOL_MODULES } = await import('../tool-surfacing.js');

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-avatar-'));
let n = 0;
beforeEach(() => {
  n++;
  clients.__setClientsFileForTest(path.join(tmp, `clients-${n}.json`));
  state.__setStateFileForTest(path.join(tmp, `state-${n}.json`));
  delete process.env.PROTO_FAMILIAR_AVATAR_DISABLED;
});

const BUDDY = { name: 'Desk buddy', moods: [{ name: 'neutral', label: 'calm' }, { name: 'happy' }, { name: 'sparkle', label: 'sparkly-eyed' }, { name: 'sad' }], resting: 'neutral' };
const ON = { avatarEnabled: true };
const settle = () => new Promise(r => setTimeout(r, 30));

// ── the tag ─────────────────────────────────────────────────────────

test('takeMoodTag: a leading tag goes, and takes the space after it', () => {
  assert.deepEqual(takeMoodTag('[mood:sparkle] hi there'), { text: 'hi there', mood: 'sparkle' });
  assert.deepEqual(takeMoodTag('[Mood: Happy]hello'), { text: 'hello', mood: 'happy' });
});

test('takeMoodTag: mid-line and end-of-line tags leave no double or trailing space', () => {
  assert.equal(takeMoodTag("I'm glad [mood:happy] you came").text, "I'm glad you came");
  assert.equal(takeMoodTag('All done. [mood:happy]').text, 'All done.');
  assert.equal(takeMoodTag('glad[mood:happy] you came').text, 'glad you came');
});

test('takeMoodTag: a tag alone on its line takes the line; CRLF too', () => {
  assert.equal(takeMoodTag('Hello\n[mood:sad]\nmore').text, 'Hello\nmore');
  assert.equal(takeMoodTag('Hello there.\n[mood:sad]').text, 'Hello there.');
  assert.equal(takeMoodTag('[mood:sad]\nHello').text, 'Hello');
  assert.equal(takeMoodTag('Hello\r\n[mood:sad]\r\nmore').text, 'Hello\r\nmore');
});

test('takeMoodTag: several tags all go and the last one wins', () => {
  assert.deepEqual(takeMoodTag('[mood:sad] oh no… wait, [mood:happy] it worked!'), { text: 'oh no… wait, it worked!', mood: 'happy' });
});

test('takeMoodTag: look-alikes and tags in code stay', () => {
  for (const s of ['[mood:]', '[mood: ]', '[moody] blues', 'no tags here', 'see `[mood:happy]` for the syntax',
                   '```\n[mood:happy] in a block\n```']) {
    assert.deepEqual(takeMoodTag(s), { text: s, mood: null }, s);
  }
  // Outside the code it still goes.
  assert.deepEqual(takeMoodTag('[mood:happy] I write `[mood:sad]` like this'), { text: 'I write `[mood:sad]` like this', mood: 'happy' });
  // An unknown name is still a tag: stripped (whether it's a face is checked later).
  assert.deepEqual(takeMoodTag('[mood:grumpy] hmph'), { text: 'hmph', mood: 'grumpy' });
});

test('normalizeMoodName folds case, spaces and underscores', () => {
  assert.equal(normalizeMoodName('  Sparkly Eyed '), 'sparkly-eyed');
  assert.equal(normalizeMoodName('very__sad'), 'very-sad');
});

// ── the stream guard ────────────────────────────────────────────────

const run = (deltas, opts = {}) => {
  const tags = [];
  const g = createMoodStreamGuard({ onTag: t => tags.push(t), ...opts });
  const out = deltas.map(d => g.push(d)).join('') + g.end();
  return { out, tags };
};

test('stream guard: a tag split across deltas never shows, and is reported', () => {
  const { out, tags } = run(['[mo', 'od:spa', 'rkle] hi', ' there']);
  assert.equal(out, 'hi there');
  assert.deepEqual(tags, ['sparkle']);
});

test('stream guard: a false start goes out as soon as it can\'t be a tag', () => {
  const g = createMoodStreamGuard();
  assert.equal(g.push('look at the [mo'), 'look at the ');
  assert.equal(g.push('n] ok'), '[mon] ok');
});

test('stream guard: a lone [ at the end waits for end()', () => {
  const g = createMoodStreamGuard();
  assert.equal(g.push('a list ['), 'a list ');
  assert.equal(g.end(), '[');
});

test('stream guard: mid-line tags leave single spaces; code is left alone', () => {
  assert.equal(run(["I'm glad ", '[mood:happy]', ' you came']).out, "I'm glad you came");
  const code = run(['```\n', '[mood:happy] x\n', '```\nok [mood:sad] fine']);
  assert.equal(code.out, '```\n[mood:happy] x\n```\nok fine');
  assert.deepEqual(code.tags, ['sad']);
  assert.equal(run(['use `', '[mood:x]', '` like so']).out, 'use `[mood:x]` like so');
});

test('chained after the DSML guard: both kinds of markup stay off the stream', () => {
  const g = chainStreamGuards(createDsmlStreamGuard(), createMoodStreamGuard());
  const out = ['[mood:happy] Sure', ' thing.'].map(d => g.push(d)).join('') + g.end();
  assert.equal(out, 'Sure thing.');
});

// ── avatar apps ─────────────────────────────────────────────────────

test('registration is checked in code', async () => {
  assert.match(clients.validateClient('Desk Buddy', BUDDY).error, /short slug/);
  assert.match(clients.validateClient('desk', { moods: [] }).error, /non-empty/);
  assert.match(clients.validateClient('desk', { moods: ['Happy'] }).error, /isn't a mood name/);
  assert.match(clients.validateClient('desk', { moods: ['happy', 'happy'] }).error, /twice/);
  assert.match(clients.validateClient('desk', { moods: ['happy'], resting: 'sad' }).error, /resting mood "sad"/);
  assert.match(clients.validateClient('desk', { moods: [{ name: 'happy', label: 'x'.repeat(41) }] }).error, /over 40/);
  assert.match(clients.validateClient('desk', { moods: Array.from({ length: 25 }, (_, i) => `m${i}`) }).error, /at most 24/);
  const ok = clients.validateClient('desk-buddy', BUDDY);
  assert.equal(ok.ok, true);
  assert.equal(ok.client.moods[1].label, 'happy', 'a missing label is the name');
});

test('the vocabulary is the active apps\' moods; an app unseen for 14 days drops out', async () => {
  const t0 = Date.parse('2026-12-05T12:00:00Z');
  await clients.registerClient('desk-buddy', BUDDY, { now: t0 });
  await clients.registerClient('phone', { moods: ['happy', 'sleepy'], resting: 'sleepy' }, { now: t0 });
  assert.deepEqual(clients.moodVocabulary({ now: t0 }).map(m => m.name), ['neutral', 'happy', 'sparkle', 'sad', 'sleepy']);
  assert.equal(clients.resolveMood('Sparkly Eyed', clients.moodVocabulary({ now: t0 }))?.name, 'sparkle', 'by label');
  assert.equal(clients.moodVocabulary({ now: t0 + 15 * 86_400_000 }).length, 0);
  // Survives a reload from disk.
  await clients.loadAvatarClients();
  assert.equal(clients.listClients().length, 2);
});

// ── the mood itself ─────────────────────────────────────────────────

test('setMood: closed vocabulary, plain reasons', async () => {
  assert.equal((await state.setMood('happy', { settings: ON })).reason, 'no-clients');
  await clients.registerClient('desk-buddy', BUDDY);
  assert.equal((await state.setMood('grumpy', { settings: ON })).reason, 'unknown');
  assert.equal((await state.setMood('happy', { settings: { avatarEnabled: false } })).reason, 'disabled');
  process.env.PROTO_FAMILIAR_AVATAR_DISABLED = '1';
  assert.equal((await state.setMood('happy', { settings: ON })).reason, 'disabled');
  delete process.env.PROTO_FAMILIAR_AVATAR_DISABLED;
  const r = await state.setMood('Sparkly Eyed', { settings: ON });
  assert.deepEqual(r, { ok: true, mood: 'sparkle', label: 'sparkly-eyed' });
});

test('a mood holds, then reads as resting after the hold', async () => {
  const t0 = Date.now();
  await clients.registerClient('desk-buddy', BUDDY, { now: t0 });
  const events = [];
  const on = (e) => events.push(e);
  state.avatarEvents.on('mood', on);
  await state.setMood('sad', { settings: ON, now: t0, surface: 'web' });
  state.avatarEvents.off('mood', on);
  assert.equal(events[0].mood, 'sad');
  const s4 = { avatarEnabled: true, avatarMoodHoldHours: 4 };
  assert.equal((await state.getMoodState({ now: t0 + 3.9 * 3_600_000, settings: s4 })).mood, 'sad');
  const later = await state.getMoodState({ now: t0 + 4.1 * 3_600_000, settings: s4 });
  assert.deepEqual([later.mood, later.label, later.resting], ['neutral', 'calm', true]);
});

test('the same mood again restarts the hold without a second event', async () => {
  const t0 = Date.now();
  await clients.registerClient('desk-buddy', BUDDY, { now: t0 });
  const events = [];
  const on = (e) => events.push(e.mood);
  state.avatarEvents.on('mood', on);
  try {
    await state.setMood('sad', { settings: ON, now: t0 });
    await state.setMood('sad', { settings: ON, now: t0 + 1000 });          // streamed, then stored
    await state.setMood('happy', { settings: ON, now: t0 + 2000 });
    await state.setMood('happy', { settings: ON, now: t0 + 5 * 3_600_000 }); // the hold had run out
  } finally { state.avatarEvents.off('mood', on); }
  assert.deepEqual(events, ['sad', 'happy', 'happy']);
  assert.equal((await state.getMoodState({ now: t0 + 5 * 3_600_000 + 1000, settings: ON })).mood, 'happy');
});

test('a corrupt mood file reads as resting', async () => {
  const file = path.join(tmp, 'corrupt.json');
  await fsp.writeFile(file, '{ not json');
  state.__setStateFileForTest(file);
  await clients.registerClient('desk-buddy', BUDDY);
  const st = await state.getMoodState({ settings: ON });
  assert.equal(st.mood, 'neutral');
  assert.equal(st.resting, true);
});

// ── every surface stores through the recorder ───────────────────────

test('the turn recorder never stores a tag, and sets the mood from it', async () => {
  const written = [];
  const moods = [];
  const rec = createTurnRecorder({
    envelope: { turnId: 't-1', userMessage: { id: 'u1', role: 'user', content: 'hi' }, replyMessageId: 'r1', location: { platform: 'web' } },
    write: async (msgs) => { written.push(...msgs); return { ok: true }; },
    onMood: (m, o) => moods.push([m, o.surface]),
  });
  await rec.begin();
  await rec.round({ round: 0, toolCalls: [{ id: 'c1', type: 'function', function: { name: 'recall', arguments: '{}' } }],
    results: [{ tool_call_id: 'c1', name: 'recall', content: 'nothing' }], content: '[mood:sad] Let me look—' });
  await rec.finish('[mood:happy] Found it!');
  const assistant = written.filter(m => m.role === 'assistant').map(m => m.content);
  assert.deepEqual(assistant, ['Let me look—', 'Found it!']);
  assert.deepEqual(moods, [['sad', 'web'], ['happy', 'web']]);
  assert.equal(written.find(m => m.role === 'user').content, 'hi', 'my human\'s words are never touched');
});

// ── the stream as the server forwards it (pipeline) ─────────────────

test('pipeline: a streamed reply with a tag — clean screen, clean log, mood set', async () => {
  await clients.registerClient('desk-buddy', BUDDY);
  // Provider SSE events, split awkwardly the way real streams are.
  const deltas = ['[mo', 'od:sparkle]', ' hi', ' there'];
  const events = deltas.map(d => ({ choices: [{ index: 0, delta: { content: d } }] }));
  // What server.js does per event: the same chain of guards and guardStreamEvent.
  const sent = [];
  const guard = chainStreamGuards(createDsmlStreamGuard(), createMoodStreamGuard({
    onTag: (name) => { const hit = clients.resolveMood(name, clients.moodVocabulary()); if (hit) { state.noteReplyMood(hit.name, { surface: 'web' }); sent.push({ _avatarMood: { mood: hit.name } }); } },
  }));
  let fullContent = '';
  for (const evt of events) {
    fullContent += evt.choices[0].delta.content;
    const fwd = guardStreamEvent(evt, `data: ${JSON.stringify(evt)}`, guard);
    if (fwd) sent.push(JSON.parse(fwd.slice(6)));
  }
  const tail = guard.end();
  if (tail) sent.push({ choices: [{ delta: { content: tail } }] });
  const shown = sent.map(e => e.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(shown, 'hi there');
  assert.equal(sent.filter(e => e._avatarMood).length, 1, 'one mood event');
  // The reply as stored, through the real recorder.
  const written = [];
  const rec = createTurnRecorder({
    envelope: { turnId: 't-2', userMessage: { id: 'u2', role: 'user', content: 'hey' }, replyMessageId: 'r2', location: { platform: 'web' } },
    write: async (msgs) => { written.push(...msgs); return { ok: true }; },
  });
  await rec.begin();
  await rec.finish(fullContent);
  assert.equal(written.at(-1).content, 'hi there');
  await settle();
  assert.equal((await state.getMoodState()).mood, 'sparkle');
});

// ── the other ways out ──────────────────────────────────────────────

test('a warm reach-out keeps its words clean and carries its mood', () => {
  const d = parseReachoutDecision(JSON.stringify({ action: 'reach_out', target: 'ward', message: '[mood:sparkle] I was thinking about you!' }));
  assert.equal(d.message, 'I was thinking about you!');
  assert.equal(d.mood, 'sparkle');
  const v = parseReachoutDecision(JSON.stringify({ action: 'reach_out', target: 'villager', villagerId: 'v1', message: '[mood:happy] hey!' }));
  assert.equal(v.message, 'hey!');
});

test('the voice never reads a tag', () => {
  assert.equal(speakableText('[mood:happy] Good morning!').text, 'Good morning!');
});

test('takeReplyMood: clean text out, mood set on the way', async () => {
  await clients.registerClient('desk-buddy', BUDDY);
  assert.equal(state.takeReplyMood('[mood:sad] oh.', { surface: 'discord' }), 'oh.');
  await settle();
  const st = await state.getMoodState();
  assert.deepEqual([st.mood, st.surface], ['sad', 'discord']);
  assert.equal(state.moodForItem('Sparkly Eyed'), 'sparkle');
  assert.equal(state.moodForItem('grumpy'), null);
});

// ── the tool ────────────────────────────────────────────────────────

test('set_mood is offered only while an app shows my face, and lists its faces', async () => {
  const names = () => composeActiveTools([], ON).map(t => t.function.name);
  assert.ok(!names().includes('set_mood'), 'no app, no tool');
  await clients.registerClient('desk-buddy', BUDDY);
  const tool = composeActiveTools([], ON).find(t => t.function.name === 'set_mood');
  assert.ok(tool, 'offered once an app registered');
  assert.match(tool.function.description, /^I use this to change my face on .+'s screen\. Faces I've got right now: neutral \(calm\), happy, sparkle \(sparkly-eyed\), sad\. I can also put \[mood:name\]/);
  assert.doesNotMatch(tool.function.description, /\{\{user\}\}/, 'macros resolved');
  assert.ok(!composeActiveTools([], { avatarEnabled: false }).some(t => t.function.name === 'set_mood'), 'off in Settings');
  assert.equal(TOOL_MODULES.set_mood, 'core');
  const villager = composeDiscordTools({ isVillager: true, grants: {}, settings: ON }).map(t => t.function.name);
  assert.ok(!villager.includes('set_mood'), 'never on a villager turn');
  assert.ok(BUILTIN_TOOLS.find(t => t.function.name === 'set_mood').function.description.startsWith('I use this'));
});

test('set_mood through the executor: plain facts back', async () => {
  const exec = (args) => executeToolCall('set_mood', JSON.stringify(args), {});
  assert.match(await exec({ mood: 'happy' }), /Nothing is showing my face right now/);
  await clients.registerClient('desk-buddy', BUDDY);
  assert.match(await exec({ mood: 'grumpy' }), /There's no 'grumpy' face\. The ones I've got: neutral, happy, sparkle, sad\./);
  assert.match(await exec({ mood: 'sparkle' }), /^ok: Face set to sparkly-eyed\./);
});
