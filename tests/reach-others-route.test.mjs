// Something I set aside for a friend of my human's, end to end (0.14.172): my
// human's DM sets it aside, the friend writes in a room we share, the thought is
// in front of me there, I say it, and it's gone from the store. Real server,
// real Phylactery on a throwaway database, a fake Discord and a stub model.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { bootServer, startStubModel, toolCall, waitForValue } from './helpers/boot-server.mjs';
import { startFakeDiscord, BOT_ID } from './helpers/fake-discord.mjs';

const WARD = '900000000000000002';
const DM = '900000000000000003';
const SAM = '900000000000000077';
const ROOM = '900000000000000050';
const GUILD = '900000000000000040';
const KEY = `discord:guild:${GUILD}:channel:${ROOM}`;
const textOf = (p) => (p.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
const lastUser = (p) => [...(p.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
const HEAD = "[What I've been meaning to say to Sam]";
let model, discord, srv, skipReason = null;
const samTurns = [];

before(async () => {
  model = await startStubModel((p) => {
    const said = String(lastUser(p));
    if (p.messages?.some((m) => m.role === 'tool')) return { content: 'Set aside for Sam.' };
    if (/SET_ASIDE/.test(said)) return { content: null, toolCalls: [toolCall('use_tool', { name: 'note_to_tell_villager', arguments: { villagerId: 'Sam', what: 'Ask Sam whether the pottery kiln held its heat overnight' } })] };
    if (/morning, tin man|still here/.test(said)) {
      samTurns.push(p);
      return { content: textOf(p).includes(HEAD) ? 'Morning. Did the pottery kiln hold its heat overnight?' : 'Yep, still here.' };
    }
    return { content: 'Mm.' };
  });
  discord = await startFakeDiscord();
  const booted = await bootServer({
    phylactery: true, keepOn: ['DISCORD'], env: { PROTO_FAMILIAR_DISCORD_API_BASE: discord.apiBase },
    settings: {
      connections: [{ id: 's', name: 's', provider: 'custom', baseUrl: model.url, apiKey: '', model: 'stub' }], primaryConnectionId: 's',
      discordEnabled: true, discordBotToken: 'test-token', discordWardUserId: WARD, userName: 'Robin',
    },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
  const connected = await Promise.race([discord.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 20_000))]);
  if (!connected) { skipReason = 'the gateway never identified'; return; }
  await waitForValue(() => /Connected to Phylactery/.test(srv.log()), 30_000);
  const cat = await srv.post('/api/village/categories', { name: 'Potters', grants: { identityBasic: true, topics: { general: 'open' } } });
  assert.ok(cat.status < 300, cat.text);
  const catId = JSON.parse(cat.text).id;
  const sam = await srv.post('/api/village/villagers', { name: 'Sam', relationToFamiliar: 'neutral', categoryIds: [catId], aliases: [{ platform: 'discord', id: SAM, handle: 'sam' }] });
  assert.ok(sam.status < 300, sam.text);
  const room = await srv.post('/api/village/locations', { key: KEY, label: 'the kiln room', assignedCategoryId: catId, mode: 'active' });
  assert.ok(room.status < 300, room.text);
});
after(async () => { await srv?.stop(); await discord?.close(); await model?.close(); });

const logTail = (re) => srv.log().split('\n').filter((l) => re.test(l)).slice(-8).join(' | ');
async function samSays(content) {
  const from = discord.posts.length;
  discord.sendMessage({ channelId: ROOM, guildId: GUILD, authorId: SAM, username: 'sam', content: `<@${BOT_ID}> ${content}`, mentions: [{ id: BOT_ID, username: 'familiar', bot: true }] });
  return waitForValue(() => discord.posts.slice(from).find((p) => p.channelId === ROOM), 30_000);
}

test('what I set aside for Sam comes up when Sam writes in our room, and is done once said', async (t) => {
  if (skipReason) return t.skip(skipReason);
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'SET_ASIDE something for Sam' });
  // Its reply, not just the tool: that turn is over before Sam writes.
  assert.ok(await waitForValue(() => discord.posts.find((p) => p.channelId === DM && /Set aside/.test(p.content)), 30_000), logTail(/\[tools\]|\[discord\]/));
  assert.equal(srv.log().match(/note_to_tell_villager ok/g)?.length, 1, 'set aside once');

  const first = await samSays('morning, tin man');
  assert.ok(first, logTail(/\[discord\]|Error/));
  assert.match(textOf(samTurns[0]), /\[What I've been meaning to say to Sam\]\n- Ask Sam whether the pottery kiln held its heat overnight/);
  assert.match(first.content, /pottery kiln/);

  const closed = await waitForValue(() => {
    const rows = readFileSync(path.join(srv.root, 'logs', 'said-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    return rows.find((r) => r.surface === 'discord-others' && r.said.length === 1);
  });
  assert.ok(closed, `it closed: ${logTail(/said-check|villager_tell/)}`);
  const second = await samSays('still here');
  assert.ok(second, logTail(/\[discord\]|Error/));
  assert.ok(!textOf(samTurns.at(-1)).includes(HEAD), 'not asked twice');
});

test('the room remembers Sam was there', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const seen = await waitForValue(() => Object.keys(JSON.parse(readFileSync(path.join(srv.root, 'tomes', '.room-presence.json'), 'utf8'))[KEY] ?? {}).length);
  assert.equal(seen, 1);
});
