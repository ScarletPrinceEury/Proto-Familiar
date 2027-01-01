// Changing an intention I already hold (0.14.196). One turned into something else
// kept the old one's "waiting for" and progress note, nobody said so, and only a
// sitting could take them off. Clearing them on every change would have lost the
// notes of every project that's only reworded, so the app says what's still on it
// and I take it off myself.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-intention-change-'));
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const thalamus = await import('../thalamus.js');
const { executeToolCall } = await import('../cerebellum.js');
const { sortProjects } = await import('../src/pondering/project-sitting.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const NOTE = 'Two of seven merged, the rest is in the blue folder.';
const WAITS = 'the library\'s answer';
const set = async (args) => { const r = await executeToolCall('intention_set', JSON.stringify(args), { wardPrivate: true }); return typeof r === 'string' ? r : r.text ?? r.content ?? JSON.stringify(r); };
const read = async (id) => (await thalamus.listIntentions({ ids: [id] })).intentions[0];
async function waitingProject(t) {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return null; }
  const { id } = await thalamus.setIntention({ what: 'Sort the notes on bridges', why: 'They are everywhere.', trigger: { kind: 'free_time' } });
  await thalamus.recordSitting({ id, outcome: 'blocked', note: NOTE, blocked_on: WAITS });
  return id;
}

test('pipeline: a reworded one keeps its note, and I hear what is still on it', async (t) => {
  const id = await waitingProject(t); if (!id) return;
  const out = await set({ id, what: 'Sort all my notes on bridges, the blue folder first' });
  assert.match(out, new RegExp(`Changed \\(id: ${id}\\)\\.`));
  assert.ok(out.includes(`waiting for "${WAITS}"`) && out.includes(`where I got to: "${NOTE}"`), out);
  assert.match(out, /clear takes it off/);
  const now = await read(id);
  assert.deepEqual([now.note, now.blocked_on], [NOTE, WAITS], 'nothing is deleted behind my back');
});

test('pipeline: an empty field is not a wish to delete anything', async (t) => {
  const id = await waitingProject(t); if (!id) return;
  for (const filler of [{ note: '', waiting_for: '' }, { clear: [] }, { clear: '' }, { clear: null }, { why: '' }]) await set({ id, what: 'Sort the notes', ...filler });
  const now = await read(id);
  assert.deepEqual([now.note, now.blocked_on, now.why], [NOTE, WAITS, 'They are everywhere.']);
});

test('pipeline: clear takes off what I name, says what it was, and the project gets sittings again', async (t) => {
  const id = await waitingProject(t); if (!id) return;
  const open = async () => sortProjects((await thalamus.listIntentions({ limit: 500 })).intentions).open.some((p) => p.id === id);
  assert.equal(await open(), false);
  const out = await set({ id, clear: ['waiting_for'] });
  assert.ok(out.includes(`Taken off: waiting for "${WAITS}"`), out);
  assert.doesNotMatch(out, /Still on it/);
  const now = await read(id);
  assert.deepEqual([now.note, now.blocked_on, now.what], [NOTE, null, 'Sort the notes on bridges']);
  assert.equal(await open(), true);

  const both = await set({ id, what: 'Look for a bigger folder', trigger: { kind: 'at', at: '2030-01-04T09:00' }, clear: ['note', 'waiting_for'] });
  assert.ok(both.includes(`Taken off: where I got to: "${NOTE}"`) && !both.includes('waiting for'), both);
  assert.equal((await read(id)).note, null);
  assert.match(await set({ id, clear: 'note' }), /There was nothing there to take off/);
});

test('pipeline: what can\'t be changed this way is said, and a word clear doesn\'t know changes nothing', async (t) => {
  const id = await waitingProject(t); if (!id) return;
  assert.match(await set({ id, what: 'Sort the notes', clear: ['what', 'note'] }), /wasn't changed: clear takes waiting_for and note, not what\./);
  const now = await read(id);
  assert.deepEqual([now.what, now.note], ['Sort the notes on bridges', NOTE]);
  const out = await set({ id, why: 'So I find them.', refs: ['tea-tin-x7'], condition: { unresolvedRefs: true } });
  assert.match(out, /Not changed: refs, condition\./);
  assert.doesNotMatch(out, /Still on it/, 'a new why changes nothing about the rest');
  assert.match(await set({ id, trigger: { kind: 'at', at: '2030-02-01T09:00' } }), /Still on it: waiting for "the library's answer"\./);
});
