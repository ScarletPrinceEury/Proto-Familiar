// A reflection that spends its whole answer on thinking, end to end (0.14.190):
// the real loop in a real server with a real Unruh and a stub model. It asks
// once, with room and at the connection's thinking level, writes down that it
// didn't finish, and says when it tries again.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-reflection-'));
const dbPath = path.join(tmp, 'unruh.db');
process.env.UNRUH_DB_PATH = dbPath;
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
const thalamus = await import('../thalamus.js');
const { bootServer, startStubModel, waitForValue } = await import('./helpers/boot-server.mjs');

let model, srv, skipReason = null;

before(async () => {
  await thalamus.startThalamus();
  const made = await thalamus.setIntention({ what: 'I draw up a list of bridges', trigger: { kind: 'free_time' } });
  if (!made?.ok) { skipReason = `Unruh not connected (${made?.error})`; return; }
  await thalamus.shutdownUnruh?.();
  model = await startStubModel(() => ({ content: '', reasoning: 'Let me think about all of this', finish: 'length' }));
  const now = Date.now();
  const booted = await bootServer({
    unruh: true, dbPath, keepOn: ['PONDERING'],
    files: { 'tomes/.surface-events.json': { last_reflection_at: 0, events: Array.from({ length: 6 }, (_, i) => ({
      id: `e-${i}`, task_id: `t-${i}`, task_label: `Task ${i}`, offered_at: now - 7200_000, raised: true, outcome: 'ignored', outcome_at: now - 3600_000,
    })) } },
    settings: {
      connections: [{ id: 's', name: 's', provider: 'custom', baseUrl: model.url, apiKey: '', model: 'stub', reasoningEffort: 'high' }],
      primaryConnectionId: 's', charName: 'Robin',
    },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
});
after(async () => {
  await srv?.stop(); await model?.close();
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('a reflection that runs out of room is written down as not finished, with when it tries again', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const row = await waitForValue(async () => (await srv.get('/api/reflection-events'))?.[0], 45_000);
  assert.ok(row, srv.log().split('\n').filter((l) => /ponder|Unruh/i.test(l)).slice(-6).join(' | '));
  assert.equal(row.failed, true);
  assert.equal(row.retryInMs, 5 * 60_000);
  assert.match(row.error, /\S/);
  assert.equal(model.requests.length, 1);
  assert.equal(model.requests[0].max_tokens, 16_000);
  assert.equal(model.requests[0].reasoning_effort, 'high');
  assert.match(await waitForValue(() => srv.log().match(/\[pondering\].*next try in 5 min/)?.[0]), /next try/);
});
