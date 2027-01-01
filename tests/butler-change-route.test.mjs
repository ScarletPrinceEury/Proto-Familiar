// The butler and things that are already there, through the REAL server with the real
// memory store and calendar behind it (0.14.198). The ids come out of what the
// Familiar really read, so this also holds if a tool words its answer differently.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { bootServer, startStubModel, toolCall } from './helpers/boot-server.mjs';

const ANSWER = 'The fern is watered and the cups are on the third shelf.';
let stub, srv, skipReason = null, n = 0;

before(async () => {
  stub = await startStubModel((p) => {
    const last = (p.messages ?? []).filter((m) => m.role !== 'system').at(-1);
    if (last?.role === 'tool') return { content: 'And one more word.' };
    const orders = /DO (\[.*\])/s.exec(String(last?.content))?.[1];
    return orders ? { content: ANSWER, toolCalls: [toolCall('butler', { answered: true, orders: JSON.parse(orders) })] } : { content: 'A normal answer.' };
  });
  const booted = await bootServer({
    unruh: true, phylactery: true,
    settings: { connections: [{ id: 'main', name: 'main', provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'main' }], primaryConnectionId: 'main', butlerEnabled: true, userName: 'Robin', charName: 'Moss' },
  });
  if (booted.skip) skipReason = booted.skip; else srv = booted;
});
after(async () => { await srv?.stop(); await stub?.close(); });

/** One turn with these orders: what the butler answered, and whether the turn ended on it. */
async function give(orders) {
  const sessionId = 's-20260101-chng', content = `DO ${JSON.stringify(orders)}`, k = ++n;
  const r = await srv.post('/api/chat', {
    provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'main', runToolLoop: true, enrich: true,
    messages: [{ role: 'system', content: 'I am a test familiar.' }, { role: 'user', content }], userMessage: content, sessionInfo: { sessionId },
    turn: { sessionId, turnId: `t${k}`, replyMessageId: `r${k}`, userMessage: { id: `u${k}`, role: 'user', content, timestamp: new Date().toISOString() } },
  });
  assert.equal(r.status, 200, r.text);
  const said = r.json._toolRounds[0].toolResults?.[0]?.content ?? r.json._toolRounds[0].results?.[0]?.content;
  assert.equal(typeof said, 'string', JSON.stringify(r.json._toolRounds[0]).slice(0, 600));
  return { said, ended: r.json._emptyEnd === 'done' };
}
const nodes = async () => { const w = await srv.get('/api/temporal/schedule?limit=200&from=2030-01-01T00:00:00&to=2030-01-31T00:00:00'); return w.nodes; };
const memory = async (id) => { const r = await srv.get(`/api/entity/memories/by-id/${id}`); return r?.ok === false ? null : r?.content ?? r?.memory?.content ?? null; };
const cups = () => fs.readdirSync(path.join(srv.root, 'tomes')).filter((f) => f.endsWith('.json') && !f.startsWith('.')).map((f) => JSON.parse(fs.readFileSync(path.join(srv.root, 'tomes', f), 'utf8'))).filter((t) => t.name === 'Kitchen').flatMap((t) => Object.values(t.entries));
const idIn = (text, start) => { const line = text.split('\n').find((l) => l.startsWith(`- "${start}`)); const id = /(?:\bid[:=]?\s*|\()([a-z0-9]+(?:-[a-z0-9]+)+)\b/.exec(line ?? '')?.[1]; assert.ok(id, `an id for ${start}: ${line}`); return id; };

test('put away, changed, ticked off, taken out: the real stores end up right', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const first = await give([
    { save: 'The cups are on the second shelf.', to: 'memory', about: ['me'] }, { save: 'Hums while cooking.', to: 'memory', about: ['me'] },
    { save: 'The cups: second shelf.', to: 'tome', tome: 'Kitchen', title: 'Blue cups', keywords: ['cups'] },
    { save: 'Water the fern', to: 'task' }, { save: 'Bins out', to: 'task', when: '2030-01-07T19:00', repeats: 'weekly' },
    { save: 'Tea', to: 'reminder', when: '2030-01-08T09:00' }, { save: 'Choir', to: 'event', when: '2030-01-09T18:00', until: '2030-01-09T19:30' },
    { save: 'Ask about the fern', to: 'intention' },
  ]);
  assert.match(first.said, /^Saved\./, first.said);
  const id = Object.fromEntries(['The cups are', 'Hums', 'Water', 'Bins', 'Tea', 'Choir', 'Ask'].map((s) => [s, idIn(first.said, s)]));

  // New words and ticking off: everything right, so the turn ends on it.
  const changed = await give([
    { id: id['The cups are'], to: 'memory', save: 'The cups are on the third shelf.' }, { id: 'Blue cups', to: 'tome', tome: 'Kitchen', save: 'The cups: third shelf.' },
    { id: id.Water, to: 'task', do: 'done' }, { id: id.Bins, to: 'task', do: 'done', day: '2030-01-14' },
    { id: id.Choir, to: 'event', when: '2030-01-10T18:00' }, { id: id.Ask, to: 'intention', save: 'Ask about both ferns', when: 'next talk' },
  ]);
  assert.match(changed.said, /^Ok, all done\./, changed.said);
  assert.equal(changed.ended, true, 'the big model is not asked again');
  assert.equal(await memory(id['The cups are']), 'The cups are on the third shelf.');
  assert.deepEqual(cups().map((e) => e.content), ['The cups: third shelf.']);
  const now = Object.fromEntries((await nodes()).map((x) => [x.id, x]));
  assert.equal(now[id.Choir]?.end, '2030-01-10T19:30:00', 'as long as it was');
  assert.notEqual(now[id.Bins]?.resolution, 'done', 'the series goes on');

  // Not exactly that one: the real stores say so, nothing changes, and I hear about it.
  const off = await give([{ id: 'cups-x0', to: 'memory', do: 'delete' }, { id: 'cups-x0', to: 'task', do: 'done' }, { id: 'cups-x0', to: 'intention', do: 'cancel' }, { id: 'cups', to: 'tome', tome: 'Kitchen', do: 'delete' }]);
  assert.match(off.said, /^None of it worked\./, off.said);
  assert.equal(off.ended, false);
  for (const why of ["there's no memory with that id", "there's no task with that id", 'no entry with that id in "Kitchen"']) assert.ok(off.said.includes(why), `${why}\n${off.said}`);

  // An old one for a new one, and things that go: I read what they were.
  const swap = await give([{ id: id.Tea, to: 'reminder', do: 'delete' }, { save: 'Tea and the biscuits', to: 'reminder', when: '2030-01-08T09:30' }, { id: id.Hums, to: 'memory', do: 'delete' }, { id: id.Ask, to: 'intention', do: 'cancel' }]);
  assert.match(swap.said, /^It's all done, and there's something to look at\./, swap.said);
  assert.equal(swap.ended, false);
  assert.ok(swap.said.includes('It was a reminder for 2030-01-08T09:00:00') && swap.said.includes('It said: "Hums while cooking."'), swap.said);
  const left = (await nodes()).filter((x) => x.type === 'reminder').map((x) => x.label);
  assert.deepEqual(left, ['Tea and the biscuits']);
  assert.equal(await memory(id.Hums), null);

  const log = await srv.get('/api/butler-orders');
  assert.deepEqual([...new Set(log.filter((e) => e.change).map((e) => e.outcome))].sort(), ['changed', 'not changed']);
});
