// The butler and something that's already there (butler step 3, 0.14.198): new words,
// ticking off, taking out. Exactly the one that was named or nothing, never neither of
// two when an old one makes way for a new one, and a series only ends on purpose.
// The real tools run; the stores behind them are small ones that really change.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';
const { runOrders, BUTLER_TOOL } = await import('../src/butler/butler.js');
const { __forgetSavesForTest } = await import('../src/butler/save-order.js');
const { CHANGERS, DEEDS, toolsIn } = await import('../src/butler/change-order.js');
const { createLookAt } = await import('../src/butler/look-at.js');
const { FILING_TOOLS, answeredWhileFiling } = await import('../src/util/turn-end.js');
const { BUILTIN_TOOLS, executeToolCall, initCerebellumTools } = await import('../cerebellum.js');
const thalamus = await import('../thalamus.js');

const NOW = '2026-01-07T14:05:00';
const LONG = 'The kettle has a loose lid. '.repeat(20).trim();
let mem, nodes, intents, tomes, acks, ran, fail;

const say = (o) => ({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o) }] });
const gone = (id) => ({ ok: false, error: { code: 'not_found', message: `no schedule node with id '${id}'` } });
beforeEach(() => {
  __forgetSavesForTest();
  ran = []; fail = null; acks = [];
  mem = { 'kettle-lid-a1': { content: LONG, audience: 'ward-content-gated', care_weight: null }, 'likes-tea-b2': { content: 'Likes tea.', audience: 'ward-private', care_weight: 'high' } };
  nodes = {
    'water-fern-c3': { type: 'task', label: 'Water the fern' },
    'bins-d4': { type: 'task', label: 'Bins out', when: '2026-01-05T19:00:00', payload: { recurrence: { freq: 'weekly' } } },
    'tea-e5': { type: 'reminder', label: 'Tea', when: '2026-01-08T09:00:00', payload: {} },
    'stretch-f6': { type: 'reminder', label: 'Stretch', when: '2026-01-08T09:00:00', payload: { message: 'Up you get, arms to the ceiling.' } },
    'choir-g7': { type: 'event', label: 'Choir', when: '2026-01-09T18:00:00', end: '2026-01-09T19:30:00', payload: {} },
    'synced-h8': { type: 'event', label: 'Dentist', when: '2026-01-09T10:00:00', payload: { source: 'gcal' } },
  };
  intents = [
    { id: 'ask-about-fern-i9', what: 'Ask about the fern', status: 'active', trigger: { kind: 'none' } },
    { id: 'morning-look-j1', what: 'Look at the day', status: 'active', trigger: { kind: 'phase', phase: 'morning', recurring: true } },
    { id: 'old-one-k2', what: 'An old one', status: 'done', trigger: { kind: 'none' } },
  ];
  tomes = [{ name: 'Kitchen Notes', entries: { 1: { uid: 'aa11', comment: 'Blue cups', content: 'Third shelf.' }, 2: { uid: 'bb22', comment: 'Blue cups, the chipped ones', content: 'Bottom shelf.' } } }, { name: 'Garden', entries: {} }];
  const store = (tools) => ({ callTool: async ({ name, arguments: a }) => {
    ran.push([name, a]);
    const broken = fail?.(name, a);
    return broken !== undefined && broken !== null ? say(broken) : say(tools[name] ? tools[name](a) : {});
  } });
  thalamus.__setPhylacteryClientForTest(store({
    memory_read_by_id: ({ id }) => (mem[id] ? { ok: true, id, ...mem[id] } : { ok: false, error: `no memory with id '${id}'` }),
    memory_update_by_id: ({ id, careWeight, ...a }) => { Object.assign(mem[id], a, careWeight === undefined ? {} : { care_weight: careWeight }); return 'Memory updated. (Snapshot created before change.)'; },
    memory_delete_by_id: ({ id }) => { delete mem[id]; return `Memory deleted: ${id}. (Snapshot created before deletion.)`; },
    memory_create: ({ content }) => { const same = Object.keys(mem).find((k) => mem[k].content === content); if (same) return `Memory already there word for word id=${same}.`; mem['new-l3'] = { content }; return 'Memory saved id=new-l3.'; },
  }));
  thalamus.__setUnruhClientForTest(store({
    schedule_get: ({ id }) => (nodes[id] ? { ok: true, node: { id, ...structuredClone(nodes[id]) } } : gone(id)),
    schedule_update_node: ({ id, ...a }) => { Object.assign(nodes[id], a); return { ok: true, updated: true }; },
    schedule_resolve: ({ id, resolution, series }) => { nodes[id].resolution = resolution; nodes[id].ended = series; return { ok: true, updated: true }; },
    schedule_resolve_occurrence: ({ id, occurrence_date: d, resolution }) => { nodes[id].payload.resolutions = { [d]: resolution }; return { ok: true, updated: true }; },
    schedule_delete_node: ({ id }) => { const there = id in nodes; delete nodes[id]; return { ok: true, deleted: there }; },
    schedule_delete: ({ id }) => { const there = id in nodes; delete nodes[id]; return { ok: true, deleted: there }; },
    schedule_add_node: (a) => { nodes['new-m4'] = a; return { ok: true, id: 'new-m4' }; },
    intention_list: ({ ids }) => ({ ok: true, intentions: intents.filter((i) => !ids || ids.includes(i.id)) }),
    intention_update: ({ id, ...a }) => { const i = intents.find((x) => x.id === id); const had = { blocked_on: i.blocked_on }; Object.assign(i, a); return { ok: true, updated: true, had, trigger: i.trigger }; },
    intention_done: ({ id }) => { intents.find((i) => i.id === id).status = 'done'; return { ok: true, updated: 1 }; },
    intention_mark_fired: ({ id }) => { intents.find((i) => i.id === id).seen = true; return { ok: true, updated: 1 }; },
    intention_drop: ({ id }) => { const i = intents.find((x) => x.id === id && x.status === 'active'); if (i) i.status = 'dropped'; return { ok: true, updated: i ? 1 : 0 }; },
    intention_set: () => ({ ok: true, id: 'new-n5' }),
  }));
  const entry = (a) => { const t = tomes.find((x) => x.name === a.tome); const key = Object.keys(t.entries).find((k) => a.entry.endsWith(`-${t.entries[k].uid.slice(0, 2)}`)); return { t, key }; };
  initCerebellumTools({
    listTomes: async () => tomes.map((t) => ({ name: t.name })), readTomes: async () => tomes,
    editTomeEntry: async (a) => { const { t, key } = entry(a); const before = t.entries[key]; t.entries[key] = { ...before, ...(a.content ? { content: a.content } : {}), ...(a.title ? { comment: a.title } : {}), ...(a.keywords ? { keys: a.keywords } : {}) }; return { ok: true, changed: ['content'], alias: a.entry, record: { after: t.entries[key], tomeName: t.name } }; },
    deleteTomeEntry: async (a) => { const { t, key } = entry(a); const before = t.entries[key]; delete t.entries[key]; return { ok: true, record: { before, tomeName: t.name } }; },
    addDefaultTomeEntry: async () => ({ uid: 'n1', created: false }), addTomeEntryByName: async () => ({ uid: 'n1', created: false }),
  });
});

const NO_MODEL = () => assert.fail('no model works on this');
async function give(orders, { sessionId = 's-1' } = {}) {
  const log = [];
  const text = await runOrders({ orders: [orders].flat() }, {
    settings: { butlerEnabled: true, connections: [], userName: 'Alex', charName: 'Moss' }, sessionId,
    deps: {
      runLoop: NO_MODEL, callRaw: NO_MODEL, tools: [], nowLine: () => '', nowIso: () => NOW, log: (e) => log.push(e), tomeNames: async () => tomes.map((t) => t.name),
      lookAt: createLookAt({ ...thalamus, readTomes: async () => tomes }),
      execute: async (name, json) => (name === 'acknowledge_deferred_intent' ? (acks.push(JSON.parse(json)), fail?.(name) ?? 'ok: Deferred intent marked as filed.') : executeToolCall(name, json, { wardPrivate: true })),
    },
  });
  return { text, log };
}
const WRITES = /update|delete|resolve|create|add|done|drop|mark|_set$/;
const wrote = () => ran.filter(([n]) => WRITES.test(n)).map(([n]) => n);
const QUIET = /^Ok, all done\.\n- "/;
const quiet = (text) => answeredWhileFiling({ content: 'The fern is done, and choir starts at six.', toolCalls: [{ id: 'c1', function: { name: 'butler', arguments: '{"answered":true,"orders":[]}' } }], results: [{ tool_call_id: 'c1', content: text }] });

test('each kind gets its new words, and only what was said changes', async () => {
  const { text, log } = await give([
    { id: 'likes-tea-b2', to: 'memory', save: 'Likes tea, the green kind.' }, { id: 'blue-cups-aa', to: 'tome', tome: 'kitchen notes', save: 'Top shelf now.' },
    { id: 'water-fern-c3', to: 'task', save: 'Water both ferns' }, { id: 'tea-e5', to: 'reminder', when: '2026-01-08T10:30' },
    { id: '[id: ask-about-fern-i9]', to: 'intention', save: 'Ask about both ferns', when: 'next talk' },
  ]);
  assert.match(text, QUIET, text);
  assert.ok(quiet(text), 'my turn can end on it');
  assert.deepEqual([mem['likes-tea-b2'].content, mem['likes-tea-b2'].care_weight, mem['likes-tea-b2'].audience], ['Likes tea, the green kind.', 'high', 'ward-private']);
  assert.deepEqual([tomes[0].entries[1], tomes[0].entries[2].content], [{ uid: 'aa11', comment: 'Blue cups', content: 'Top shelf now.' }, 'Bottom shelf.']);
  assert.equal(nodes['water-fern-c3'].label, 'Water both ferns');
  assert.deepEqual([nodes['tea-e5'].label, nodes['tea-e5'].when], ['Tea', '2026-01-08T10:30:00']);
  assert.deepEqual([intents[0].what, intents[0].trigger], ['Ask about both ferns', { kind: 'on_next_contact' }]);
  assert.deepEqual(log.map((e) => [e.change, e.outcome]), ['memory', 'tome', 'task', 'reminder', 'intention'].map((k) => [k, 'changed']));
});

test('not exactly that one: nothing is touched', async () => {
  const cases = [
    [{ id: 'likes-tea', to: 'memory', do: 'delete' }, /"likes-tea" stays as it is: there's no memory with that id/],
    [{ id: 'chipped', to: 'tome', tome: 'Kitchen Notes', do: 'delete' }, /no entry with that id in "Kitchen Notes"/],
    [{ id: 'blue-cups-aa', to: 'tome', do: 'delete' }, /tome says which one it's in/], [{ id: 'blue-cups-aa', to: 'tome', tome: 'Kitchen', do: 'delete' }, /there's "Kitchen Notes"/],
    [{ id: 'blue-cups-aa', to: 'tome', tome: 'Songs', save: 'x' }, /no tome called "Songs"/],
    [{ id: 'choir-g7', to: 'reminder', do: 'delete' }, /"Choir" stays as it is: that id is an event, not a reminder/], [{ id: 'fern', to: 'task', do: 'done' }, /no task with that id/],
    [{ id: 'old-one-k2', to: 'intention', save: 'x' }, /it's already done/], [{ id: 'nobody-x1', to: 'intention', do: 'done' }, /no intention with that id/],
    [{ id: 'water-fern-c3', do: 'done' }, /to says where it is/], [{ do: 'delete', to: 'task' }, /not what with\. That takes its id/], [{ id: 'water-fern-c3' }, /to says where it is/],
    [{ id: 'water-fern-c3', to: 'task', do: 'delete', task: 'find the fern' }, /looks for something or changes something/],
    [{ id: 'water-fern-c3', to: 'task', do: 'finish' }, /can be done, cancel, carry_over, delete/], [{ id: 'likes-tea-b2', to: 'memory', do: 'done' }, /a memory can't be "done"\. It can get new words, or do: delete/],
    [{ id: 'water-fern-c3', to: 'task', do: 'done', save: 'Something else' }, /also save\. One order does one/], [{ id: 'water-fern-c3', to: 'task' }, /nothing new in it\. It can take save, when, or do/],
    [{ id: 'water-fern-c3', to: 'task', save: 'x', just_us: true }, /just_us can't be set on a task/], [{ id: 'tea-e5', to: 'reminder', when: '2026-01-07T09:00' }, /already over/], [{ id: 'tea-e5', to: 'reminder', when: 'later' }, /when says "later"/],
    [{ id: 'tea-e5', to: 'reminder', do: 'carry_over' }, /wouldn't go off any more\. when moves it/], [{ id: 'morning-look-j1', to: 'intention', when: '2026-01-08T09:00' }, /it's a round/],
  ];
  for (const [o, why] of cases) {
    const { text, log } = await give(o);
    assert.match(text, /^That didn't work\./, JSON.stringify(o));
    assert.match(text, why, JSON.stringify(o));
    assert.equal(log[0].outcome, 'not changed');
    assert.ok(!quiet(text));
  }
  assert.deepEqual(wrote(), []);
});

test('the store can\'t be looked at: nothing is touched, and why', async () => {
  fail = (n) => (n === 'schedule_get' ? { ok: false, error: { code: 'busy', message: 'database is locked' } } : null);
  assert.match((await give({ id: 'water-fern-c3', to: 'task', do: 'delete' })).text, /couldn't be looked at first \(database is locked\), so nothing was touched/);
  assert.deepEqual(wrote(), []);
});

test('a refusal from the tool comes back as it was said', async () => {
  const { text } = await give([{ id: 'synced-h8', to: 'event', do: 'delete' }, { id: 'synced-h8', to: 'event', save: 'Dentist, bring the card' }]);
  assert.match(text, /^None of it worked\./);
  assert.match(text, /comes from the calendar sync[^]*next sync/);
  assert.equal(nodes['synced-h8'].label, 'Dentist');
  assert.match((await give({ id: 'synced-h8', to: 'event', do: 'cancel' })).text, QUIET);
  assert.equal(nodes['synced-h8'].resolution, 'cancelled');
});

test('done, cancel, carry over: ticked off and kept', async () => {
  const { text } = await give([{ id: 'water-fern-c3', to: 'task', do: 'done', save: 'water the fern' }, { id: 'choir-g7', to: 'event', do: 'Cancelled' }, { id: 'ask-about-fern-i9', to: 'intention', do: 'done' }]);
  assert.match(text, QUIET, text);
  assert.ok(quiet(text));
  assert.deepEqual([nodes['water-fern-c3'].resolution, nodes['choir-g7'].resolution, intents[0].status], ['done', 'cancelled', 'done']);
  await give({ id: 'water-fern-c3', to: 'task', do: 'carry over' });
  assert.equal(nodes['water-fern-c3'].resolution, 'carried_forward');
});

test('something that repeats: one day, or all of it on purpose', async () => {
  const bins = { id: 'bins-d4', to: 'task' };
  for (const [o, why] of [
    [{ do: 'done' }, /it repeats\. day says which one/], [{ do: 'done', day: '2026-01-13' }, /doesn't come round on 2026-01-13/], [{ do: 'done', day: 'monday' }, /day says "monday"/],
    [{ do: 'delete' }, /it repeats, and delete takes out every one/], [{ do: 'delete', day: '2026-01-12' }, /it repeats/], [{ save: 'Bins and glass' }, /change every one of them/], [{ when: '2026-01-06T19:00' }, /change every one of them/],
    [{ save: 'x', day: '2026-01-12' }, /day only goes with/], [{ do: 'cancel', day: '2026-01-12', all: true }, /one or the other/],
  ]) assert.match((await give({ ...bins, ...o })).text, why, JSON.stringify(o));
  assert.deepEqual(wrote(), []);
  assert.match((await give({ ...bins, do: 'done', day: '2026-01-12' })).text, QUIET);
  assert.deepEqual([nodes['bins-d4'].payload.resolutions, nodes['bins-d4'].resolution], [{ '2026-01-12': 'done' }, undefined]);
  assert.match((await give({ ...bins, save: 'Bins and glass', all: true })).text, QUIET);
  assert.equal(nodes['bins-d4'].label, 'Bins and glass');
  await give({ ...bins, do: 'cancel', all: true });
  assert.deepEqual([nodes['bins-d4'].resolution, nodes['bins-d4'].ended], ['cancelled', true]);
  // A round of mine: done is this time, all is for good.
  await give({ id: 'morning-look-j1', to: 'intention', do: 'done' });
  assert.deepEqual([intents[1].seen, intents[1].status], [true, 'active']);
  await give({ id: 'morning-look-j1', to: 'intention', do: 'done', all: true });
  assert.equal(intents[1].status, 'done');
});

test('taken out: I read what it was, so it can go back in', async () => {
  const { text } = await give([{ id: 'stretch-f6', to: 'reminder', do: 'delete' }, { id: 'kettle-lid-a1', to: 'memory', do: 'delete' }, { id: 'blue cups', to: 'tome', tome: 'Kitchen Notes', do: 'delete' }, { id: 'bins-d4', to: 'task', do: 'delete', all: true }]);
  assert.match(text, /^It's all done, and there's something to look at\./);
  assert.ok(!quiet(text), 'never the end of my turn');
  assert.match(text, /It was a reminder for 2026-01-08T09:00:00, and it said: "Up you get, arms to the ceiling\."/);
  assert.ok(text.includes(`It said: "${LONG}"`) && text.includes('It said: "Third shelf."'));
  assert.match(text, /It was a task for 2026-01-05T19:00:00, weekly\./);
  assert.deepEqual([nodes['stretch-f6'], mem['kettle-lid-a1'], nodes['bins-d4'], Object.keys(tomes[0].entries)], [undefined, undefined, undefined, ['2']]);
});

test('an old one makes way for a new one: the new one first, and never neither', async () => {
  const swap = [{ id: 'tea-e5', to: 'reminder', do: 'delete' }, { save: 'Tea, and the biscuits', to: 'reminder', when: '2026-01-08T09:00' }];
  fail = (n) => (n === 'schedule_add_node' ? { ok: false, error: 'busy' } : null);
  const bad = await give(swap);
  assert.match(bad.text, /^None of it worked\.[^]*"Tea" stays as it is: something new in this call didn't go in/);
  assert.ok(nodes['tea-e5']);
  fail = null; ran = [];
  assert.match((await give(swap)).text, /^It's all done, and/);
  assert.deepEqual(wrote(), ['schedule_add_node', 'schedule_delete'].map((n) => (ran.some(([x]) => x === n) ? n : 'schedule_delete_node')));
  assert.deepEqual([nodes['tea-e5'], nodes['new-m4'].label], [undefined, 'Tea, and the biscuits']);
  // New words for one that's there count as new too. Letting go that failed holds nothing up.
  fail = (n) => (n === 'memory_update_by_id' ? { ok: false, error: 'disk is full' } : null);
  await give([{ id: 'likes-tea-b2', to: 'memory', save: 'x' }, { id: 'ask-about-fern-i9', to: 'intention', do: 'cancel' }, { id: 'kettle-lid-a1', to: 'memory', do: 'delete' }]);
  assert.deepEqual([intents[0].status, !!mem['kettle-lid-a1']], ['active', true]);
  await give([{ id: 'old-one-k2', to: 'intention', do: 'cancel' }, { id: 'ask-about-fern-i9', to: 'intention', do: 'cancel' }]);
  assert.equal(intents[0].status, 'dropped');
});

test('letting an intention go keeps its place, so it can make room for the next', async () => {
  for (const word of ['cancel', 'delete']) {
    ran = []; intents[0].status = 'active';
    await give([{ id: 'ask-about-fern-i9', to: 'intention', do: word }, { save: `Ask about the moss (${word})`, to: 'intention' }]);
    assert.deepEqual(wrote(), ['intention_drop', 'intention_set'], word);
  }
});

test('the memory that turned out to hold my words already is never deleted', async () => {
  const save = { save: LONG, to: 'memory', about: ['my human'] }, drop = { id: 'kettle-lid-a1', to: 'memory', do: 'delete' };
  assert.match((await give([save, drop])).text, /already in there, word for word, so this is the one that holds them/);
  assert.match((await give(drop)).text, /word for word/, 'in the next call too');
  assert.ok(mem['kettle-lid-a1']);
  assert.match((await give(drop, { sessionId: 's-2' })).text, /^It's all done/);
  assert.equal(mem['kettle-lid-a1'], undefined);
});

test('saved, taken out, saved again: it really goes in again', async () => {
  const save = { save: 'The cups moved.', to: 'memory', about: ['my human'] };
  await give(save);
  await give({ id: 'new-l3', to: 'memory', do: 'delete' });
  assert.doesNotMatch((await give(save)).text, /a moment ago/);
  assert.equal(mem['new-l3'].content, 'The cups moved.');
});

test('most of a text gone: I read what it said', async () => {
  const { text } = await give({ id: 'kettle-lid-a1', to: 'memory', save: 'The lid is fixed.' });
  assert.match(text, /^It's all done, and there's something to look at\.[^]*put 17 characters in place of 559/);
  assert.ok(text.includes(LONG) && !quiet(text));
});

test('care comes off on purpose only, and private comes before the new words', async () => {
  const off = await give({ id: 'likes-tea-b2', to: 'memory', save: 'Likes green tea.', care: false });
  assert.match(off.text, /something to look at[^]*still marked as care\. update_memory_by_id takes that off/);
  assert.deepEqual([mem['likes-tea-b2'].content, mem['likes-tea-b2'].care_weight], ['Likes green tea.', 'high']);
  assert.match((await give({ id: 'likes-tea-b2', to: 'memory', care: false })).text, /only comes off with update_memory_by_id/);
  await give({ id: 'kettle-lid-a1', to: 'memory', care: true });
  assert.equal(mem['kettle-lid-a1'].care_weight, 'high');
  ran = [];
  await give({ id: 'kettle-lid-a1', to: 'memory', save: `${LONG} It was a present.`, just_us: true });
  assert.deepEqual(ran.filter(([n]) => n === 'memory_update_by_id').map(([, a]) => Object.keys(a).filter((k) => k !== 'id')), [['audience'], ['content']]);
  assert.equal(mem['kettle-lid-a1'].audience, 'ward-private');
  mem['kettle-lid-a1'].audience = 'friends';
  fail = (n, a) => (n === 'memory_update_by_id' && a.audience ? { ok: false, error: 'locked' } : null);
  await give({ id: 'kettle-lid-a1', to: 'memory', save: 'A secret about the lid. '.repeat(20), just_us: true });
  assert.ok(!mem['kettle-lid-a1'].content.includes('secret'), 'not private, so no new words either');
});

test('a reminder says it once, and a label of its own stays', async () => {
  await give({ id: 'stretch-f6', to: 'reminder', save: 'Arms up, then the shoulders.' });
  assert.deepEqual([nodes['stretch-f6'].label, nodes['stretch-f6'].payload.message], ['Stretch', 'Arms up, then the shoulders.']);
  nodes['stretch-f6'] = { ...nodes['stretch-f6'], label: 'Arms up, then…' };
  await give({ id: 'stretch-f6', to: 'reminder', save: 'Shoulders!' });
  assert.deepEqual([nodes['stretch-f6'].label, nodes['stretch-f6'].payload.message], ['Shoulders!', undefined]);
  await give({ id: 'tea-e5', to: 'reminder', save: 'Tea at {time}' });
  assert.equal(nodes['tea-e5'].payload.message, 'Tea at {time}');
});

test('something that moves takes its end along', async () => {
  await give({ id: 'choir-g7', to: 'event', when: '2026-01-10T23:00' });
  assert.deepEqual([nodes['choir-g7'].when, nodes['choir-g7'].end], ['2026-01-10T23:00:00', '2026-01-11T00:30:00']);
  await give({ id: 'choir-g7', to: 'event', when: '2026-01-10T18:00', until: '2026-01-10T20:00' });
  assert.equal(nodes['choir-g7'].end, '2026-01-10T20:00:00');
  await executeToolCall('schedule_edit', JSON.stringify({ id: 'choir-g7', label: 'Choir, upstairs' }), { wardPrivate: true });
  assert.equal(nodes['choir-g7'].end, '2026-01-10T20:00:00', 'a new name leaves the times alone');
});

test('a deferred intent is ticked off only once the thing itself is in', async () => {
  const o = { save: 'Third shelf.', to: 'memory', about: ['me'], ticks_off: 'ponder-cups-x7 0' };
  fail = (n) => (n === 'memory_create' ? 'Memory save failed: disk is full' : null);
  await give(o);
  assert.deepEqual(acks, []);
  fail = null;
  const { text } = await give(o);
  assert.match(text, /^Saved\.[^]*Ticked off: ponder-cups-x7 0\.$/);
  assert.deepEqual(acks, [{ uid: 'ponder-cups-x7', index: 0 }]);
  fail = (n) => (n === 'acknowledge_deferred_intent' ? 'Acknowledge failed: intent index out of range' : null);
  assert.match((await give({ ...o, save: 'Fourth shelf.' })).text, /something to look at[^]*isn't ticked off: Acknowledge failed: intent index out of range/);
  assert.match((await give({ ...o, save: 'Fifth shelf.', ticks_off: 'the cups' })).text, /something to look at[^]*ticks_off says "the cups"/);
});

test('what was left out is named; more than twenty keeps the old ones', async () => {
  assert.match((await give({ id: 'likes-tea-b2', to: 'memory', save: 'Likes tea a lot.', about: ['me'], stays_true: true })).text, /something to look at[^]*about and stays_true can't be changed on a memory, so they were left out/);
  const { text } = await give([{ id: 'water-fern-c3', to: 'task', do: 'delete' }, ...Array.from({ length: 20 }, (_, i) => ({ save: `Thing ${i}`, to: 'task' }))]);
  assert.match(text, /^1 of 21 didn't work\.[^]*"water-fern-c3" didn't happen: it takes 20 at once/);
  assert.ok(nodes['water-fern-c3']);
});

test('the lists agree, and a turn knows which tools ran', () => {
  const known = new Set(BUILTIN_TOOLS.map((t) => t.function.name));
  for (const n of CHANGERS) assert.ok(known.has(n), n);
  const props = BUTLER_TOOL.function.parameters.properties.orders.items.properties;
  assert.deepEqual(props.do.enum, DEEDS);
  assert.deepEqual(toolsIn({ orders: [{ save: 'x', to: 'reminder' }, { task: 'find x' }, { task: 'find x', id: 'x' }, { id: 'a', to: 'event', when: '2026-01-08T09:00' }, { id: 'a', to: 'task', do: 'done' }, { id: 'a', to: 'intention', do: 'cancelled' }] }),
    ['schedule_add_reminder', 'schedule_edit', 'schedule_resolve', 'intention_drop']);
  assert.ok(!FILING_TOOLS.has('schedule_delete') && !FILING_TOOLS.has('delete_memory_by_id'), 'deleting is never quiet, with or without the butler');
});
