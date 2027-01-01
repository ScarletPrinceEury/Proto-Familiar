// When the butler is worth it (0.14.197). It was offered on every turn and hardly
// used: its description said how it works and never when it pays. Now it does,
// and after a second search in a row the line at the end of the request says it
// once more, where the choice is made.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { bootServer, startStubModel, toolCall } from './helpers/boot-server.mjs';
import { BUTLER_TOOL, FINDERS } from '../src/butler/butler.js';
import { butlerNudge, SEARCHES } from '../src/butler/worth-it.js';
import { RETIRED_LIMITS, takeRetiredLimitsNote } from '../src/self/retired-limits.js';

const NUDGE = /\[App note: that was my second search in a row\./;
const round = (...names) => ({ toolCalls: names.map((n, i) => toolCall(n, { query: `q${i}` })) });
const withButler = [BUTLER_TOOL];
const said = (rounds, over = {}) => !!butlerNudge({ rounds, tools: withButler, ctx: { _butler: {} }, ...over });

test('a second search in a row brings it up once, and only where the butler is', () => {
  assert.equal(said([round('recall')]), false);
  assert.equal(said([round('recall'), round('search_conversation', 'web_search')]), true);
  assert.equal(said([round('recall'), round('web_search'), round('recall')]), false, 'not again after that');
  assert.equal(said([round('save_memory'), round('recall'), round('recall')]), true, 'whatever came before');
  assert.equal(said([round('recall'), round('recall')], { tools: [] }), false, 'not offered, not mentioned');
  assert.equal(said([round('recall'), round('recall')], { tools: undefined }), false);
  assert.equal(said([round('recall'), round('recall')], { ctx: { _butler: { voice: true } } }), false, 'not in a call');
  assert.equal(butlerNudge(), '');
});

test('opening what I already know the address of is not a search, and neither is anything that does something', () => {
  assert.equal(said([round('recall'), round('read_memory_by_id')]), false);
  assert.equal(said([round('intention_list'), round('intention_list')]), false);
  assert.equal(said([round('recall'), round('recall', 'save_memory')]), false);
  assert.equal(said([round('recall'), round('butler'), round('recall')]), false);
  const through = { toolCalls: [toolCall('use_tool', { name: 'schedule_find', args: { query: 'x' } })] };
  assert.equal(said([through, round('recall')]), true, 'through use_tool counts as the tool it runs');
  for (const n of SEARCHES) assert.ok(FINDERS.has(n), `${n} is something the butler can do`);
});

test('the description says when, before it says how', () => {
  const d = BUTLER_TOOL.function.description;
  const when = d.search(/When I send it off/);
  assert.ok(when > 0 && when < d.indexOf('Fetching:') && d.indexOf('Fetching:') < d.indexOf('Putting away:'));
  assert.match(d, /sends our whole chat again/);
  assert.match(d, /One quick look/);
});

test('news about the butler waits until there is one', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-butler-news-'));
  mkdirSync(path.join(dir, 'logs'));
  const s = { file: path.join(dir, 'seen.json'), logsDir: path.join(dir, 'logs') };
  await takeRetiredLimitsNote({ ...s, limits: [] });   // the first run marks nothing
  const seen = () => JSON.parse(readFileSync(s.file, 'utf8')).seen;
  const off = await takeRetiredLimitsNote({ ...s, settings: { butlerEnabled: false } });
  assert.ok(off.includes("take the 'waiting for' off"), 'the other news comes');
  assert.doesNotMatch(off, /butler/i);
  const mine = RETIRED_LIMITS.filter((l) => /butler/i.test(l.text)).map((l) => l.id);
  assert.ok(mine.includes('butler-puts-away') && mine.includes('butler-all-of-them'));
  for (const id of mine) assert.equal(seen()[id], undefined, `${id} isn't ticked off unheard`);
  const on = await takeRetiredLimitsNote({ ...s, settings: { butlerEnabled: true } });
  assert.match(on, /My butler puts things away too/);
  assert.equal(await takeRetiredLimitsNote({ ...s, settings: { butlerEnabled: true } }), '', 'once');
});

// ── Through the real server ─────────────────────────────────────────────────
let stub, srv, skipReason = null;
const conn = (id) => ({ id, name: id, provider: 'custom', baseUrl: stub.url, apiKey: '', model: id });
before(async () => {
  stub = await startStubModel((p) => {
    const turn = (p.messages ?? []).filter((m) => m.role !== 'system');
    const looks = turn.slice(turn.findLastIndex((m) => m.role === 'user')).filter((m) => m.role === 'tool').length;
    return looks < 3 ? { content: null, toolCalls: [toolCall('search_conversation', { query: `kettle ${looks}` })] } : { content: 'Third shelf!' };
  });
  const booted = await bootServer({ settings: {
    connections: [conn('main'), conn('small')], primaryConnectionId: 'main', featureConnections: { butler: 'small' },
    butlerEnabled: true, userName: 'Robin', charName: 'Moss',
  } });
  if (booted.skip) skipReason = booted.skip; else srv = booted;
});
after(async () => { await srv?.stop(); await stub?.close(); });

for (const [how, over, others] of [['whole', {}], ['streamed', { stream: true }], ['with somebody else there', {}, true]]) {
  test(`pipeline, ${how}: it's the last line of one request, and nowhere that stays`, async (t) => {
    if (skipReason) return t.skip(skipReason);
    const from = stub.requests.length, sessionId = `s-20260102-w${how.slice(0, 2)}`;
    const r = await srv.post('/api/chat', {
      provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'main', runToolLoop: true,
      messages: [{ role: 'system', content: 'I am a test familiar.' }, { role: 'user', content: 'Where is the kettle?' }],
      userMessage: 'Where is the kettle?', sessionInfo: { sessionId },
      ...(others ? { sessionAudience: { location: null, participants: [{ id: 'someone', name: 'Sam' }] } } : {}),
      turn: { sessionId, turnId: `${sessionId}-t`, replyMessageId: `${sessionId}-r`, userMessage: { id: `${sessionId}-u`, role: 'user', content: 'Where is the kettle?', timestamp: new Date().toISOString() } },
      ...over,
    });
    assert.equal(r.status, 200);
    const mine = stub.requests.slice(from).filter((p) => p.model === 'main');
    assert.equal(mine.length, 4);
    const offered = mine[0].tools.some((x) => x.function.name === 'butler');
    assert.equal(offered, !others);
    const where = mine.map((p) => p.messages.map((m, i) => (NUDGE.test(String(m.content)) ? i - p.messages.length : 0)).filter(Boolean));
    assert.deepEqual(where, others ? [[], [], [], []] : [[], [], [-1], []]);
    if (!others) assert.ok(mine[2].messages.at(-1).content.trimEnd().endsWith(']') && NUDGE.test(mine[2].messages.at(-1).content.split('\n\n').at(-1)));
    const kept = JSON.stringify(await srv.get(`/api/logs/${sessionId}`));
    assert.ok(kept.includes('kettle 2'), 'the log has the searches');
    assert.doesNotMatch(kept + JSON.stringify(r.json ?? r.text), /second search in a row/);
  });
}
