// The butler putting things away (butler step 2, 0.14.182): no model works on it, the
// words arrive character for character, what the order leaves out stays empty, and a
// refusal comes back as it was said. Real save tools behind it, stub stores behind them.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';
const { runOrders, BUTLER_TOOL } = await import('../src/butler/butler.js');
const { SAVE_PLACES, SAVERS, saversIn, __forgetSavesForTest } = await import('../src/butler/save-order.js');
const { FILING_TOOLS } = await import('../src/util/turn-end.js');
const { BACKING_TOOLS } = await import('../src/schedule/promise-catch.js');
const { BUILTIN_TOOLS, executeToolCall, initCerebellumTools } = await import('../cerebellum.js');
const { __setPhylacteryClientForTest, __setUnruhClientForTest } = await import('../thalamus.js');

const WORDS = '- The “good” cups\tgo   on the shelf — always.\n\n  1. behind the jars\n';
const NOW = '2026-01-07T14:05:00';
let calls, notes, answer, tomes;
beforeEach(() => {
  calls = []; notes = []; answer = null;
  tomes = ['Kitchen Notes', 'Garden', 'Garden Plans', 'garden'];
  __forgetSavesForTest();
  const client = (otherwise) => ({ callTool: async ({ name, arguments: args }) => {
    calls.push({ name, args });
    const a = answer?.(name, args) ?? otherwise(name, args);
    return typeof a === 'string' ? { content: [{ type: 'text', text: a }] } : a;
  } });
  __setPhylacteryClientForTest(client((n) => (n === 'memory_create' ? 'Memory saved id=good-cups-x1.' : '{}')));
  __setUnruhClientForTest(client((n) => (n === 'intention_list' ? '{"ok":true,"intentions":[]}' : '{"ok":true,"id":"kettle-k3"}')));
  const add = async (e) => { notes.push(e); return { uid: 'note-n1', created: !tomes.includes(e.name) }; };
  initCerebellumTools({
    addDefaultTomeEntry: add, addTomeEntryByName: add,
    getVillageRegistry: async () => ({ villagers: [
      { id: 'v-sam', name: 'Sam', nicknames: ['Moth'] }, { id: 'v-r1', name: 'Rowan', nicknames: ['Ro'] }, { id: 'v-r2', name: 'Robin', nicknames: ['Ro'] },
    ] }),
  });
});

const NO_MODEL = () => assert.fail('a save order asks no model');
async function put(orders, over = {}) {
  const log = [];
  const text = await runOrders({ orders: [orders].flat() }, {
    settings: { butlerEnabled: true, connections: [], userName: 'Alex', charName: 'Moss' }, sessionId: 's-1',
    deps: { runLoop: NO_MODEL, callRaw: NO_MODEL, tools: [], nowLine: () => '', nowIso: () => NOW, log: (e) => log.push(e),
      tomeNames: async () => tomes, execute: (name, json) => executeToolCall(name, json, { wardPrivate: true }), ...over.deps },
    ...(over.now ? { now: over.now } : {}),
  });
  return { text, log };
}
const sent = (tool) => calls.filter((c) => c.name === tool).map((c) => c.args);

test('without any connection, the words arrive exactly as they were written', async () => {
  const { text, log } = await put([
    { save: WORDS, to: 'memory', about: ['my human'] }, { save: WORDS, to: 'tome', keywords: ['cups'] },
    { save: WORDS, to: 'reminder', when: '2026-01-08T09:00' }, { save: WORDS, to: 'task' }, { save: WORDS, to: 'event', when: '2026-01-08 09:00' }, { save: WORDS, to: 'intention' },
  ]);
  assert.match(text, /^Saved\.\n- "/, text);
  assert.equal(sent('memory_create')[0].content, WORDS.trim());
  assert.equal(notes[0].content, WORDS);
  const [reminder, task, event] = sent('schedule_add_node');
  assert.equal(reminder.payload.message, WORDS);
  assert.deepEqual([task.label, event.label, event.when], [WORDS, WORDS, '2026-01-08T09:00:00']);
  assert.equal(sent('intention_set')[0].what, WORDS.trim());
  assert.deepEqual(log.map((e) => [e.save, e.outcome]), SAVE_PLACES.map((p) => [p, 'saved']));
});

test("what the order doesn't say stays out", async () => {
  const { text } = await put({ save: 'The cups moved.', about: ['my human'] });
  assert.match(text, /^Saved\./);
  const [m] = sent('memory_create');
  assert.deepEqual([m.granularity, m.slug, m.register, m.care_weight, m.source_meta, m.content_tag], ['daily', undefined, undefined, undefined, undefined, undefined]);
  await put({ save: 'The cups moved.', to: 'tome', keywords: ['cups'] });
  assert.equal(notes[0].comment, undefined);
});

test('a memory: where it lands', async () => {
  const put1 = async (o) => { calls = []; await put({ save: 'A thing.', ...o }); return sent('memory_create')[0]; };
  const day = await put1({ about: ['Sam'] });
  assert.deepEqual([day.granularity, day.standalone, day.source_meta], ['daily', true, { about: ['v-sam'], stays_private: true }]);
  assert.deepEqual((await put1({ about: ['Moth', 'me'] })).source_meta, { about: ['v-sam'], stays_private: true });
  assert.deepEqual((await put1({ about: ['A stranger'] })).source_meta, { about: ['A stranger'], stays_private: true });
  assert.deepEqual((await put1({ about: ['my human'], just_us: true })).source_meta, { stays_private: true });
  assert.equal((await put1({ about: ['my human'], stays_true: true })).register, 'ward');
  assert.equal((await put1({ about: 'me', stays_true: 'true' })).register, 'me');
  const friend = await put1({ about: ['Sam'], stays_true: true });
  assert.deepEqual([friend.register, friend.granularity], [undefined, 'significant'], "a friend's habit isn't one of my human's");
  assert.equal((await put1({ about: ['my human'], stays_true: true, care: true })).care_weight, 'high');
  assert.equal((await put1({ about: ['my human'], title: 'cups' })).granularity, 'significant');
  assert.ok(sent('memory_create').every((a) => !a.subjects?.length), 'never a subject: they could read it (!consent)');
  assert.ok(sent('memory_create').every((a) => a.on_duplicate === 'keep' && a.audience === 'ward-private'));
});

test('no word on who it is about: kept, left open, and said', async () => {
  const { text } = await put({ save: 'Likes the window seat.' });
  assert.match(text, /^It's all in, and there's something to look at\.\n- "Likes the window seat\.": .*id: good-cups-x1.*not sure who it's about.*The order doesn't say who it's about, so that's left open\.$/);
  const [m] = sent('memory_create');
  assert.deepEqual([m.attribution_confidence, m.source_meta], [0.3, { stays_private: true }]);
  const both = await put({ save: 'Hums a lot.', about: ['Ro'] });
  assert.match(both.text, /something to look at[^]*Ro could be Rowan \(id: v-r1\), Robin \(id: v-r2\)/);
});

test('save_memory itself, with other people around: just_us never lands in their circle', async () => {
  const room = { discord: true, wardPrivate: false, audienceTag: 'friends', viaVillager: { id: 'v-sam', name: 'Sam' } };
  await executeToolCall('save_memory', JSON.stringify({ content: 'The surprise is on Friday.', granularity: 'daily', just_us: true }), room);
  await executeToolCall('save_memory', JSON.stringify({ content: 'Sam likes tea.', granularity: 'daily', about: ['Sam'] }), room);
  const [secret, shared] = sent('memory_create');
  assert.deepEqual([secret.audience, secret.source_meta.stays_private, secret.source_meta.villager, secret.standalone], ['ward-private', true, 'Sam', true]);
  assert.deepEqual([shared.audience, shared.source_meta.stays_private], ['friends', undefined]);
});

test('save_memory itself: a summary can\'t be about one person', async () => {
  assert.match(await executeToolCall('save_memory', JSON.stringify({ content: 'x', granularity: 'weekly', about: ['Sam'] }), { wardPrivate: true }), /^Failed to save memory: "weekly" is a summary of many things/);
  assert.match(await executeToolCall('save_memory', JSON.stringify({ content: 'x', granularity: 'weekly' }), { wardPrivate: true }), /saved/i);
});

test('one like it is there: both kept, and which one', async () => {
  answer = (n) => (n === 'memory_create' ? 'Memory saved id=cups-b2. One like it: id=cups-a1.' : null);
  assert.match((await put({ save: 'The cups moved.', about: ['my human'] })).text, /^It's all in, and there's something to look at\.\n.*\(id: cups-b2\).*a lot like it: cups-a1/);
  answer = (n) => (n === 'memory_create' ? 'Memory already there word for word id=cups-a1.' : null);
  assert.match((await put({ save: 'The cups moved again.', about: ['my human'] })).text, /^Saved\.\n.*already in my memory, word for word \(id: cups-a1\)/);
  assert.match((await put({ save: 'The cups help.', about: ['my human'], stays_true: true, care: true })).text, /^It's all in, and there's something to look at\.\n.*isn't marked as care yet, update_memory_by_id does that/);
});

test('a refusal is never "Saved", and comes back as it was said', async () => {
  const cases = [
    ['Memory save failed: disk is full', /disk is full/],
    [{ isError: true, content: [{ type: 'text', text: 'Memory saved? no: 1 validation error for memory_create' }] }, /1 validation error for memory_create/],
    ['', /the memory store gave no answer/],
  ];
  for (const [said, what] of cases) {
    __forgetSavesForTest();
    answer = (n) => (n === 'memory_create' ? said : null);
    const { text, log } = await put({ save: 'The cups moved.', about: ['my human'] });
    assert.match(text, /^That didn't go in\.\n- "The cups moved\." didn't go in: /);
    assert.match(text, what);
    assert.equal(log[0].outcome, 'not saved');
    // The same through the tool itself, outside the butler.
    assert.match(await executeToolCall('save_memory', '{"content":"x","granularity":"daily"}', {}), /^Memory save failed: /);
  }
  answer = (n, a) => (n === 'schedule_add_node' && a.type === 'task' ? '{"ok":false,"error":"no such day"}' : null);
  const some = await put([{ save: 'Water the fern', to: 'task' }, { save: 'Tea', to: 'event', when: '2026-01-08T09:00' }]);
  assert.match(some.text, /^1 of 2 didn't go in\.\n- "Water the fern" didn't go in: Failed to add task: no such day\n- "Tea": Event added/);
});

test('a time that is missing, wrong or over, or a repeat that is no repeat: nothing is stored', async () => {
  const cases = [
    [{ to: 'reminder' }, /it needs when: a day and a time/], [{ to: 'reminder', when: 'tonight' }, /when says "tonight"/],
    [{ to: 'reminder', when: '2026-02-30T09:00' }, /when says "2026-02-30T09:00"/], [{ to: 'reminder', when: '2026-01-07T09:00' }, /already over; it's 2026-01-07T14:05 now/],
    [{ to: 'intention', when: '2026-01-07T09:00' }, /already over/], [{ to: 'intention', when: 'soon' }, /"next talk"/],
    [{ to: 'event', when: '2026-01-08T09:00', until: 'late' }, /until says "late"/], [{ to: 'event' }, /needs when/],
    [{ to: 'task', repeats: 'daily' }, /needs when: the first time/], [{ to: 'task', when: '2026-01-08T09:00', repeats: 'often' }, /daily, weekly, monthly, yearly/],
    [{ when: '2026-01-08T09:00' }, /reminder, an event, a task or an intention/], [{ to: 'drawer' }, /no place called "drawer"/], [{ save: ' ', to: 'memory' }, /no words in `save`/],
  ];
  for (const [o, why] of cases) assert.match((await put({ save: 'Tea', ...o })).text, why, JSON.stringify(o));
  assert.deepEqual([calls.filter((c) => /add|create/.test(c.name)), notes], [[], []]);
});

test('times, repeats and "next talk" reach the schedule', async () => {
  await put([{ save: 'Tea', to: 'event', when: '2026-01-08T09:00', until: '2026-01-08T10:30:00', repeats: 'Weekly' }, { save: 'Ask about the fern', to: 'intention', when: 'next talk' }, { save: 'Look again', to: 'intention', when: '2026-01-08T09:00' }]);
  const [event] = sent('schedule_add_node');
  assert.deepEqual([event.when, event.end, event.payload.recurrence], ['2026-01-08T09:00:00', '2026-01-08T10:30:00', { freq: 'weekly' }]);
  assert.deepEqual(sent('intention_set').map((a) => a.trigger), [{ kind: 'on_next_contact' }, { kind: 'at', at: '2026-01-08T09:00:00' }]);
});

test('a reminder is said once: a short one as its label, a longer one whole under it', async () => {
  const long = 'Put the kettle on, and then the laundry, and then sit down with the tea for a while before the next thing.';
  await put([{ save: 'Tea!', title: '' }, { save: long }, { save: 'Tea at {time}' }, { save: 'Tea!', title: 'Break' }].map((o) => ({ ...o, to: 'reminder', when: '2026-01-08T09:00' })));
  assert.deepEqual(sent('schedule_add_node').map((a) => [a.label, a.payload.message]), [
    ['Tea!', undefined], [`${long.slice(0, 80).trimEnd()}…`, long], ['Tea at {time}', 'Tea at {time}'], ['Break', 'Tea!']]);
});

test('a tome: the one that is meant, a new one, or a question', async () => {
  const to = async (tome) => { notes = []; __forgetSavesForTest(); const { text } = await put({ save: 'x', keywords: ['x'], tome }); return [notes[0]?.name, text]; };
  assert.equal((await to('kitchen-notes'))[0], 'Kitchen Notes');
  assert.equal((await to('garden'))[0], 'garden', 'the exact name wins');
  assert.match((await to('Songs'))[1], /^Saved\.\n.*Songs" tome \(new\)/);
  for (const [asked, why] of [['GARDEN', /"Garden" and "garden"/], ['kitchen', /there's "Kitchen Notes"/]]) {
    const [went, text] = await to(asked);
    assert.equal(went, undefined);
    assert.match(text, why);
  }
  const { text } = await put({ save: 'x', to: 'tome', just_us: true });
  assert.match(text, /something to look at[^]*no keywords, so it won't come up on its own/);
  assert.equal(notes.at(-1).share.wardOnly, true);
});

test("a field that doesn't go with the place is named", async () => {
  const { text } = await put({ save: 'Tea', to: 'event', when: '2026-01-08T09:00', just_us: true, about: ['Sam'] });
  assert.match(text, /something to look at[^]*about and just_us don't go with an event, so they were left out/);
});

test('the same order twice is there once; after a while, or changed, it goes in again', async () => {
  let t = 0;
  const now = () => t, o = { save: 'Tea', to: 'task' };
  await put([o, o], { now });
  assert.match((await put(o, { now })).text, /^Saved\.\n- "Tea" went in a moment ago with the same order, so it's there once: Task added/);
  assert.equal(sent('schedule_add_node').length, 1);
  await put({ ...o, when: '2026-01-08T09:00' }, { now });
  t = 11 * 60_000;
  await put(o, { now });
  assert.equal(sent('schedule_add_node').length, 3);
});

test('one that failed can be sent again right away', async () => {
  answer = (n) => (n === 'schedule_add_node' ? '{"ok":false,"error":"busy"}' : null);
  await put({ save: 'Tea', to: 'task' });
  answer = null;
  assert.match((await put({ save: 'Tea', to: 'task' })).text, /^Saved\./);
});

test('more than twenty: the rest is named, not lost quietly', async () => {
  const { text } = await put(Array.from({ length: 22 }, (_, i) => ({ save: `Thing ${i}`, to: 'task' })));
  assert.equal(sent('schedule_add_node').length, 20);
  assert.match(text, /^2 of 22 didn't go in\.[^]*"Thing 21" didn't go in: it takes 20 at once/);
});

test('finding and saving in one call: what was found comes first', async () => {
  const { text } = await put([{ save: 'Tea', to: 'task' }, { task: 'where the cups are' }]);
  assert.match(text, /^There's no connection it could look things up on right now\. Nothing was looked up\.\n\n---\n\nSaved\./);
});

test('its places, the filing list and the promise check agree', () => {
  const known = new Set(BUILTIN_TOOLS.map((t) => t.function.name));
  for (const n of SAVERS) assert.ok(known.has(n) && FILING_TOOLS.has(n), n);
  assert.deepEqual(BUTLER_TOOL.function.parameters.properties.orders.items.properties.to.enum, SAVE_PLACES);
  assert.deepEqual(saversIn({ orders: [{ save: 'x', to: 'reminder' }, { task: 'find x' }, { save: 'x' }, { save: 'x', keywords: ['a'] }] }), ['schedule_add_reminder', 'save_memory', 'save_to_tome']);
  assert.deepEqual([saversIn(null), saversIn({ orders: 'not json' })], [[], []]);
  assert.ok([...BACKING_TOOLS].every((n) => SAVERS.has(n)), 'a promise my butler kept for me counts as kept');
});
