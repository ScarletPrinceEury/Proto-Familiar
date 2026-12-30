// Route-level Discord tests: the REAL server.js (isolated copy) with its
// gateway connected to a fake Discord (tests/helpers/fake-discord.mjs) and a
// stub model. A ward DM goes through handleTurn end to end: the tool loop, the
// turn record, round words posted as they come, !new, and rollover.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { bootServer, startStubModel, toolCall } from './helpers/boot-server.mjs';
import { startFakeDiscord } from './helpers/fake-discord.mjs';

const WARD = '900000000000000002';
const DM = '900000000000000003';
const NOTE = JSON.stringify({ active_intent: 'I was chatting with my human on Discord.', open_threads: [], covered: ['files', 'the garden'] });
const textOf = (p) => (p.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
const lastUser = (p) => [...(p.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
const SHELF = "Oak, and two brackets.\n\nI've saved the same note twice before, so measure first.";
const lastIsTool = (p) => (p.messages ?? []).filter((m) => m.role !== 'system').at(-1)?.role === 'tool';

let stub;
let discord;
let srv;
let skipReason = null;

before(async () => {
  stub = await startStubModel((p) => {
    const all = textOf(p);
    const said = String(lastUser(p));
    if (/writing my note for next time|reading back our conversation/.test(all)) return { content: NOTE };
    if (/too big for me/.test(all)) return { content: 'Okay, this one got huge. Fresh page, and I am bringing my notes.' };
    if (/^FILE_AND_DONE/.test(said)) {
      return lastIsTool(p) ? { content: '', reasoning: 'THINKING_OUT_LOUD there is no new message here.' }
        : { content: 'That fits, noted.', toolCalls: [toolCall('save_to_tome', { title: 'The shelf', content: 'Oak fits.', keys: ['shelf'] })] };
    }
    if (lastIsTool(p)) return { content: 'Found them.' };
    if (/^SHELF_/.test(said)) {
      if (!/\[App note: my reply above/.test(all)) return { content: SHELF };
      return { content: /^SHELF_PAST/.test(said) ? '[as is]' : 'That note had not gone in yet, though.' };
    }
    if (/BIG_HISTORY/.test(all) && /compost/.test(said)) {
      return { status: 400, json: { error: { message: "This model's maximum context length is 131072 tokens. However, you requested 190000 tokens." } } };
    }
    if (/RELAY_NICK/.test(said)) return { content: null, toolCalls: [toolCall('use_tool', { name: 'relay_message', arguments: { to: 'Moth', message: 'Soup is on at seven.' } })] };
    if (/RELAY_TURN/.test(said)) return { content: null, toolCalls: [toolCall('use_tool', { name: 'relay_message', arguments: { to: 'Sam', message: 'Bring the clay bag on Tuesday.' } })] };
    if (/DISCORD_TOOL_TURN/.test(said)) return { content: 'Let me check my files.', toolCalls: [toolCall('use_tool', { name: 'list_files', arguments: { dir: 'tomes' } })] };
    if (/compost/.test(said)) return { content: 'Compost answer.' };
    return { content: 'A normal answer.' };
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
  if (!connected) skipReason = `the gateway never identified: ${srv.log().split('\n').filter((l) => /\[discord\]/.test(l)).slice(-5).join(' | ')}`;
});

after(async () => {
  await srv?.stop();
  await discord?.close();
  await stub?.close();
});

async function say(content, expectPosts) {
  const before = discord.posts.length;
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content });
  const ok = await discord.waitForPosts(before + expectPosts, 30_000);
  return { ok, posts: discord.posts.slice(before).map((p) => p.content) };
}

async function waitFor(fn, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 200)); }
  return null;
}

test('discord route: a ward DM tool turn posts its words as it goes and keeps the tool round', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const r = await say('DISCORD_TOOL_TURN look in my files', 2);
  assert.ok(r.ok, `two posts arrived: ${JSON.stringify(r.posts)} | ${srv.log().split('\n').filter((l) => /\[discord\]/.test(l)).slice(-4).join(' | ')}`);
  assert.deepEqual(r.posts, ['Let me check my files.', 'Found them.'], 'the round\'s words, then the answer');
  const active = await srv.get('/api/session/active');
  const log = srv.readLog(active.sessionId);
  const carrier = log.messages.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length);
  assert.ok(carrier, 'the tool round is in the record');
  assert.equal(carrier.content, 'Let me check my files.');
  assert.ok(log.messages.some((m) => m.role === 'tool' && /\.json/.test(m.content)), 'with the real tool\'s result');
});

test('discord route: !new starts a fresh conversation, and my note lands in it', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const before = (await srv.get('/api/session/active'))?.sessionId;
  const r = await say('!new', 1);
  assert.ok(r.ok);
  assert.equal(r.posts[0], 'Started a fresh conversation. The last one is going to memory.');
  const after = (await srv.get('/api/session/active'))?.sessionId;
  assert.ok(after && after !== before, 'the shared pointer moved');
  const note = await waitFor(() => (srv.hasLog(after) ? srv.readLog(after).messages.find((m) => m.noteType === 'handoff') : null));
  assert.ok(note, `the handoff note landed in the new conversation. It holds: ${JSON.stringify(srv.hasLog(after) ? srv.readLog(after).messages.map((m) => [m.role, m.noteType ?? null]) : 'no log')}. Server: ${srv.log().split('\n').slice(-25).join('\n')}`);
  assert.ok(srv.readLog(before).endedAt, 'the old one was ended');
});

test('discord route: a turn too big for the model rolls over and is answered in the fresh conversation', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const first = await say('remember BIG_HISTORY please', 1);
  assert.ok(first.ok);
  const old = (await srv.get('/api/session/active'))?.sessionId;
  const r = await say('and the compost?', 2);
  assert.ok(r.ok, JSON.stringify(r.posts));
  assert.match(r.posts[0], /got huge\. Fresh page/, 'my line first');
  assert.equal(r.posts[1], 'Compost answer.', 'then the message is answered in the new conversation');
  const now = (await srv.get('/api/session/active'))?.sessionId;
  assert.ok(now && now !== old);
  assert.equal(srv.readLog(old).messages.at(-1).noteType, 'rollover');
  assert.ok(srv.readLog(now).messages.some((m) => m.role === 'user' && m.content === 'and the compost?'), 'the message was carried over');
});

test('discord route: a reply that sounds like a save goes out whole (0.14.175)', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const past = await say('SHELF_PAST what do you think about the shelf?', 1);
  await new Promise((r) => setTimeout(r, 1500));   // nothing else may follow it
  assert.deepEqual(discord.posts.slice(-1).map((p) => p.content), past.posts);
  assert.deepEqual(past.posts, [SHELF]);
  const open = await say('SHELF_OPEN and now?', 1);
  assert.equal(open.posts.join('\n\n'), `${SHELF}\n\nThat note had not gone in yet, though.`);
  const active = await srv.get('/api/session/active');
  const said = await waitFor(() => { const m = srv.readLog(active.sessionId).messages.filter((x) => x.role === 'assistant' && /brackets/.test(x.content ?? '')); return m.length >= 2 ? m : null; });
  assert.equal(said?.[0].content, SHELF, 'the conversation keeps it whole too');
});

test('discord route: I answered and filed something, then had nothing to add: one post, no thinking (0.14.176)', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const n = stub.requests.length;
  const r = await say('FILE_AND_DONE what do you think?', 1);
  await new Promise((done) => setTimeout(done, 2000));   // nothing else may follow it
  assert.deepEqual(r.posts, ['That fits, noted.']);
  assert.deepEqual(discord.posts.slice(-1).map((p) => p.content), r.posts);
  assert.equal(stub.requests.slice(n).filter((p) => /FILE_AND_DONE/.test(lastUser(p)) && p.tools?.length).length, 2, 'no extra round');
  const active = await srv.get('/api/session/active');
  const log = JSON.stringify(srv.readLog(active.sessionId).messages);
  assert.doesNotMatch(log, /THINKING_OUT_LOUD/);
});

test("discord route: a relay lands in the recipient's own conversation and in the relay log", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const SAM = '900000000000000077';
  const made = await srv.post('/api/village/villagers', { name: 'Sam', aliases: [{ platform: 'discord', id: SAM, handle: 'sam' }] });
  assert.ok(made.status < 300, `villager saved: ${made.text}`);
  const before = discord.posts.length;
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'RELAY_TURN tell Sam about the bag' });
  const sent = await waitFor(() => discord.posts.slice(before).find((p) => p.channelId === `8${SAM}`), 30_000);
  assert.ok(sent, `the relay went to Sam's DM: ${JSON.stringify(discord.posts.slice(before))} | ${srv.log().split('\n').filter((l) => /relay|\[tools\]/.test(l)).slice(-4).join(' | ')}`);
  assert.equal(sent.content, 'Bring the clay bag on Tuesday.');
  const line = await waitFor(() => {
    const f = path.join(srv.root, 'logs', 'relays.jsonl');
    // Finished lines only: the file is there a moment before its first line is.
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l)).find((e) => e.channelId === `8${SAM}`) : null;
  });
  assert.ok(line, 'logged in logs/relays.jsonl');
  assert.equal(line.locationKey, `discord:dm:8${SAM}`);
  assert.equal(line.text, 'Bring the clay bag on Tuesday.');
  const convo = srv.readLog(line.sessionId);
  assert.ok(convo.messages.some((m) => m.role === 'assistant' && m.relayed && m.content === 'Bring the clay bag on Tuesday.'), 'it is my line in our conversation there');
});

test('discord route: a message to a nickname reaches the person, not an empty entry with that name; a bounce is logged (0.14.181)', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const ROWAN = '900000000000000088';
  const relays = () => {
    const f = path.join(srv.root, 'logs', 'relays.jsonl');
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l)) : [];
  };
  const before = discord.posts.length;
  const empty = await srv.post('/api/village/villagers', { name: 'Moth' });
  assert.ok(empty.status < 300, empty.text);
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'RELAY_NICK tell Moth dinner is at seven' });
  const bounced = await waitFor(() => relays().find((e) => e.to === 'Moth'), 30_000);
  assert.ok(bounced, `the bounce is in the log: ${JSON.stringify(relays())}`);
  assert.equal(bounced.sent, false);
  assert.equal(bounced.why, "Not sent: there's no Discord account on Moth's Village entry.");
  assert.equal(bounced.text, 'Soup is on at seven.');
  await discord.waitForPosts(before + 1, 30_000);

  const made = await srv.post('/api/village/villagers', { name: 'Rowan', nicknames: ['Moth', 'Ro'], aliases: [{ platform: 'discord', id: ROWAN }] });
  assert.ok(made.status < 300, made.text);
  assert.deepEqual((await srv.get('/api/village')).villagers.find((v) => v.name === 'Rowan').nicknames, ['Moth', 'Ro']);
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'RELAY_NICK and again' });
  const sent = await waitFor(() => discord.posts.slice(before).find((p) => p.channelId === `8${ROWAN}`), 30_000);
  assert.ok(sent, `it went to Rowan's DM: ${JSON.stringify(discord.posts.slice(before))}`);
  assert.equal(sent.content, 'Soup is on at seven.');
  assert.ok(await waitFor(() => relays().find((e) => e.to === 'Rowan' && e.channelId === `8${ROWAN}`)), 'logged under their real name');
});
