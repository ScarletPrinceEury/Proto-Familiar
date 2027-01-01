// The butler putting things away, through the REAL server with the real memory store
// and the real calendar behind it: on the web (streamed and whole) and in my human's
// Discord DM. When the answer is complete and everything went in, the big model isn't
// asked a second time; when something didn't, it is.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { bootServer, startStubModel, toolCall, waitForValue } from './helpers/boot-server.mjs';
import { startFakeDiscord } from './helpers/fake-discord.mjs';

const WARD = '900000000000000002', DM = '900000000000000003';
const ANSWER = 'The blue cups it is. Third shelf, behind the jars.';
// Different enough that the memory store doesn't take one for another ("one like it").
const TEXTS = {
  webw: ['- The “blue” cups\tlive on   the third shelf — always.\n\n  1. behind the jars', 'Hums while cooking.', 'Buy cups'],
  webs: ['- Trains to the coast\tleave   at ten — platform 4.\n\n  2. not on “Sundays”', 'Afraid of geese since the lake.', 'Print the tickets'],
  dm: ['- My knitting pattern\tstarts   with a slip knot — then ribs.\n\n  3. in “moss” green', 'Got a new job at the library.', 'Order green wool'],
  plain: ['- The router\tneeds   ten seconds unplugged — count them.\n\n  4. the “left” one', 'Plays bass in a cover band.', 'Call the internet people'],
};
let stub, discord, srv, skipReason = null, n = 0;

const ordersFor = ([mine, theirs, todo], tag) => [
  { save: mine, to: 'memory', about: ['Robin'] }, { save: theirs, to: 'memory', about: ['Sam'] },
  { save: mine, to: 'tome', tome: 'Kitchen', keywords: [`note-${tag}`] }, { save: todo, to: 'task' },
];
before(async () => {
  stub = await startStubModel((p) => {
    const last = (p.messages ?? []).filter((m) => m.role !== 'system').at(-1);
    if (last?.role === 'tool') return { content: 'And one more word.' };
    const [, what, tag] = /(PUT_AWAY|PUT_BADLY|PUT_PLAIN) (\w+)/.exec(String(last?.content)) ?? [];
    if (!what) return { content: 'A normal answer.' };
    const orders = what === 'PUT_BADLY' ? [{ save: 'Tea', to: 'event', when: 'tonight' }] : ordersFor(TEXTS[tag], tag);
    return { content: ANSWER, toolCalls: [toolCall('butler', { orders, ...(what === 'PUT_PLAIN' ? {} : { answered: true }) })] };
  });
  discord = await startFakeDiscord();
  const booted = await bootServer({
    keepOn: ['DISCORD'], unruh: true, phylactery: true,
    // An install that has been running a while and hasn't heard the news yet.
    files: { 'tomes/.retired-limits-seen.json': { seen: {} } },
    env: { PROTO_FAMILIAR_DISCORD_API_BASE: discord.apiBase },
    settings: {
      connections: [{ id: 'main', name: 'main', provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'main' }], primaryConnectionId: 'main',
      butlerEnabled: true, userName: 'Robin', charName: 'Moss',
      discordEnabled: true, discordBotToken: 'test-token', discordWardUserId: WARD,
    },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
  if (!await Promise.race([discord.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 20_000))])) skipReason = 'the gateway never identified';
});
after(async () => { await srv?.stop(); await discord?.close(); await stub?.close(); });

const chat = (content, sessionId, over = {}) => srv.post('/api/chat', {
  provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'main', runToolLoop: true, enrich: true,
  messages: [{ role: 'system', content: 'I am a test familiar.' }, { role: 'user', content }], userMessage: content, sessionInfo: { sessionId },
  turn: { sessionId, turnId: `t${++n}`, replyMessageId: `r${n}`, userMessage: { id: `u${n}`, role: 'user', content, timestamp: new Date().toISOString() } }, ...over,
});
const asked = (from) => stub.requests.slice(from).filter((p) => (p.tools ?? []).some((t) => t.function.name === 'butler') || p.messages.some((m) => m.role === 'tool'));
const sessionLog = (id) => { const dir = path.join(srv.root, 'logs'); const f = fs.readdirSync(dir).find((x) => x.includes(id)); return f ? JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) : null; };

/** Every memory, whole; and the tome note. */
async function stored(tag, where) {
  const { memories = [] } = await srv.get('/api/entity/memories') ?? {};
  const rows = JSON.stringify(await Promise.all(memories.map((m) => srv.get(`/api/entity/memories/by-id/${m.id}`))));
  for (const words of TEXTS[tag].slice(0, 2)) assert.equal(rows.split(JSON.stringify(words).slice(1, -1)).length, 2, `${where}: ${words}, once and word for word\n${rows}`);
  const tomes = fs.readdirSync(path.join(srv.root, 'tomes')).filter((f) => f.endsWith('.json') && !f.startsWith('.')).map((f) => JSON.parse(fs.readFileSync(path.join(srv.root, 'tomes', f), 'utf8')));
  const entry = Object.values(tomes.find((t) => t.name === 'Kitchen')?.entries ?? {}).find((e) => JSON.stringify(e).includes(`note-${tag}`));
  assert.equal(entry?.content, TEXTS[tag][0], where);
}

for (const stream of [false, true]) {
  test(`web, ${stream ? 'streamed' : 'whole'}: one request, one reply, and everything is where it belongs`, async (t) => {
    if (skipReason) return t.skip(skipReason);
    const tag = stream ? 'webs' : 'webw', id = `s-20260101-${tag}`, from = stub.requests.length;
    const r = await chat(`PUT_AWAY ${tag}`, id, { stream });
    assert.equal(r.status, 200);
    assert.equal(asked(from).length, 1, 'the big model was asked once');
    assert.equal(/My butler puts things away too/.test(JSON.stringify(asked(from)[0].messages)), !stream, 'the news about the butler comes once, on the first turn');
    assert.doesNotMatch(r.text ?? '', /one more word|_roundCapHit|_unbackedClaim/);
    if (stream) assert.match(r.text, /_toolRound[^]*data: \[DONE\]/);
    else assert.deepEqual([r.json._emptyEnd, r.json._toolRounds[0].content, r.json.choices[0].message.content], ['done', ANSWER, '']);
    assert.match(r.text, /Saved\.\\n- /);
    await stored(tag, tag);
    const log = await waitForValue(() => { const l = sessionLog(id); return l?.messages?.some((m) => m.role === 'tool') ? l : null; });
    assert.deepEqual(log.messages.map((m) => [m.role, m.kind ?? null]), [['user', null], ['assistant', null], ['tool', null]], 'nothing cut off, nothing empty behind it');
    const line = await waitForValue(() => fs.readFileSync(path.join(srv.root, 'logs', 'turn-tools.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find((e) => e.sessionId === id));
    assert.equal(line.endedOnFiling, true);
    const orders = (await srv.get('/api/butler-orders')).filter((e) => e.sessionId === id);
    assert.deepEqual(orders.map((e) => e.save).sort(), ['memory', 'memory', 'task', 'tome']);
  });
}

test("Discord: my human's DM gets the answer once", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const from = stub.requests.length;
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'Robin', content: 'PUT_AWAY dm' });
  assert.ok(await waitForValue(async () => discord.posts.find((m) => m.content.includes(ANSWER)), 20_000), 'the reply came');
  assert.ok(await waitForValue(async () => (await srv.get('/api/butler-orders')).filter((e) => e.surface === 'discord').length === 4));
  await waitForValue(() => (/\[discord\] replied in/.test(srv.log()) ? 1 : null));
  assert.equal(asked(from).length, 1);
  assert.equal(discord.posts.filter((m) => m.content.includes(ANSWER)).length, 1);
  assert.ok(!discord.posts.some((m) => /one more word/.test(m.content)));
  await stored('dm', 'discord');
});

test("something didn't go in, or the answer wasn't complete: the next message is asked for", async (t) => {
  if (skipReason) return t.skip(skipReason);
  for (const [say, why] of [['PUT_BADLY x', /That didn't go in\.\\?n?[^]*when says \\*"tonight/], ['PUT_PLAIN plain', /Saved\./]]) {
    const from = stub.requests.length;
    const r = await chat(say, `s-20260101-${say.slice(4, 7).toLowerCase()}`, { stream: true });
    assert.match(r.text, /one more word/, say);
    const [, second] = asked(from);
    assert.match(JSON.stringify(second.messages), why, say);
  }
});
