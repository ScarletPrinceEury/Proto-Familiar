// Removing several things at once, two calls each (0.14.165, ward-approved):
// the first lists exactly what matches and hands back a code bound to that
// set; the second removes exactly those. Patterns are plain text or /regex/;
// reminders with a set time and memories in bulk only in a conversation with
// my human. Units with fakes, then pipelines through a real Unruh.

import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-batch-'));
mkdirSync(path.join(tmp, 'unruh'), { recursive: true });
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh', 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const { compilePattern, normalizeSpan, inSpan, runBatch, scheduleBatch, intentionBatch, memoryBatch, MAX_BATCH } = await import('../src/tools/batch-delete.js');
const { _resetCodes } = await import('../src/util/confirm-codes.js');
const thalamus = await import('../thalamus.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});
beforeEach(() => _resetCodes());

const codeOf = (text) => text.match(/confirm: "([0-9a-f]{4})"/)?.[1];
const archived = [];
const archive = async (e) => { archived.push(e); return true; };
const WARD = { wardPrivate: true };

test('patterns: plain text anywhere, /regex/ case-insensitive, a broken one says why', () => {
  assert.equal(compilePattern('teeth').test('Teeth line'), true);
  assert.equal(compilePattern('/^(wake|teeth) line/').test('Teeth line — 11:45'), true);
  assert.equal(compilePattern('/^(wake|teeth) line/').test('Door check'), false);
  assert.match(compilePattern('/(unclosed/').error, /isn't a pattern I can read/);
  assert.equal(compilePattern(''), null);
});

test('date ranges: a date alone covers the whole day', () => {
  const span = normalizeSpan('2030-03-04', '2030-03-06');
  assert.equal(inSpan('2030-03-06T23:30:00', span), true);
  assert.equal(inSpan('2030-03-07T00:00:00', span), false);
  assert.equal(inSpan('2030-03-03T23:59:59', span), false);
});

test('the two calls: a preview with a code, then exactly those; a changed set needs a new look', async () => {
  const removed = [];
  const exec = async (i) => { removed.push(i.id); return true; };
  const items = [{ id: 'b' }, { id: 'a' }];
  const first = await runBatch({ kind: 'k', tool: 't', noun: 'things', items, describe: (i) => `- ${i.id}`, exec, archive });
  assert.match(first, /^Nothing was removed yet\. These 2 things match:/);
  const code = codeOf(first);
  const changed = await runBatch({ kind: 'k', tool: 't', noun: 'things', items: [...items, { id: 'c' }], describe: (i) => `- ${i.id}`, exec, archive, confirm: code });
  assert.match(changed, /^Nothing was removed yet/, 'the set changed: the old code does not fit');
  const code2 = codeOf(changed);
  const done = await runBatch({ kind: 'k', tool: 't', noun: 'things', items: [...items, { id: 'c' }], describe: (i) => `- ${i.id}`, exec, archive, confirm: code2 });
  assert.match(done, /^Removed 3 things: /);
  assert.deepEqual(removed.sort(), ['a', 'b', 'c']);
  assert.equal(archived.at(-1).items.length, 3, 'archived before removing');
  const many = await runBatch({ kind: 'k', tool: 't', noun: 'things', items: Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ id: `x${i}` })), describe: () => '', exec, archive });
  assert.match(many, /more than I remove in one go/);
});

const node = (id, extra = {}) => ({ id, type: 'reminder', label: 'Teeth line', when: '2030-03-04T11:45:00', resolution: null, payload: {}, ...extra });
const schedDeps = (nodes, deleted = []) => ({
  getNode: async ({ id }) => ({ ok: true, node: nodes.find(n => n.id === id) }),
  getWindow: async () => ({ ok: true, nodes }),
  deleteNode: async ({ id }) => { deleted.push(id); return { ok: true, deleted: true }; },
  nowIso: () => '2030-03-01T00:00:00',
  archive,
});

test('schedule: synced, repeating, finished and phase items are left alone and said so', async () => {
  const nodes = [
    node('t1'), node('t2', { payload: { source: 'gcal' } }), node('t3', { payload: { recurrence: { freq: 'daily' } } }),
    node('t4', { resolution: 'fired' }), node('p1', { type: 'phase', label: 'Teeth line phase' }),
  ];
  const out = await scheduleBatch({ label: 'teeth', from: '2030-03-01', to: '2030-03-10' }, WARD, schedDeps(nodes));
  assert.match(out, /These 1 schedule items match:\n- Teeth line \[reminder\] 2030-03-04 11:45 \(id t1\)/);
  assert.match(out, /1 from the calendar sync/);
  assert.match(out, /1 repeating ones/);
  assert.match(out, /1 already finished/);
});

test('schedule: reminders with a set time are only removed in a conversation with my human', async () => {
  const nodes = [node('t1'), node('e1', { type: 'event', label: 'Teeth appointment' })];
  const quiet = await scheduleBatch({ label: 'teeth', from: '2030-03-01', to: '2030-03-10' }, { wardPrivate: true, noticing: true }, schedDeps(nodes));
  assert.match(quiet, /These 1 schedule items match:\n- Teeth appointment/);
  assert.match(quiet, /1 reminders with a set time were left alone: I only remove those when my human asks me to/);
  const shared = await scheduleBatch({ label: 'teeth', from: '2030-03-01' }, { wardPrivate: false }, schedDeps(nodes));
  assert.match(shared, /only do in my human's own room/);
  assert.match(await scheduleBatch({ type: 'reminder' }, WARD, schedDeps(nodes)), /I need ids, a label pattern, or a date range/, 'a type alone is not enough');
});

test('intentions: a pondering thread by its ref, or by the why on older ones', async () => {
  const list = [
    { id: 'i1', what: 'rest needs a holder', status: 'active', source: 'pondering', trigger: { kind: 'on_next_contact' }, refs: ['thread:rest and endings'] },
    { id: 'i2', what: 'endings can be gentle', status: 'active', source: 'pondering', trigger: { kind: 'on_next_contact' }, why: 'it came up while I was thinking about Rest and endings' },
    { id: 'i3', what: 'the heron', status: 'active', source: 'pondering', trigger: { kind: 'on_next_contact' }, refs: ['thread:herons'] },
    { id: 'i4', what: 'old one', status: 'dropped', source: 'pondering', refs: ['thread:rest and endings'] },
  ];
  const dropped = [];
  const deps = { list: async () => ({ ok: true, intentions: list }), drop: async ({ id }) => { dropped.push(id); return { ok: true }; }, archive };
  const first = await intentionBatch({ thread: 'Rest and endings' }, WARD, deps);
  assert.match(first, /These 2 intentions match:/);
  assert.doesNotMatch(first, /heron|old one/);
  await intentionBatch({ thread: 'Rest and endings', confirm: codeOf(first) }, WARD, deps);
  assert.deepEqual(dropped.sort(), ['i1', 'i2']);
  assert.match(await intentionBatch({ trigger: 'on_next_contact' }, WARD, deps), /I need ids, a what pattern, a thread, or a source/);
});

test('memories: only in a conversation with my human, by pattern and date', async () => {
  const mems = [
    { id: 'm1', key: '2030-03-04', content: 'The bus pass runs out on Friday.' },
    { id: 'm2', key: '2030-03-04', content: 'Likes oat milk.' },
    { id: 'm3', key: '2030-02-01', content: 'The bus pass was renewed.' },
  ];
  const deleted = [];
  const deps = { readById: async () => null, search: async () => [], list: async ({ offset }) => ({ memories: offset ? [] : mems }), del: async ({ id }) => { deleted.push(id); return { ok: true }; }, archive };
  assert.match(await memoryBatch({ content: 'bus pass' }, { wardPrivate: true, noticing: true }, deps), /only in a conversation with my human/);
  assert.match(await memoryBatch({ content: 'bus pass' }, { wardPrivate: false }, deps), /my human's own room/);
  const first = await memoryBatch({ content: 'bus pass', from: '2030-03-01', to: '2030-03-31' }, WARD, deps);
  assert.match(first, /These 1 memories match:\n- \(m1\) 2030-03-04 The bus pass runs out on Friday\./);
  await memoryBatch({ content: 'bus pass', from: '2030-03-01', to: '2030-03-31', confirm: codeOf(first) }, WARD, deps);
  assert.deepEqual(deleted, ['m1']);
});

// ── Pipelines through a real Unruh ─────────────────────────────────────────

async function unruhUp(t) {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return false; }
  return true;
}

test('pipeline: "next week\'s teeth lines" by label and date range, through a real Unruh', async (t) => {
  if (!await unruhUp(t)) return;
  const add = (label, when) => thalamus.addScheduleNode({ type: 'reminder', label, when });
  const keep1 = await add('Teeth line', '2030-03-04T11:45:00');
  const a = await add('Teeth line', '2030-03-11T11:45:00');
  const b = await add('Teeth line', '2030-03-12T11:45:00');
  const keep2 = await add('Wake line', '2030-03-11T09:00:00');
  const deps = { getNode: thalamus.getScheduleNode, getWindow: thalamus.getScheduleWindow, deleteNode: thalamus.deleteScheduleNode, nowIso: () => '2030-03-01T00:00:00', archive };
  const args = { label: '/^teeth line/', type: 'reminder', from: '2030-03-11', to: '2030-03-13' };
  const first = await scheduleBatch(args, WARD, deps);
  assert.match(first, /These 2 schedule items match:/);
  const done = await scheduleBatch({ ...args, confirm: codeOf(first) }, WARD, deps);
  assert.match(done, /^Removed 2 schedule items/);
  assert.equal((await thalamus.getScheduleNode({ id: a.id })).ok, false);
  assert.equal((await thalamus.getScheduleNode({ id: b.id })).ok, false);
  assert.ok((await thalamus.getScheduleNode({ id: keep1.id })).node, 'last week stays');
  assert.ok((await thalamus.getScheduleNode({ id: keep2.id })).node, 'the wake line stays');
});

test('pipeline: a pondering thread\'s intentions dropped through a real Unruh', async (t) => {
  if (!await unruhUp(t)) return;
  const set = (what, refs) => thalamus.setIntention({ what, refs, trigger: { kind: 'on_next_contact' }, closes: 'said', source: 'pondering' });
  const x = await set('rest needs a holder', ['thread:rest and endings']);
  const y = await set('endings can be gentle', ['thread:rest and endings']);
  const z = await set('the heron came back', ['thread:herons']);
  const deps = { list: thalamus.listIntentions, drop: thalamus.dropIntention, archive };
  const first = await intentionBatch({ thread: 'rest and endings' }, WARD, deps);
  await intentionBatch({ thread: 'rest and endings', confirm: codeOf(first) }, WARD, deps);
  const active = (await thalamus.listIntentions({ limit: 50 })).intentions.map(i => i.id);
  assert.ok(!active.includes(x.id) && !active.includes(y.id));
  assert.ok(active.includes(z.id));
});
