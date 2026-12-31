// schedule_find when what I typed isn't anywhere in one piece: it looks for the
// words, says which ones a result has, and stays out of shared rooms.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-schedule-words-'));
mkdirSync(path.join(tmp, 'unruh'), { recursive: true });
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh', 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const thalamus = await import('../thalamus.js');
const { executeToolCall } = await import('../cerebellum.js');
const { wordsOf, hasWord, namesSome, rankByWords, findByWords, insteadOfNothing } = await import('../src/schedule/schedule-words.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});
const find = (args, ctx = { wardPrivate: true }) => executeToolCall('schedule_find', JSON.stringify(args), ctx);

test('a third of a title is enough for a closer look', () => {
  assert.equal(namesSome('Mend the bike tyre', 'Still flat, that tyre?'), true);
  assert.equal(namesSome('Ask Sam to bring the big blue folder over', 'Blue suits you.'), false);
  assert.equal(namesSome('Tea line — 11:45 (Mon Dec 28)', 'See you Monday, 11 sharp.'), false);
  assert.equal(namesSome('7:50', 'It is 7:50.'), false);
  assert.equal(namesSome('', 'Anything.'), false);
});

test('the words of a search: no filler, no weekday, month or day number', () => {
  assert.deepEqual(wordsOf('Submit the two essays'), ['submit', 'essays']);
  assert.deepEqual(wordsOf('Tea line — 11:45 (Mon Dec 28'), ['tea', 'line']);
  assert.deepEqual(wordsOf('Termin für die Grippeimpfung 2027'), ['termin', 'grippeimpfung', '2027']);
  assert.deepEqual(wordsOf('7:50'), []);
  assert.deepEqual(wordsOf('tea tea-TEA'), ['tea']);
  assert.deepEqual(wordsOf(undefined), []);
});

test('a short word has to start a word, a long one may sit inside', () => {
  assert.equal(hasWord('a walk in the forest', 'rest'), false);
  assert.equal(hasWord('forest, then rest', 'rest'), true);
  assert.equal(hasWord('Grippeimpfung', 'impfung'), true);
  assert.equal(hasWord('Übung um acht', 'übung'), true);
  assert.equal(hasWord(null, 'tea'), false);
});

test('most words first, then the rarer word; same-named ones once; too little is nothing', () => {
  const n = (label, id = label) => ({ id, type: 'event', label });
  const two = rankByWords([n('vet call'), n('call Sam'), n('call Kim'), n('vet')], ['vet', 'call']);
  assert.deepEqual(two.hits.map((h) => h.item.label), ['vet call']);
  assert.equal(two.all, true);
  const one = rankByWords([n('call Sam'), n('call Kim'), n('clinic visit')], ['call', 'clinic']);
  assert.deepEqual(one.hits.map((h) => h.item.label), ['clinic visit', 'call Sam', 'call Kim']);
  assert.equal(one.all, false);
  const same = rankByWords([n('Choir', 'a'), n('Choir', 'b'), n('Choir tea', 'c')], ['choir', 'zebra']);
  assert.deepEqual(same.hits.map((h) => [h.item.id, h.alike]), [['a', 2], ['c', 1]]);
  assert.deepEqual(rankByWords([n('tea')], ['tea', 'essay', 'submit', 'print']).hits, [], 'one word of four is noise');
  assert.deepEqual(rankByWords([], ['tea']).hits, []);
});

test('when the store can\'t be read, it claims nothing beyond the plain answer', async () => {
  assert.equal(await findByWords({ query: 'tea order', find: async () => ({ ok: false, error: 'down' }) }), null);
  const r = await insteadOfNothing({ query: 'tea order', find: async () => ({ ok: false }), lineOf: (n) => n.label });
  assert.match(r.text, /^Nothing on the schedule matches "tea order" \(unresolved/);
  assert.deepEqual(r.lines, []);
});

test('pipeline: a near miss on the real store', async (t) => {
  await thalamus.startThalamus();
  if ((await thalamus.listRecurring())?.ok === false) return t.skip('Unruh not connected');
  const add = async (n) => { const r = await thalamus.addScheduleNode(n); assert.ok(r.ok, JSON.stringify(r)); return r.id; };
  const parked = await add({ type: 'task', label: `Biscuit booster: parked till May. ${'Legwork so far, in full. '.repeat(16)}`, when: '2030-05-04T15:00:00' });
  await add({ type: 'reminder', label: 'Evening shelf check, Mon to Wed', when: '2030-03-04T18:00:00', payload: { message: 'Oil the machines.' } });
  await add({ type: 'task', label: 'Print the labels' });   // open, and half a match for the essay
  const done = await add({ type: 'task', label: 'Print the essay' });
  await thalamus.resolveScheduleNode({ id: done, resolution: 'done' });

  // The reported miss: one word of the two is right.
  const miss = await find({ query: 'Biscuit vaccination' });
  assert.match(miss, /^Nothing on the schedule matches "Biscuit vaccination" .*These only have part of it:\n- Biscuit booster/);
  assert.ok(miss.includes(`(id: ${parked}) (has: biscuit)`), miss);
  assert.match(await find({ query: 'booster biscuit' }), /These have booster, biscuit, just not in one piece:\n- Biscuit booster/);
  const inside = await find({ query: 'shelf machines' });
  assert.match(inside, /These have shelf, machines.*\n- Evening shelf check.*\n {4}message: "Oil the machines\."/);
  assert.match(await find({ query: 'machines vaccination' }), /\(has: machines, in its details\)/);

  // Finished things are named, not hidden behind "nothing".
  assert.equal(await find({ query: 'Print the essay' }), 'Nothing open on the schedule matches "Print the essay", but 1 finished thing does (include_resolved shows it).');
  assert.match(await find({ query: 'Print the essay', include_resolved: true }), /^1 match\(es\)/);

  // What matches as typed reads as it always did.
  assert.match(await find({ query: 'biscuit' }), /^1 match\(es\) for "biscuit":\n- Biscuit booster[^\n]*\(id: [a-z0-9-]+\)$/);
  assert.match(await find({ query: 'zebra' }), /^Nothing on the schedule matches "zebra" \(unresolved items only — pass include_resolved to search finished ones too\)\.$/);

  // A shared room gets exactly what it got before: no near misses, no finished count.
  for (const query of ['Biscuit vaccination', 'booster biscuit', 'Print the essay']) {
    assert.equal(await find({ query }, { wardPrivate: false }), `Nothing on the schedule matches "${query}" (unresolved items only — pass include_resolved to search finished ones too).`);
  }

  // With days: the same on what's there on those days.
  assert.match(await find({ query: 'Biscuit vaccination', from: '2030-05-04' }), /^Nothing called "Biscuit vaccination" on the schedule for 2030-05-04 .*These only have part of it:\n- .*Biscuit booster.*\(has: biscuit\)$/);
  assert.match(await find({ query: 'zebra stripes', from: '2030-05-04' }), /^Nothing called "zebra stripes"[^\n]*$/);

  // The butler can mark each of them.
  const items = [];
  const text = await find({ query: 'Biscuit vaccination' }, { wardPrivate: true, _items: (f) => items.push(...f) });
  assert.equal(items.length, 1);
  assert.ok(text.includes(items[0].text) && items[0].key.startsWith(`plan:${parked}:`));
});
