// Pipeline test: a repeating reminder fires on each of its dates through the
// REAL Unruh (spawned over MCP, on a throwaway store), and the series stays
// open between them. The unit tests stub Unruh; this one crosses the process
// boundary the fix lives on: the due query, the recurring list and
// resolve_occurrence.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Point Unruh at a throwaway store BEFORE thalamus loads (it forwards the env
// into the spawn), and keep Phylactery out of it entirely.
const tmp = mkdtempSync(path.join(tmpdir(), 'pf-recurring-reminders-'));
mkdirSync(path.join(tmp, 'unruh'), { recursive: true });
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh', 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const thalamus = await import('../thalamus.js');
const { reminderSource } = await import('../src/schedule/recurring-reminders.js');
const { runOneReminderTick } = await import('../src/schedule/reminders-loop.js');
const { localNaiveIso, localDateKey } = await import('../src/schedule/recurrence.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const DAY = 86_400_000;

test('a daily reminder fires on each date through the real Unruh, then stops at until', async (t) => {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) return t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`);

  const start = Date.now() - 60_000;            // first date: a minute ago
  const day0 = localDateKey(start);
  const day1 = localDateKey(start + DAY);
  const series = await thalamus.addScheduleNode({
    type: 'reminder', label: 'evening stretch', when: localNaiveIso(start),
    payload: { message: 'stand up and stretch', recurrence: { freq: 'daily', until: day1 } },
  });
  const once = await thalamus.addScheduleNode({ type: 'reminder', label: 'one-off', when: localNaiveIso(start) });
  assert.ok(series.ok && once.ok, 'nodes created');

  let nowIso = localNaiveIso(Date.now());
  const src = reminderSource({
    getDueOneTime: thalamus.getDueReminders,
    listRecurring: thalamus.listRecurring,
    resolveNode: thalamus.resolveScheduleNode,
    resolveOccurrence: thalamus.resolveScheduleOccurrence,
    nowIso: () => nowIso,
  });
  const sent = [];
  const tick = () => runOneReminderTick({ ...src, enqueueOutboxFn: async (item) => { sent.push(item.originId); return { id: 'x' }; } });

  let r = await tick();
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(sent, [once.id, `${series.id}:${day0}`]);

  await tick();
  assert.equal(sent.length, 2, 'nothing fires twice');

  // The next day, a couple of hours after the time (room for a DST shift).
  nowIso = localNaiveIso(start + DAY + 2 * 3600_000);
  r = await tick();
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(sent.slice(2), [`${series.id}:${day1}`], 'the second date fires; the series was still open');

  nowIso = localNaiveIso(start + 2 * DAY + 2 * 3600_000);
  await tick();
  assert.equal(sent.length, 3, 'past until, nothing more');

  const node = (await thalamus.getScheduleNode({ id: series.id })).node;
  assert.equal(node.resolution, undefined, 'the series node itself was never resolved');
  assert.deepEqual(node.payload.resolutions, { [day0]: 'fired', [day1]: 'fired' });
  assert.equal((await thalamus.getScheduleNode({ id: once.id })).node.resolution, 'fired');

  const health = await thalamus.getRemindersHealth();
  assert.equal(health.recurring, 1);
  assert.equal(health.overdue, 0, "a running series doesn't count as overdue");
});
