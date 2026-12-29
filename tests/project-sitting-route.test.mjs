// A sitting on one of my projects, end to end (0.14.171): the real pondering
// loop in a real server, a real Unruh, and a stub model that does the work,
// writes down how it ended, and hears about it in my next chat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-sitting-'));
const dbPath = path.join(tmp, 'unruh.db');
process.env.UNRUH_DB_PATH = dbPath;
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
const thalamus = await import('../thalamus.js');
const { bootServer, startStubModel, toolCall, waitForValue } = await import('./helpers/boot-server.mjs');

const textOf = (p) => (p.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
const names = (p) => (p.tools ?? []).map((t) => t.function?.name);
let model, srv, projectId, skipReason = null;
const seen = { sitting: [], chat: [] };

before(async () => {
  await thalamus.startThalamus();
  const made = await thalamus.setIntention({ what: 'I draw up a list of the bridges in town', why: 'I keep losing count', trigger: { kind: 'free_time' }, source: 'pondering' });
  if (!made?.ok) { skipReason = `Unruh not connected (${made?.error})`; return; }
  projectId = made.id;
  await thalamus.shutdownUnruh?.();

  model = await startStubModel((p) => {
    if (names(p).includes('sitting_result')) {
      seen.sitting.push(p);
      if (seen.sitting.length === 1) return { content: 'Right, the list.', toolCalls: [toolCall('create_tome', { name: 'Bridges in town', description: 'Every bridge I know of' })] };
      if (seen.sitting.length === 2) return { content: null, toolCalls: [toolCall('sitting_result', { id: projectId, outcome: 'done', note: 'All nine are in the tome Bridges in town.' })] };
      return { content: 'Nine bridges. Done.' };
    }
    seen.chat.push(p);
    return { content: 'Hello you.' };
  });
  const booted = await bootServer({
    unruh: true, dbPath, keepOn: ['PONDERING', 'NEXT_CONTACT'],
    settings: { connections: [{ id: 's', name: 's', provider: 'custom', baseUrl: model.url, apiKey: '', model: 'stub' }], primaryConnectionId: 's', charName: 'Robin' },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
});
after(async () => {
  await srv?.stop(); await model?.close();
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('the loop gives me a sitting, the work really runs, and the project closes', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const row = await waitForValue(async () => (await srv.get('/api/project-sittings'))?.[0], 45_000);
  assert.ok(row, `a sitting ran: ${srv.log().split('\n').filter((l) => /sitting|ponder|Unruh/i.test(l)).slice(-6).join(' | ')}`);
  assert.deepEqual(row.results.map((r) => [r.id, r.outcome]), [[projectId, 'done']]);
  assert.deepEqual(row.tools, ['create_tome']);
  const brief = textOf(seen.sitting[0]);
  assert.match(brief, new RegExp(`- \\(${projectId}\\) I draw up a list of the bridges in town — I keep losing count`));
  assert.ok(!names(seen.sitting[0]).includes('reach_out_to_ward'));
  assert.match(textOf(seen.sitting[2]), /Done, and off my list/);
  const tomes = await srv.get('/api/tomes');
  assert.ok(JSON.stringify(tomes).includes('Bridges in town'), 'the tool it called really ran');
});

test('my next chat with my human opens with what I got done, once', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const say = () => srv.post('/api/chat', {
    provider: 'custom', apiKey: '', model: 'stub', baseUrl: model.url, stream: false, enrich: true, runToolLoop: false,
    messages: [{ role: 'user', content: 'hi, I\'m back' }], userMessage: 'hi, I\'m back', sessionAudience: 'ward-private',
  });
  const r = await say().catch((err) => ({ status: 0, text: `${err.cause?.code ?? err} | ${srv.log().split('\n').filter(Boolean).slice(-14).join('\n')}` }));
  assert.equal(r.status, 200, r.text);
  assert.match(textOf(seen.chat.at(-1)), /\[What I worked on since we last talked\]\n- finished: I draw up a list of the bridges in town — All nine are in the tome/);
  await say();
  assert.doesNotMatch(textOf(seen.chat.at(-1)), /What I worked on since/);
});
