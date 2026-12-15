// schedule_availability reads the whole span it reports on. It used to read
// Unruh's default window (the 24 hours around now) and never expanded a
// series, so a week's view saw about half a day: a day with an early event
// read "open", and a day an all-day item reached into read "full".
// Pipeline through the real executor and a REAL Unruh (throwaway store).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-availability-'));
mkdirSync(path.join(tmp, 'unruh'), { recursive: true });
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh', 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const thalamus = await import('../thalamus.js');
const { executeToolCall } = await import('../cerebellum.js');
const { availabilityNodes } = await import('../src/schedule/schedule-availability.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const pad = (n) => String(n).padStart(2, '0');
const dayAt = (offsetDays, hh) => {
  const d = new Date();
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + offsetDays, hh, 0, 0);
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}T${pad(hh)}:00:00`;
};
const dayLine = (offsetDays) => {
  const d = new Date();
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + offsetDays, 12);
  return x.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
};

test('availabilityNodes asks for the whole span and expands a series, skipping its anchor', async () => {
  const asked = [];
  const now = new Date(2030, 2, 4, 10, 0).getTime();
  const anchor = { id: 'r', type: 'hold', label: 'h', when: '2030-02-25T07:00:00', end: '2030-02-25T08:00:00', payload: { recurrence: { freq: 'daily' } } };
  const out = await availabilityNodes({
    days: 3, nowMs: now,
    getWindow: async (a) => { asked.push(a); return { nodes: [anchor] }; },
    listRecurring: async () => ({ nodes: [anchor] }),
  });
  assert.deepEqual(asked[0], { from_ts: '2030-03-04T00:00:00', to_ts: '2030-03-06T23:59:59', limit: 400 });
  assert.deepEqual(out.nodes.map(n => n.when), ['2030-03-04T07:00:00', '2030-03-05T07:00:00', '2030-03-06T07:00:00']);
  assert.ok(out.nodes.every(n => !n.payload.recurrence && n.end.endsWith('08:00:00')));
  const down = await availabilityNodes({ getWindow: async () => ({ ok: false, error: 'down' }) });
  assert.deepEqual(down, { ok: false, error: 'down', nodes: [] });
});

test('pipeline: an early event days out and a weekly series both show as busy', async (t) => {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return; }

  await thalamus.addScheduleNode({ type: 'event', label: 'Pottery class', when: dayAt(4, 8), end: dayAt(4, 9) });
  await thalamus.addScheduleNode({
    type: 'hold', label: 'Quiet evening', when: dayAt(-12, 18), end: dayAt(-12, 19),
    payload: { recurrence: { freq: 'weekly' } },
  });
  const out = await executeToolCall('schedule_availability', JSON.stringify({ days: 7 }), { wardPrivate: true });
  assert.match(out, new RegExp(`${dayLine(4)}: afternoon & evening free`), out);
  assert.match(out, new RegExp(`${dayLine(2)}: morning & afternoon free`), 'the series lands on its weekday');
  assert.match(out, new RegExp(`${dayLine(1)}: open`), 'other days stay open');
});
