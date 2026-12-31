// Pipeline through the real executor and a REAL Unruh (throwaway store):
//  - schedule_find also looks in an item's description, location and message
//    in my human's own room (a name only in the description used to find
//    nothing), and never elsewhere;
//  - intention_list can show each intention in full (its why), or one by id,
//    so a long list can be sorted on what each one is for.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-find-intentions-'));
mkdirSync(path.join(tmp, 'unruh'), { recursive: true });
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh', 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const thalamus = await import('../thalamus.js');
const { executeToolCall } = await import('../cerebellum.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

async function unruhUp(t) {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return false; }
  return true;
}

test('pipeline: schedule_find finds a name in the description, in my human\'s room only', async (t) => {
  if (!await unruhUp(t)) return;
  await thalamus.addScheduleNode({ type: 'event', label: 'Progress review', when: '2030-03-05T10:00:00', payload: { description: 'with Dr. Example' } });
  const mine = await executeToolCall('schedule_find', JSON.stringify({ query: 'Example' }), { wardPrivate: true });
  assert.match(mine, /Progress review .*\(matched in its description\)/);
  const shared = await executeToolCall('schedule_find', JSON.stringify({ query: 'Example' }), { wardPrivate: false });
  assert.match(shared, /Nothing on the schedule matches "Example"/, 'a shared room searches labels only');
});

test('pipeline: intention_list shows the why in detail, and one intention by id', async (t) => {
  if (!await unruhUp(t)) return;
  const a = await thalamus.setIntention({ what: 'Ask how the review went', why: 'They were nervous about it all week.', trigger: { kind: 'on_next_contact' } });
  const b = await thalamus.setIntention({ what: 'Bring up the bus pass', why: 'It runs out on Friday.', trigger: { kind: 'on_next_contact' } });
  assert.ok(a.ok && b.ok);
  const short = await executeToolCall('intention_list', '{}', { wardPrivate: true });
  assert.doesNotMatch(short, /why:/, 'the plain list stays short');
  const full = await executeToolCall('intention_list', JSON.stringify({ detail: true }), { wardPrivate: true });
  assert.match(full, /why: They were nervous about it all week\./);
  assert.match(full, /why: It runs out on Friday\./);
  assert.match(full, /set: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  const one = await executeToolCall('intention_list', JSON.stringify({ id: b.id }), { wardPrivate: true });
  assert.match(one, /Bring up the bus pass/);
  assert.doesNotMatch(one, /review/);
  assert.match(await executeToolCall('intention_list', JSON.stringify({ id: 'nope-zz' }), { wardPrivate: true }), /no intention with id nope-zz/);
});

test('pipeline: an old round is still found by its id once more than 500 newer ones came and went', async (t) => {
  if (!await unruhUp(t)) return;
  const old = await thalamus.setIntention({ what: 'Water the ferns', why: 'They dry out.', trigger: { kind: 'on_next_contact' } });
  const wentInto = await thalamus.setIntention({ what: 'Fern care', trigger: { kind: 'on_next_contact' } });
  await thalamus.completeIntention({ id: wentInto.id });
  const db = new DatabaseSync(process.env.UNRUH_DB_PATH);
  try {
    db.exec('BEGIN');
    const add = db.prepare("INSERT INTO intentions (id, what, trigger_kind, source, status, created_at, updated_at) VALUES (?, 'x', 'none', 'chat', ?, '2031-01-01T00:00:00', '2031-01-01T00:00:00')");
    for (let i = 0; i < 1100; i++) add.run(`newer-${i}`, i % 2 ? 'done' : 'dropped');
    db.exec('COMMIT');
  } finally { db.close(); }
  const read = (id) => executeToolCall('intention_list', JSON.stringify({ id }), { wardPrivate: true });
  assert.match(await read(old.id), /Water the ferns/);
  assert.match(await read(old.id), /They dry out/);
  assert.match(await read('newer-7'), /newer-7/, 'finished ones too');
  // Closing one into another looks both up by id as well.
  assert.match(await executeToolCall('intention_done', JSON.stringify({ id: old.id, how: 'folded', went_into: wentInto.id }), { wardPrivate: true }), /Done: .*kept in the intention/);
});

test('pipeline: schedule_find words an all-day entry as a day, not as its stored midnight', async (t) => {
  if (!await unruhUp(t)) return;
  const p2 = (n) => String(n).padStart(2, '0');
  const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
  const add = (label, from, payload) => thalamus.addScheduleNode({ type: 'event', label, when: `${day(from)}T00:00:00`, end: `${day(from + 1)}T00:00:00`, payload });
  for (const [label, from, payload] of [
    ['Fairday today', 0, { all_day: true }], ['Fairday next', 1, { all_day: true }], ['Fairday gone', -1, { all_day: true }],
    ['Fairday weekly', -1, { all_day: true, recurrence: { freq: 'weekly' } }], ['Fairday unmarked', 1, {}],
  ]) {
    const r = await add(label, from, payload);
    assert.notEqual(r?.ok, false, JSON.stringify(r));
  }
  for (const ctx of [{ wardPrivate: true }, { wardPrivate: false }]) {
    const out = await executeToolCall('schedule_find', JSON.stringify({ query: 'Fairday' }), ctx);
    const line = (label) => out.split('\n').find((l) => l.includes(label)) ?? '';
    assert.match(line('Fairday today'), /— today, all day \(id/, out);
    assert.match(line('Fairday next'), /— tomorrow, all day \(id/);
    assert.match(line('Fairday gone'), /— yesterday, all day, over now \(id/);
    assert.match(line('Fairday weekly'), /— yesterday, all day \(id/, 'a series isn\'t over');
    assert.match(line('Fairday unmarked'), /midnight/, 'could really be midnight');
  }
});
