// Pipeline test: schedule_resolve and schedule_find through the real executor
// and a REAL Unruh (MCP, throwaway store). Unruh's structured errors used to
// reach me as "Failed to resolve: [object Object]", and resolving a one-time
// calendar item "for its date" always failed. Also the unit tests for the
// error flattening every Unruh/Phylactery result goes through.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-schedule-resolve-'));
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

// ── The flattening ─────────────────────────────────────────────────────────

test('a structured {code, message} error becomes text, with its code kept', () => {
  assert.deepEqual(thalamus.flattenToolError({ ok: false, error: { code: 'not_recurring', message: 'X is a one-time item.' } }),
    { ok: false, error: 'X is a one-time item.', code: 'not_recurring' });
  assert.deepEqual(thalamus.flattenToolError({ ok: false, code: 'recurring_needs_scope', id: 'a', label: 'Wash day' }),
    { ok: false, code: 'recurring_needs_scope', id: 'a', label: 'Wash day' }, 'a flat refusal is left alone');
  assert.deepEqual(thalamus.flattenToolError({ ok: false, code: 'entry_cap', error: 'cap reached' }),
    { ok: false, code: 'entry_cap', error: 'cap reached' }, 'a text error is left alone');
  assert.deepEqual(thalamus.flattenToolError({ ok: false, code: 'own', error: { code: 'inner', message: 'm' } }),
    { ok: false, code: 'own', error: 'm' }, 'the result\'s own code wins');
  assert.equal(thalamus.flattenToolError({ ok: false, error: { weird: 1 } }).error, '{"weird":1}');
  const fine = { ok: true, matches: [] };
  assert.equal(thalamus.flattenToolError(fine), fine);
});

// ── Pipeline through the real Unruh ────────────────────────────────────────

async function unruhUp(t) {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return false; }
  return true;
}

test('pipeline: a one-time calendar item resolves "for its date"; another date says why it can\'t', async (t) => {
  if (!await unruhUp(t)) return;
  const made = await thalamus.addScheduleNode({
    type: 'event', label: 'Team standup', when: '2030-03-04T09:00:00', end: '2030-03-04T12:00:00',
    payload: { source: 'gcal', gcal_uid: 'abc_20300304T080000Z' },
  });
  assert.ok(made.ok);
  const wrong = await executeToolCall('schedule_resolve', JSON.stringify({ id: made.id, resolution: 'done', occurrence_date: '2030-03-05' }), { wardPrivate: true });
  assert.doesNotMatch(wrong, /\[object Object\]/);
  assert.match(wrong, /^Failed to resolve: Team standup is a one-time item on 2030-03-04, not a repeating one/);
  const right = await executeToolCall('schedule_resolve', JSON.stringify({ id: made.id, resolution: 'done', occurrence_date: '2030-03-04' }), { wardPrivate: true });
  assert.match(right, /Marked .* as done\. It's a one-time item on 2030-03-04, so that's all of it\./);
  assert.equal((await thalamus.getScheduleNode({ id: made.id })).node.resolution, 'done');
});

test('pipeline: schedule_find says when the list was cut short, in my human\'s room only', async (t) => {
  if (!await unruhUp(t)) return;
  for (const d of ['2031-03-02', '2031-03-03', '2031-03-04']) {
    await thalamus.addScheduleNode({ type: 'event', label: 'Pottery class', when: `${d}T13:00:00` });
  }
  await thalamus.addScheduleNode({ type: 'event', label: 'Pottery class', when: '2021-03-01T09:00:00' });
  const ward = await executeToolCall('schedule_find', JSON.stringify({ query: 'pottery', limit: 3 }), { wardPrivate: true });
  assert.match(ward, /^3 match\(es\) for "pottery":/);
  assert.match(ward, /1 more match and aren't shown: past ones come last\. A higher limit shows them, up to all 4\./);
  const room = await executeToolCall('schedule_find', JSON.stringify({ query: 'pottery', limit: 3 }), { wardPrivate: false, audiences: ['friends'] });
  assert.doesNotMatch(room, /more match/, 'no count hint on a gated turn');
});
