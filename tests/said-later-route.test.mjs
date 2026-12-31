// What I had in view and say later counts as brought up (0.14.191), end to end:
// a real server with a real schedule. I say one thing in the web chat, one on
// Discord, one from a quiet moment of my own and one in a warm reach-out.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-said-later-'));
const dbPath = path.join(tmp, 'unruh.db');
process.env.UNRUH_DB_PATH = dbPath;
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
const thalamus = await import('../thalamus.js');
const { bootServer, startStubModel, waitForValue, toolCall } = await import('./helpers/boot-server.mjs');
const { startFakeDiscord } = await import('./helpers/fake-discord.mjs');

const WARD = '900000000000000002', DM = '900000000000000003';
const textOf = (p) => (p.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
const lastUser = (p) => [...(p.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
const p2 = (n) => String(n).padStart(2, '0');
const minutesAgo = (m) => { const d = new Date(Date.now() - m * 60_000); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:00`; };
const had = (id, label, minutes) => ({ id: `o-${id}`, task_id: id, task_label: label, task_type: 'task', offered_at: Date.now() - minutes * 60_000, raised: false, raised_at: Date.now() - minutes * 60_000, outcome: null });

let model, discord, srv, skipReason = null;
const questions = [];

before(async () => {
  await thalamus.startThalamus();
  const made = await thalamus.addScheduleNode({ type: 'task', label: 'Descale the kettle' });
  if (!made?.ok) { skipReason = `Unruh not connected (${made?.error})`; return; }
  await thalamus.setIntention({ what: 'I look in on them', trigger: { kind: 'at', at: minutesAgo(5) } });
  await thalamus.shutdownUnruh?.();
  model = await startStubModel((p) => {
    const all = textOf(p);
    if (/Here's what I just said to/.test(all)) {
      questions.push(all);
      const said = all.split('"""')[1];
      const ids = [...all.matchAll(/^- \(([\w-]+)\) (.+)$/gm)].filter(([, , label]) => said.includes(label.split(' ').at(-1))).map(([, id]) => id);
      return { content: JSON.stringify({ said: [], brought_up: ids }) };
    }
    if ((p.tools ?? []).some((x) => x.function?.name === 'reach_out_to_ward')) {
      return p.messages.at(-1)?.role === 'tool' ? { content: 'Done.' }
        : { content: null, toolCalls: [toolCall('reach_out_to_ward', { message: 'That fern looks thirsty from here.', about: 'the fern', why: 'it droops' })] };
    }
    if (/"action": "reach_out"/.test(all)) return { content: JSON.stringify({ action: 'reach_out', target: 'ward', message: 'Did the parcel make it out the door?', about: 'the parcel', why: 'it sat there', nextCheckInMs: 7200_000 }) };
    const said = String(lastUser(p));
    if (/WEB_LATER/.test(said)) return { content: 'Sure. And the bike tyre, is that still flat?' };
    if (/WEB_OTHER/.test(said)) return { content: 'Night night, sleep well and warm.' };
    if (/DM_LATER/.test(said)) return { content: 'Yep. Any luck with the library books?' };
    return { content: 'Hello you.' };
  });
  discord = await startFakeDiscord();
  const hour = (h) => (new Date().getHours() + h) % 24;
  const booted = await bootServer({
    unruh: true, dbPath, keepOn: ['DISCORD', 'NOTICING', 'WARMTH'],
    env: {
      PROTO_FAMILIAR_DISCORD_API_BASE: discord.apiBase,
      NODE_OPTIONS: `--import=${pathToFileURL(path.resolve('tests/helpers/fast-ticks.mjs')).href}`, FAST_TICKS: '1200000,600000',
    },
    files: { 'tomes/.surface-events.json': { version: 2, last_reflection_at: 0, events: [
      had('tyre', 'Mend the bike tyre', 300), had('tyre', 'Mend the bike tyre', 60), had('books', 'Return the library books', 60),
      had('fern', 'Water the fern', 60), had('parcel', 'Post the parcel', 60), had('lamp', 'Fix the hallway lamp', 60),
    ].map((e, i) => ({ ...e, id: `${e.id}-${i}` })) } },
    settings: {
      connections: [{ id: 's', name: 's', provider: 'custom', baseUrl: model.url, apiKey: '', model: 'stub' }], primaryConnectionId: 's', charName: 'Robin',
      webSpeakers: ['Claude Code'],
      warmthQuietHoursStart: hour(5), warmthQuietHoursEnd: hour(6),
      discordEnabled: true, discordBotToken: 'test-token', discordWardUserId: WARD,
    },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
});
after(async () => {
  await srv?.stop(); await discord?.close(); await model?.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const offers = () => JSON.parse(fs.readFileSync(path.join(srv.root, 'tomes', '.surface-events.json'), 'utf8')).events;
const raised = (task) => waitForValue(() => offers().filter((e) => e.task_id === task).at(-1)?.raised, 45_000);
const logs = () => fs.readFileSync(path.join(srv.root, 'logs', 'said-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const tail = () => srv.log().split('\n').slice(-12).join(' | ');

test('a warm reach-out and a quiet moment of my own count', async (t) => {
  if (skipReason) return t.skip(skipReason);
  assert.equal(await raised('parcel'), true, tail());
  assert.equal(await raised('fern'), true, tail());
  const by = Object.fromEntries((await waitForValue(() => { const l = logs(); return l.some((x) => x.surface === 'noticing') && l.some((x) => x.surface === 'reach-out') ? l : null; })).map((l) => [l.surface, l.brought_up_later]));
  assert.deepEqual([by.noticing, by['reach-out']], [['fern'], ['parcel']]);
});

const web = async (userMessage, over = {}) => {
  const r = await srv.post('/api/chat', { provider: 'custom', apiKey: '', model: 'stub', baseUrl: model.url, stream: false, enrich: true, runToolLoop: false, messages: [{ role: 'user', content: userMessage }], userMessage, ...over });
  assert.equal(r.status, 200, r.text);
};

test('so does a web chat reply that gets to it later, and it settles the time before', async (t) => {
  if (skipReason) return t.skip(skipReason);
  await web('WEB_LATER', { sessionAudience: { participants: [{ name: 'Sam' }] } });
  const bridge = await srv.post('/api/bridge/claude-code', { message: 'WEB_LATER' });
  assert.match(bridge.json?.reply ?? bridge.text, /bike tyre/);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(offers().filter((e) => e.task_id === 'tyre').map((e) => e.raised), [false, false], 'not said to my human');
  await web('WEB_LATER');
  assert.equal(await raised('tyre'), true, tail());
  assert.deepEqual(offers().filter((e) => e.task_id === 'tyre').map((e) => [e.raised, e.outcome]), [[false, 'raised_later'], [true, null]]);
});

test('and one on Discord', async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (!(await Promise.race([discord.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 20_000))]))) return t.skip('the gateway never identified');
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'DM_LATER' });
  assert.equal(await raised('books'), true, tail());
});

test("what I never said stays that way, and isn't asked about", async (t) => {
  if (skipReason) return t.skip(skipReason);
  await web('WEB_OTHER');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(offers().find((e) => e.task_id === 'lamp').raised, false);
  assert.ok(questions.length >= 4);
  assert.ok(questions.every((q) => !q.includes('hallway lamp')));
});
