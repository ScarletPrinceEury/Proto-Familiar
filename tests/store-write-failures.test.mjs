// A write to the memory store that didn't happen never reads as done (0.14.198).
// The store answers a failed change with a sentence ("Update failed: no memory with
// id …") or refuses the arguments. Neither throws, so every wrapper said ok: true,
// and the Familiar was told "ok" about a memory that never changed.

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';
const thalamus = await import('../thalamus.js');
const { executeToolCall, initCerebellumTools } = await import('../cerebellum.js');
const { mcpToolError } = await import('../phylactery-result.js');

const text = (t, more = {}) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t) }], ...more });
const answerWith = (result) => thalamus.__setPhylacteryClientForTest({ callTool: async ({ name }) => (name === 'snapshot_create' ? text({ ok: true, id: 'snap-1' }) : result) });

const WRITES = {
  moveMemoryDate: { id: 'a-b2', date: '2026-01-05' }, updateMemoryById: { id: 'a-b2', content: 'x' }, deleteMemoryById: { id: 'a-b2' },
  updateMemory: { granularity: 'daily', date: '2026-01-05', content: 'x' }, deleteMemory: { granularity: 'daily', date: '2026-01-05' },
  createGraphNode: { label: 'Tea' }, createGraphEdge: { fromId: 'a', toId: 'b', type: 'likes' }, updateGraphNode: { id: 'a', label: 'x' }, deleteGraphNode: { id: 'a' },
  updateGraphEdge: { id: 'a', type: 'x' }, deleteGraphEdge: { id: 'a' }, restoreSnapshot: { snapshotId: 'a' },
  rewriteIdentitySection: { category: 'self', filename: 'a.md', section: 'x', content: 'y' }, deleteIdentitySection: { category: 'self', filename: 'a.md', section: 'x' }, setIdentityFile: { category: 'self', filename: 'a.md', content: 'x' },
};

test('whatever shape the store says no in, no write reads as done', async () => {
  for (const [fn, args] of Object.entries(WRITES)) {
    for (const [no, why] of [
      [text("Update failed: no memory with id 'a-b2'"), /no memory with id/], [text('Delete failed: not there'), /not there/], [text({ ok: false, error: 'not found' }), /not found/],
      [text('1 validation error for the arguments', { isError: true }), /validation error/],
    ]) {
      answerWith(no);
      const r = await thalamus[fn](args);
      assert.equal(r.ok, false, `${fn}: ${no.content[0].text}`);
      assert.match(r.error, why, fn);
    }
    answerWith(text({ ok: true }));
    assert.equal((await thalamus[fn](args)).ok, true, `${fn} when it worked`);
  }
});

test('a write that worked and answers in a sentence is done', async () => {
  for (const [fn, said] of [['updateMemoryById', 'Memory updated. (Snapshot created before change.)'], ['deleteMemoryById', 'Memory deleted: failed-batch-x7. (Snapshot created before deletion.)'], ['updateGraphNode', 'Node updated. (Snapshot created before change.)']]) {
    answerWith(text(said));
    assert.equal((await thalamus[fn](WRITES[fn])).ok, true, said);
  }
  assert.equal(mcpToolError(text('The update failed once, then went through.')), null);
});

test('the Familiar reads that it didn\'t work, not "ok"', async () => {
  initCerebellumTools({});
  answerWith(text("Update failed: no memory with id 'tea-tin-x7'"));
  const changed = await executeToolCall('update_memory_by_id', JSON.stringify({ id: 'tea-tin-x7', content: 'Third shelf.' }), { wardPrivate: true });
  assert.ok(!/^ok\b/i.test(changed) && /no memory with id/.test(changed), changed);
  answerWith(text("Delete failed: no memory with id 'tea-tin-x7'"));
  const deleted = await executeToolCall('delete_memory_by_id', JSON.stringify({ id: 'tea-tin-x7' }), { wardPrivate: true });
  assert.ok(!/^ok\b/i.test(deleted) && /no memory with id/.test(deleted), deleted);
});

test('identity refusals still bring the headings that are there', async () => {
  answerWith(text({ ok: false, error: 'no such section', code: 'section_missing', headings: ['Tea', 'Moss'] }));
  const r = await thalamus.rewriteIdentitySection(WRITES.rewriteIdentitySection);
  assert.deepEqual([r.ok, r.code, r.headings], [false, 'section_missing', ['Tea', 'Moss']]);
});
