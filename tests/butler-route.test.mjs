// The butler through the REAL server: a turn that sends it off, on the web
// (streamed and whole) and in my human's Discord DM, with real lookups over the
// copy's own files. Two models answer on one stub: "main" is the Familiar's,
// "small" the butler's.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { bootServer, startStubModel, toolCall, waitForValue } from './helpers/boot-server.mjs';
import { startFakeDiscord } from './helpers/fake-discord.mjs';

const WARD = '900000000000000002';
const DM = '900000000000000003';
const SHELF = 'The blue kettle lives on the third shelf.\n\n1. behind the jars\n2. next to the “good” cups — always.';
const lastOf = (p) => (p.messages ?? []).filter((m) => m.role !== 'system').at(-1);
const names = (p) => (p.tools ?? []).map((t) => t.function.name);
const conn = (id) => ({ id, name: id, provider: 'custom', baseUrl: stub.url, apiKey: '', model: id });

let stub, discord, srv, skipReason = null;

before(async () => {
  stub = await startStubModel((p) => {
    const last = lastOf(p);
    if (p.model === 'small') {
      if (last?.role !== 'tool') return { content: null, toolCalls: [toolCall('search_conversation', { query: 'blue kettle' }), toolCall('save_to_tome', { title: 'x', content: 'x', keys: ['x'] })] };
      const mark = /\[(r\d+)\] - \[Me[^\n]*third shelf/.exec((p.messages ?? []).map((m) => m.content).join('\n'))?.[1];
      return { content: null, toolCalls: [toolCall('hand_back', { bring: [mark ?? 'r1'], note: 'The one about the shelf.' })] };
    }
    if (/SEND_THE_BUTLER/.test(String(last?.content)) && last.role === 'user') return { content: 'One moment.', toolCalls: [toolCall('butler', { orders: [{ task: 'where the blue kettle lives' }] })] };
    if (last?.role === 'tool') return { content: 'Third shelf!' };
    if (/WHERE_IS_IT/.test(String(last?.content))) return { content: SHELF };
    return { content: 'A normal answer.' };
  });
  discord = await startFakeDiscord();
  const booted = await bootServer({
    keepOn: ['DISCORD'],
    env: { PROTO_FAMILIAR_DISCORD_API_BASE: discord.apiBase },
    settings: {
      connections: [conn('main'), conn('small')], primaryConnectionId: 'main', featureConnections: { butler: 'small' },
      butlerEnabled: true, userName: 'Robin', charName: 'Moss',
      discordEnabled: true, discordBotToken: 'test-token', discordWardUserId: WARD,
    },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
  const connected = await Promise.race([discord.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 20_000))]);
  if (!connected) skipReason = 'the gateway never identified';
});

after(async () => {
  await srv?.stop();
  await discord?.close();
  await stub?.close();
});

let turns = 0;
const chat = (history, sessionId, over = {}) => srv.post('/api/chat', {
  provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'main', runToolLoop: true,
  messages: [{ role: 'system', content: 'I am a test familiar.' }, ...history],
  userMessage: history.at(-1).content, sessionInfo: { sessionId },
  turn: {
    sessionId, turnId: `${sessionId}-t${++turns}`, replyMessageId: `${sessionId}-r${turns}`,
    userMessage: { id: `${sessionId}-u${turns}`, role: 'user', content: history.at(-1).content, timestamp: new Date().toISOString() },
  }, ...over,
});
const user = (content) => ({ role: 'user', content });
const butlerResult = (from) => stub.requests.slice(from).filter((p) => p.model === 'main').flatMap((p) => p.messages ?? [])
  .find((m) => m.role === 'tool' && /blue kettle lives/.test(String(m.content)))?.content;

function checkOrder(from, where) {
  const small = stub.requests.slice(from).filter((p) => p.model === 'small');
  assert.equal(small.length, 2, `${where}: a search and hand_back`);
  assert.equal(small[0].messages.length, 2, 'the butler gets the order, not the conversation');
  assert.ok(!JSON.stringify(small[0].messages).includes('SEND_THE_BUTLER'));
  assert.ok(!small.some((p) => p.messages.some((m) => 'name' in m && m.role === 'user')), "my human's name isn't on the order");
  assert.ok(!names(small[0]).some((n) => /save|butler|update|use_tool/.test(n)), names(small[0]).join(' '));
  const refused = small[1].messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.ok(refused.some((c) => /^Error: there is no tool save_to_tome here/.test(c)), 'a save it tries never runs');
  const back = butlerResult(from);
  assert.ok(back, `${where}: the result reached the Familiar`);
  assert.match(back, /^Found 1 thing for "where the blue kettle lives" \[where-the-blue-kettle-[a-z0-9]{2}\]\./);
  assert.ok(back.includes(SHELF), `${where}: word for word\n${back}`);
}

for (const stream of [false, true]) {
  test(`web, ${stream ? 'streamed' : 'whole'}: the order runs on its own connection and the original comes back`, async (t) => {
    if (skipReason) return t.skip(skipReason);
    const seed = `s-20260101-see${stream ? 'a' : 'b'}`;
    assert.equal((await chat([user('WHERE_IS_IT')], seed)).status, 200);
    const from = stub.requests.length;
    const r = await chat([user('SEND_THE_BUTLER')], `s-20260101-bt${stream ? 'st' : 'wh'}`, { stream });
    assert.equal(r.status, 200);
    assert.match(r.text ?? JSON.stringify(r.json), /Third shelf!/);
    checkOrder(from, 'web');
    const entry = await waitForValue(async () => (await srv.get('/api/butler-orders')).find((e) => e.sessionId === `s-20260101-bt${stream ? 'st' : 'wh'}`));
    assert.deepEqual([entry.outcome, entry.connection, entry.surface, entry.brought], ['found', 'small', 'web', 1]);
  });
}

test("Discord: my human's own DM has it, and it brings the original", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const from = stub.requests.length;
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'Robin', content: 'SEND_THE_BUTLER' });
  assert.ok(await waitForValue(async () => discord.posts.find((m) => /Third shelf!/.test(m.content)), 20_000), 'the reply came');
  checkOrder(from, 'discord');
});

test('two turns offer the same tools and start the same', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const from = stub.requests.length;
  await chat([user('Hello there.')], 's-20260101-same');
  await chat([user('Hello there.'), { role: 'assistant', content: 'A normal answer.' }, user('And again.')], 's-20260101-same');
  const [a, b] = stub.requests.slice(from).filter((p) => p.model === 'main' && names(p).length);
  assert.ok(names(a).includes('butler'), names(a).join(' '));
  assert.equal(JSON.stringify(a.tools), JSON.stringify(b.tools));
  assert.equal(JSON.stringify(a.messages[0]), JSON.stringify(b.messages[0]));
});

test('someone else reading along: no butler', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const from = stub.requests.length;
  await chat([user('Hello from the two of us.')], 's-20260101-both', { sessionAudience: { location: null, participants: [{ id: 'someone', name: 'Sam' }] } });
  const main = stub.requests.slice(from).filter((p) => p.model === 'main');
  assert.ok(main.length);
  assert.ok(!main.some((p) => names(p).includes('butler') || /\bbutler\b/.test(JSON.stringify(p.messages))));
});

test('called anyway with someone reading along: nothing runs', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const from = stub.requests.length;
  await chat([user('SEND_THE_BUTLER')], 's-20260101-anyw', { sessionAudience: { location: null, participants: [{ id: 'someone', name: 'Sam' }] } });
  const said = stub.requests.slice(from).flatMap((p) => p.messages ?? []).filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(said[0], /^My butler only runs when it's just Robin and me/);
  assert.ok(!stub.requests.slice(from).some((p) => p.model === 'small'));
});
