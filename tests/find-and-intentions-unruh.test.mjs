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
