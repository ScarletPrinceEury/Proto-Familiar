// Did I bring it up? Through the REAL server with a real schedule behind it
// (0.14.187): my human's Discord DM, the web chat on each of its reply paths, and
// a chat with Claude Code, which counts for nothing. The DM was never scored at
// all, so months of reflections read "I never brought anything up".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { bootServer, startStubModel, toolCall, waitForValue } from './helpers/boot-server.mjs';
import { startFakeDiscord } from './helpers/fake-discord.mjs';

const WARD = '900000000000000002', DM = '900000000000000003';
const p2 = (n) => String(n).padStart(2, '0');
const local = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:00`;
const inHours = (h) => local(new Date(Date.now() + h * 3600_000));
const textOf = (p) => (p.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
const isCheck = (p) => /Things on my human's list:/.test(textOf(p));
let stub, discord, srv, skipReason = null, n = 0;

// What I say on a turn, by the word in the message. The check then names the
// title whose German word goes with what was said.
const SAYS = { FERN: 'Did the green one by the window get its drink?', QUIET: 'Morning, you. Sleep well? The rain kept me company.', ALONG: 'Parcel gone yet? Let me look at my files.' };
const MEANS = [[/green one by the window/, /\(([\w-]+)\) Farn giessen/], [/Parcel gone yet/, /\(([\w-]+)\) Paket wegbringen/]];

before(async () => {
  stub = await startStubModel((p) => {
    const all = textOf(p);
    if (isCheck(p)) return { content: JSON.stringify({ said: [], brought_up: MEANS.flatMap(([said, title]) => (said.test(all) ? [title.exec(all)?.[1]].filter(Boolean) : [])) }) };
    const last = (p.messages ?? []).filter((m) => m.role !== 'system').at(-1);
    if (last?.role === 'tool') return { content: 'Nothing new in there.' };
    const key = Object.keys(SAYS).find((k) => String(last?.content).includes(k));
    if (key === 'ALONG') return { content: SAYS.ALONG, toolCalls: [toolCall('use_tool', { name: 'list_files', arguments: { dir: 'tomes' } })] };
    return { content: SAYS[key] ?? 'A normal answer to you.' };
  });
  discord = await startFakeDiscord();
  const booted = await bootServer({
    keepOn: ['DISCORD', 'REMINDERS'], unruh: true,
    env: { PROTO_FAMILIAR_DISCORD_API_BASE: discord.apiBase },
    settings: {
      connections: [{ id: 'main', name: 'main', provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'main' }], primaryConnectionId: 'main',
      userName: 'Robin', charName: 'Moss', webSpeakers: ['Claude Code'],
      discordEnabled: true, discordBotToken: 'test-token', discordWardUserId: WARD,
    },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
  if (!await Promise.race([discord.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 20_000))])) skipReason = 'the gateway never identified';
});
after(async () => { await srv?.stop(); await discord?.close(); await stub?.close(); });

const add = async (body) => { const r = await srv.post('/api/temporal/schedule', body); assert.equal(r.status, 200, r.text); };
const store = () => JSON.parse(fs.readFileSync(path.join(srv.root, 'tomes', '.surface-events.json'), 'utf8'));
const offersOf = (label) => { try { return store().events.filter((e) => e.task_label === label); } catch { return []; } };
const scored = (label) => waitForValue(() => { const o = offersOf(label); return o.length && o.every((e) => e.raised !== null) ? o.map((e) => e.raised) : null; }, 8000);
const web = (content, over = {}) => srv.post('/api/chat', {
  provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'main', enrich: true,
  messages: [{ role: 'system', content: 'I am a test familiar.' }, { role: 'user', content }], userMessage: content,
  sessionInfo: { sessionId: `s-20260101-up${++n}` }, ...over,
});
/** Clears the list, so each turn has only its own things in view. */
const fresh = async (label) => {
  const { nodes = [] } = (await srv.get(`/api/temporal/schedule?from=${inHours(-48)}&to=${inHours(48)}`)) ?? {};
  for (const x of nodes) await srv.post(`/api/temporal/schedule/${x.id}/resolve`, { resolution: 'cancelled' });
  if (label) await add({ type: 'task', label });
};

test("my human's Discord DM is scored, by what I said and not by the title", async (t) => {
  if (skipReason) return t.skip(skipReason);
  await add({ type: 'task', label: 'Farn giessen' });
  await add({ type: 'event', label: 'Buecherei', when: inHours(30), end: inHours(31) });
  const from = stub.requests.length, posts = discord.posts.length;
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'FERN hey' });
  assert.ok(await discord.waitForPosts(posts + 1, 30_000));
  assert.deepEqual(await scored('Farn giessen'), [true]);
  assert.deepEqual(await scored('Buecherei'), [false]);
  assert.equal(stub.requests.slice(from).filter(isCheck).length, 1, 'one question for both');
  const line = await waitForValue(() => JSON.parse(fs.readFileSync(path.join(srv.root, 'logs', 'said-events.jsonl'), 'utf8').trim().split('\n').at(-1)));
  assert.deepEqual([line.surface, line.brought_up.length, line.not_brought_up.length], ['discord', 1, 1]);
});

for (const [name, over] of [['whole', { runToolLoop: true }], ['streamed', { runToolLoop: true, stream: true }], ['whole, no tools', {}], ['streamed, no tools', { stream: true }]]) {
  test(`web, ${name}`, async (t) => {
    if (skipReason) return t.skip(skipReason);
    const label = `Farn giessen ${n}`;
    await add({ type: 'task', label });
    const r = await web('FERN hey', over);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(await scored(label), [true]);
  });
}

test('one I left out counts as left out, and what I said beside a tool call counts as said', async (t) => {
  if (skipReason) return t.skip(skipReason);
  await add({ type: 'task', label: 'Paket wegbringen' });
  await web('QUIET hey', { runToolLoop: true });
  assert.deepEqual(await scored('Paket wegbringen'), [false]);
  for (const stream of [false, true]) {
    const label = `Paket wegbringen ${stream}`;
    await add({ type: 'task', label });
    await web('ALONG hey', { runToolLoop: true, stream });
    assert.deepEqual(await scored(label), [true], label);
  }
  await add({ type: 'task', label: 'Paket wegbringen DM' });
  const posts = discord.posts.length;
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'ALONG hey' });
  assert.ok(await discord.waitForPosts(posts + 2, 30_000));
  assert.deepEqual(await scored('Paket wegbringen DM'), [true]);
});

test('Claude Code on the bridge sees the list with me, and nothing is scored or rested for it', async (t) => {
  if (skipReason) return t.skip(skipReason);
  await add({ type: 'task', label: 'Regal bauen' });
  const from = stub.requests.length;
  const r = await srv.post('/api/bridge/claude-code', { message: 'QUIET how is it going?', newConversation: true });
  assert.equal(r.status, 200, r.text);
  assert.ok(stub.requests.slice(from).some((p) => /Surface candidates[^]*Regal bauen/.test(textOf(p))), 'still in front of me');
  await new Promise((res) => setTimeout(res, 700));
  assert.deepEqual([offersOf('Regal bauen'), stub.requests.slice(from).filter(isCheck).length], [[], 0]);
  await web('QUIET hey', { runToolLoop: true });
  assert.deepEqual(await scored('Regal bauen'), [false], 'so my human gets it right after');
});

test('a reminder that rings by itself is off the list and still in the overview; one without a time stays', async (t) => {
  if (skipReason) return t.skip(skipReason);
  await fresh('Regal streichen');
  await add({ type: 'reminder', label: 'Tee trinken', when: inHours(5) });
  const from = stub.requests.length;
  await web('QUIET hey', { runToolLoop: true });
  const turn = textOf(stub.requests.slice(from).find((p) => /Surface candidates/.test(textOf(p))));
  const list = turn.slice(turn.indexOf('[Surface candidates')).split('\n\n').filter((b) => b.startsWith('— ')).join('\n');
  assert.match(list, /Regal streichen/);
  assert.doesNotMatch(list, /Tee trinken/);
  assert.match(turn, /Reminders set to fire:\n[^]*Tee trinken/);
  assert.ok(await waitForValue(() => Object.keys(store().in_view ?? {}).some((id) => /tee-trinken/.test(id))), 'and it rests as if it had been on it');
  assert.deepEqual(offersOf('Tee trinken'), []);
});
