// The request log through the REAL server (tests/helpers/boot-server.mjs): every
// way a turn reaches a model leaves one line per request, and a stream's token
// counts reach both logs without reaching the page.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { bootServer, startStubModel, toolCall, sseEvents, waitForValue } from './helpers/boot-server.mjs';
import { startFakeDiscord } from './helpers/fake-discord.mjs';

const WARD = '900000000000000002';
const DM = '900000000000000003';
const textOf = (p) => (p.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
const usage = { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 900 } };

let stub, discord, srv, skipReason = null;

before(async () => {
  stub = await startStubModel((p) => {
    const lastIsTool = (p.messages ?? []).filter((m) => m.role !== 'system').at(-1)?.role === 'tool';
    if (/LOOK_IN_FILES/.test(textOf(p)) && !lastIsTool) return { content: 'Let me look.', usage, toolCalls: [toolCall('use_tool', { name: 'list_files', arguments: { dir: 'tomes' } })] };
    return { content: 'A normal answer.', usage };
  });
  discord = await startFakeDiscord();
  const booted = await bootServer({
    keepOn: ['DISCORD'],
    env: { PROTO_FAMILIAR_DISCORD_API_BASE: discord.apiBase },
    settings: {
      connections: [{ id: 'stub', name: 'stub', provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'stub' }],
      primaryConnectionId: 'stub',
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

const chat = (text, sessionId, over = {}) => srv.post('/api/chat', {
  provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'stub', runToolLoop: true,
  messages: [{ role: 'system', content: 'I am a test familiar.' }, { role: 'user', content: text }],
  userMessage: text, sessionInfo: { sessionId }, ...over,
});
// Oldest first. Waits, because a line is written just after the answer.
const linesOf = (match, n) => waitForValue(async () => {
  const rows = (await srv.get('/api/model-calls?limit=500')).filter(match);
  return rows.length >= n ? rows.reverse() : null;
});

for (const stream of [false, true]) {
  test(`route: a web turn with a tool leaves one line per request (${stream ? 'streamed' : 'whole'})`, async (t) => {
    if (skipReason) return t.skip(skipReason);
    const id = stream ? 's-20260101-strm' : 's-20260101-whol';
    const r = await chat('LOOK_IN_FILES please', id, { stream });
    assert.equal(r.status, 200);
    const rows = await linesOf((e) => e.sessionId === id, 2);
    assert.equal(rows?.length, 2, JSON.stringify(rows));
    for (const e of rows) assert.deepEqual([e.where, e.status, e.in, e.cached, e.out, !!e.stream], ['web', 200, 1000, 900, 10, stream]);
    assert.equal(rows[0].sameStart, null);
    assert.ok(rows[1].sameStart > 0.5 * rows[0].chars, 'the second request starts like the first');
    assert.match(rows[1].changedAt, /^message \d+ of \d+$/);
    const turn = await waitForValue(async () => (await srv.get('/api/turn-diagnostics')).find((e) => e.sessionId === id));
    assert.equal(turn.tokens?.prompt_tokens, 2000, 'the turn log has both rounds');
    assert.equal(turn.tokens?.cached_tokens, 1800);
    const rates = await srv.get('/api/cache-rates');
    const [p] = rates.providers;
    assert.deepEqual([p.provider, p.share, rates.days.length], ['custom', 90, 1], JSON.stringify(rates));
    assert.ok(p.requests >= 2 && p.kept > 0, 'the second request could have come from the cache');
    if (stream) assert.ok(!sseEvents(r.text).some((e) => Array.isArray(e.choices) && e.choices.length === 0), 'the counts stay off the page');
  });
}

for (const stream of [false, true]) {
  test(`route: a request without the tool loop leaves a line too (${stream ? 'streamed' : 'whole'})`, async (t) => {
    if (skipReason) return t.skip(skipReason);
    const id = stream ? 's-20260101-raws' : 's-20260101-raww';
    const r = await chat('Just words.', id, { stream, runToolLoop: false, enrich: false });
    assert.equal(r.status, 200);
    const rows = await linesOf((e) => e.sessionId === id, 1);
    assert.deepEqual([rows?.length, rows?.[0]?.where, rows?.[0]?.cached], [1, 'app request', 900]);
  });
}

test('route: a Discord turn leaves one line per request, with its conversation', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const n = discord.posts.length;
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'LOOK_IN_FILES on discord' });
  assert.ok(await waitForValue(() => discord.posts.slice(n).some((p) => p.content === 'A normal answer.'), 30_000));
  const rows = await linesOf((e) => e.where === 'discord', 2);
  assert.equal(rows?.length, 2, JSON.stringify(rows));
  assert.ok(rows.every((e) => e.sessionId && e.sessionId === rows[0].sessionId && e.cached === 900));
});
