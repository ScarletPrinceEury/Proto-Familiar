// May a note that says something about somebody else be opened, and to whom?
// (src/village/others-business.js), and the two passes that ask: going through
// older private notes, and the second look at what was opened on its first lines
// alone (src/memory/content-regate.js). A name by itself locks nothing; somebody's
// own business stays, and what they said about themselves in the Village goes first.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';

import { audienceForOthers, readOthers, peopleInNote } from '../src/village/others-business.js';
import {
  buildRetagPrompt, parseRetagDecision, readDecisions, selectBatch, runOneRetagTick, runOneRereadTick, batchAfter,
  keepFactPrivate, readReviewedIds, readDisclosureNotices, __setDisclosureFileForTest, BATCH_CHARS, NOTE_MAX_CHARS,
} from '../src/memory/content-regate.js';

const SHARED = 'ward-content-gated', OURS = 'ward-private';
const registry = {
  categories: [
    { id: 'friends', name: 'Friends', grants: { topics: { general: 'sensitive', medical: 'sensitive' }, memories: 'read' } },
    { id: 'family', name: 'Family', grants: { topics: { general: 'open' } } },
  ],
  villagers: [
    { id: 'v-sam', name: 'Sam', nicknames: ['Moth', 'S'] },
    { id: 'v-rowan', name: 'Rowan', remember: { health_info: false, whereabouts: 'ask', views: true } },
    { id: 'v-kit', name: 'Kit', disclosure: { health_info: 'friends', whereabouts: OURS } },
    { id: 'v-r1', name: 'Robin', nicknames: ['Ro'] }, { id: 'v-r2', name: 'Roan', nicknames: ['Ro'] },
  ],
};
const to = (others, about) => audienceForOthers(readOthers(others), { about, registry, userName: 'Alex', charName: 'Moss' });

test('a name alone locks nothing; their own business does', () => {
  assert.equal(to(undefined), SHARED);
  assert.equal(to([{ who: 'Sam', kind: 'basics', private: false }]), SHARED);
  assert.equal(to([{ who: 'Moth', kind: 'health_info', private: true }]), OURS);
  assert.equal(to([{ who: 'Sam', kind: 'basics', private: false }, { who: 'Rowan', kind: 'relationships', private: true }]), OURS);
  assert.equal(to([{ who: 'Juno', kind: 'basics', private: false }]), SHARED, 'not in the Village');
  assert.equal(to([{ who: 'Juno', kind: 'basics', private: true }]), OURS);
});

test('no clear answer counts as theirs', () => {
  for (const o of [{ who: 'Sam' }, { who: 'Sam', kind: 'basics', private: 'no idea' }, { who: 'Juno', private: null }]) {
    assert.equal(to([o]), OURS, JSON.stringify(o));
  }
  assert.equal(to([{ who: 'Ro', private: true }]), OURS, 'a name two people go by');
  assert.equal(to([{ who: 'Ro', kind: 'basics', private: false }]), SHARED);
});

test('neither my human nor I count as somebody else', () => {
  assert.equal(to([{ who: 'Alex', kind: 'health_info', private: true }, { who: 'Moss', private: true }, { who: 'my human', private: true }]), SHARED);
});

test('what they said about themselves goes before what I think', () => {
  assert.equal(to([{ who: 'Rowan', kind: 'health_info', private: false }]), OURS, 'never');
  assert.equal(to([{ who: 'Rowan', kind: 'whereabouts', private: false }]), SHARED, '"ask" is about remembering');
  assert.equal(to([{ who: 'Rowan', kind: 'views', private: true }]), OURS, '"free" is about remembering too');
  assert.equal(to([{ who: 'Kit', kind: 'health_info', private: true }]), 'friends', 'the circle they picked');
  assert.equal(to([{ who: 'Kit', kind: 'whereabouts', private: false }]), OURS);
  assert.equal(to([{ who: 'Kit', kind: 'health_info', private: true }, { who: 'Sam', kind: 'basics', private: true }]), OURS, 'the narrowest wins');
  assert.equal(to([{ who: 'Rowan', kind: 'made_up', private: false }]), OURS, 'no usable kind: every "never" counts');
});

test('saved as being about somebody, and I say nothing about them: it stays', () => {
  assert.equal(to([], ['v-sam']), OURS);
  assert.equal(to([{ who: 'Moth', kind: 'basics', private: false }], ['v-sam']), SHARED);
  assert.equal(to([], ['Biscuit']), SHARED, 'a name nobody in the Village has: a cat, or a place');
});

test('the names in a note, with what they said no to', () => {
  assert.equal(peopleInNote('Rowan and Moth came by, Kit was ill. S.', registry), 'Sam, Rowan (never: health_info), Kit (never: whereabouts)');
  assert.equal(peopleInNote('Samovar talk in Robinson park.', registry), '');
});

// ── going through older notes ──────────────────────────────────────

let file, state, updates, asked;
let n = 0;
beforeEach(async () => {
  file = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-others-')), `notices-${++n}.json`);
  __setDisclosureFileForTest(file);
  updates = []; asked = [];
  let reviewed = new Set(), notices = [], reread = null;
  state = {
    readReviewed: async () => new Set(reviewed), writeReviewed: async (s) => { reviewed = new Set(s); },
    readNotices: async () => notices.slice(), writeNotices: async (l) => { notices = l.slice(); },
    readReread: async () => reread, writeReread: async (l) => { reread = l.slice(); },
  };
});
const updateMemory = async (u) => { updates.push(u); return { ok: true }; };
const says = (answer) => async (messages) => { asked.push(messages[0].content); return typeof answer === 'string' ? answer : JSON.stringify(answer); };
const look = (items, answer, over = {}) => {
  const { readReread: _r, writeReread: _w, ...io } = state;
  return runOneRetagTick({ getCandidates: async () => ({ ok: true, items }), getRegistry: async () => registry, callLLM: says(answer), updateMemory, names: { userName: 'Alex', charName: 'Moss' }, ...io, ...over });
};

test('I get whole notes, who each is about, and who is named in it', async () => {
  const long = `Tea with Rowan. ${'And then we talked. '.repeat(80)}And the last line.`;
  await look([{ id: 'tea-x7', content: long, about: ['v-sam', 'Biscuit'] }, { id: 'hum-k2', content: 'Hums a lot.', unsure_who: true }], []);
  assert.match(asked[0], /I wasn't sure who it's about when I saved it\n {3}Hums a lot\./);
  assert.ok(asked[0].includes(long), 'every word of it');
  assert.match(asked[0], /I saved it as being about: Sam, Biscuit\n {3}Names in it: Rowan \(never: health_info\)\n {3}Tea with Rowan/);
});

test('a batch closes when it is full; a long note goes alone, a huge one not at all', () => {
  const note = (id, size) => ({ id, content: 'x'.repeat(size) });
  const pick = (...list) => selectBatch(list, null).map((c) => c.id);
  assert.deepEqual(pick(note('a', 10), note('b', BATCH_CHARS - 10), note('c', 1)), ['a', 'b']);
  assert.deepEqual(pick(note('big', BATCH_CHARS + 5), note('b', 10)), ['big']);
  assert.deepEqual(pick(note('huge', NOTE_MAX_CHARS + 1), note('b', 10)), ['b']);
});

test('PIPELINE: opened by topic, to one circle, or not at all', async () => {
  const items = ['Tea with Sam.', 'Sam lost their job.', 'Kit has a cold.', 'Rowan has a cold.', 'Likes rain.'].map((content, i) => ({ id: `n${i}`, content, content_tag: 'general:sensitive' }));
  const r = await look(items, [
    { id: 'n0', decision: 'open', content_tag: 'general:open', others: [{ who: 'Sam', kind: 'basics', private: false }] },
    { id: 'n1', decision: 'open', others: [{ who: 'Sam', kind: 'basics', private: true }] },
    { id: 'n2', decision: 'open', others: [{ who: 'Kit', kind: 'health_info', private: true }] },
    { id: 'n3', decision: 'open', others: [{ who: 'Rowan', kind: 'health_info', private: false }] },
    { id: 'n4', decision: 'open' },
  ]);
  assert.deepEqual([r.opened, r.kept], [3, 2]);
  assert.deepEqual(updates, [{ id: 'n0', audience: SHARED, contentTag: 'general:open' }, { id: 'n2', audience: 'friends' }, { id: 'n4', audience: SHARED }]);
  assert.deepEqual((await state.readNotices()).map((x) => x.id), ['n0', 'n2', 'n4']);
  assert.equal((await state.readReviewed()).size, 5);
});

test('no Village, or no answer I can read: nothing is judged, and it comes up again', async () => {
  const items = [{ id: 'n1', content: 'Tea with Sam.' }];
  assert.equal((await look(items, [], { getRegistry: async () => { throw new Error('gone'); } })).reason, 'village_unavailable');
  assert.equal(asked.length, 0);
  assert.equal((await look(items, '[{"id": "n1", "decision": "op')).reason, 'no_answer');
  assert.deepEqual([(await state.readReviewed()).size, updates.length], [0, 0]);
});

test('the store is asked for notes I have not judged yet', async () => {
  await state.writeReviewed(new Set(['old-1', 'old-2']));
  let got;
  await look([], [], { getCandidates: async (a) => { got = a; return { items: [] }; } });
  assert.deepEqual(got, { judged: ['old-1', 'old-2'] });
  assert.equal((await look([], [], { getCandidates: async () => ({ ok: false, error: 'down', items: [] }) })).reason, 'candidates_failed');
});

test('what my human puts back is settled for good, also while I am thinking', async () => {
  const tick = runOneRetagTick({
    getCandidates: async () => ({ items: [{ id: 'n1', content: 'Likes rain.' }] }), getRegistry: async () => registry, updateMemory,
    callLLM: async () => { await keepFactPrivate('open-from-the-start', { updateMemory }); return '[{"id":"n1","decision":"keep"}]'; },
  });
  assert.equal((await tick).kept, 1);
  assert.deepEqual([...await readReviewedIds()].sort(), ['n1', 'open-from-the-start']);
  await fsp.writeFile(`${file}.reviewed`, '{ broken');
  await assert.rejects(readReviewedIds(), 'a list I can\'t read isn\'t an empty one');
});

test('others in my answer, read; anything odd left out', () => {
  assert.deepEqual(parseRetagDecision('[{"id":"a","decision":"open","others":[{"who":" Sam ","kind":"x","private":false},"Rowan",{"kind":"basics"}]}]', ['a']).get('a'),
    { decision: 'open', contentTag: null, others: [{ who: 'Sam', kind: null, theirs: false }] });
  assert.deepEqual([readDecisions('nope'), readDecisions('[]'), readDecisions('{"a":1}')], [null, [], null]);
  assert.match(buildRetagPrompt({ candidates: [{ id: 'a', content: 'x' }] }), /"others": \[\{"who"/);
});

// ── the second look ────────────────────────────────────────────────

const LONG = 'A long one. '.repeat(60);
const OPEN = [{ id: 'keep-me', content: LONG, content_tag: 'general:open' }, { id: 'shut-me', content: LONG, content_tag: 'general:open' },
  { id: 'retag-me', content: LONG, content_tag: 'general:open' }, { id: 'week', content: 'Short week.', many_things: true }, { id: 'open-anyway', content: LONG }];
async function again(answer, over = {}) {
  let store = over.store ?? OPEN;
  return runOneRereadTick({ getOpened: async () => ({ ok: true, items: store }), getRegistry: async () => registry, callLLM: says(answer), updateMemory, ...state, ...over });
}
const opened = async () => {
  await state.writeReviewed(new Set(['keep-me', 'shut-me', 'retag-me', 'week']));
  await state.writeNotices(['shut-me', 'retag-me', 'week', 'other'].map((id) => ({ id, topic: 'general:open' })));
};

test('PIPELINE: what I opened on its first lines gets one more look, whole', async () => {
  await opened();
  const r = await again([{ id: 'keep-me', decision: 'open' }, { id: 'retag-me', decision: 'open', content_tag: 'medical:sensitive' }, { id: 'open-anyway', decision: 'keep' }]);
  assert.deepEqual([r.reason, r.looked, r.closed, r.left], ['reread', 4, 2, 0]);
  assert.deepEqual(updates, [{ id: 'week', audience: OURS }, { id: 'shut-me', audience: OURS }, { id: 'retag-me', contentTag: 'medical:sensitive' }]);
  assert.deepEqual(await state.readNotices(), [{ id: 'retag-me', topic: 'medical:sensitive' }, { id: 'other', topic: 'general:open' }]);
  assert.ok(!asked[0].includes('id=week') && !asked[0].includes('id=open-anyway'), "a summary isn't a question, and what was open from the start isn't mine to redo");
  assert.equal((await again([])).reason, 'done');
  assert.equal(asked.length, 1, 'once');
});

test('nothing changes when the answer, the Village or the store is missing', async () => {
  await opened();
  const single = { store: OPEN.filter((x) => x.id !== 'week') };
  assert.equal((await again([], { ...single, getOpened: async () => ({ ok: false, items: [] }) })).reason, 'store_unavailable');
  assert.equal(await state.readReread(), null, 'not worked out yet, so not "nothing to do"');
  assert.equal((await again('hmm', single)).reason, 'no_answer');
  assert.equal((await again([], { ...single, callLLM: async () => { throw new Error('down'); } })).reason, 'llm_failed');
  assert.equal((await again([], { ...single, getRegistry: async () => null })).reason, 'village_unavailable');
  assert.deepEqual([updates.length, (await state.readReread()).length], [0, 3]);
  const failed = await again([], { ...single, updateMemory: async () => ({ ok: false, error: 'busy' }) });
  assert.deepEqual([failed.closed, failed.left, failed.errors.length], [0, 3, 3]);
  assert.equal((await again([], single)).closed, 3);
});

test('an answer that never reads: smaller batches, then that one note stays private', async () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((m) => Object.values(batchAfter(m))),
    [[12, false], [6, false], [3, false], [1, false], [1, false], [1, false], [1, true]]);
  assert.equal((await look([{ id: 'n1', content: 'Likes rain.' }], 'hmm', { giveUp: true })).kept, 1);
  await opened();
  assert.equal((await again('hmm', { giveUp: true, batchSize: 1, store: OPEN.slice(0, 2) })).closed, 1);
});

test('put back by my human while I was reading: left alone', async () => {
  await opened();
  let store = OPEN;
  await again(null, { getOpened: async () => ({ ok: true, items: store }), callLLM: async () => {
    store = OPEN.filter((x) => x.id !== 'retag-me');
    return JSON.stringify(['keep-me', 'shut-me', 'retag-me'].map((id) => ({ id, decision: 'open', content_tag: 'medical:sensitive' })));
  } });
  assert.ok(!updates.some((u) => u.id === 'retag-me'));
  assert.ok((await readDisclosureNotices()).length === 0);
});

test('PIPELINE: the loop, wired up: the second look first, then the notes I have not judged', async () => {
  const { __setPhylacteryClientForTest, __setUnruhClientForTest } = await import('../thalamus.js');
  const { runContentRegateTick } = await import('../src/memory/content-regate-loop.js');
  const db = new Map([['long', { id: 'long', content: LONG, audience: SHARED }], ['fresh', { id: 'fresh', content: 'Tea with Sam.', audience: OURS }]]);
  const calls = [];
  const empty = { callTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }) };
  __setUnruhClientForTest(empty);
  __setPhylacteryClientForTest({ callTool: async ({ name, arguments: a }) => {
    let out = { ok: true, items: [], results: [] };
    if (name === 'memory_list_content_gate_candidates') {
      calls.push(a);
      out = { items: [...db.values()].filter((m) => (a.opened_over ? m.audience === SHARED && m.content.length > a.opened_over : m.audience === OURS && !(a.exclude ?? []).includes(m.id))) };
    } else if (name === 'memory_update_by_id') { db.get(a.id).audience = a.audience; calls.push(name); }
    return { content: [{ type: 'text', text: JSON.stringify(out) }] };
  } });
  const real = globalThis.fetch;
  const prompts = [];
  let answer;
  globalThis.fetch = async (_url, init) => {
    prompts.push(JSON.parse(init.body).messages.map((m) => m.content).join('\n'));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await state.writeReviewed(new Set(['long']));
    const settings = { contentRegateEnabled: true, userName: 'Alex', charName: 'Moss', primaryConnectionId: 'main', connections: [{ id: 'main', provider: 'nanogpt', apiKey: 'sk-test', model: 'm' }] };
    const tick = () => runContentRegateTick({ settings, over: { getRegistry: async () => registry, ...state } });
    answer = [{ id: 'long', decision: 'keep' }];
    assert.deepEqual([(await tick()).reason, db.get('long').audience], ['reread', OURS]);
    answer = [{ id: 'fresh', decision: 'open', others: [{ who: 'Sam', kind: 'basics', private: false }] }];
    const second = await tick();
    assert.deepEqual([second.reason, second.opened, db.get('fresh').audience], ['reviewed', 1, SHARED]);
    assert.ok(prompts[0].includes(LONG.trim()) && prompts[1].includes('Tea with Sam.'));
    assert.deepEqual(calls.filter((c) => c.exclude), [{ limit: 40, exclude: ['long'] }]);
    assert.equal((await runContentRegateTick({ settings: { ...settings, contentRegateEnabled: false } })).reason, 'disabled');
    for (let i = 0; i < 14; i++) db.set(`more-${i}`, { id: `more-${i}`, content: 'Likes rain.', audience: OURS });
    answer = 'hmm';
    const sizes = [];
    for (let i = 0; i < 3; i++) { assert.equal((await tick()).reason, 'no_answer'); sizes.push(prompts.at(-1).match(/id=more-/g).length); }
    assert.deepEqual(sizes, [12, 6, 3]);
  } finally { globalThis.fetch = real; __setPhylacteryClientForTest(null); __setUnruhClientForTest(null); }
});
