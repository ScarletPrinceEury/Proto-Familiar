// End to end: the main connection's plan is used up, the fallback order is
// empty, and another connection is saved (0.14.168). A real
// server with a fake Discord, and the real safety-check code in the same copy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { bootServer, startStubModel, toolCall, waitForValue } from './helpers/boot-server.mjs';
import { startFakeDiscord } from './helpers/fake-discord.mjs';

const WARD = '900000000000000002';
const DM = '900000000000000003';
const LIMIT = { status: 429, json: { error: { code: '1310', message: 'Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-01-01 00:00:00' } } };
const lastIsTool = (p) => (p.messages ?? []).filter((m) => m.role !== 'system').at(-1)?.role === 'tool';

let limited, working, discord, srv, skipReason = null;
let limitedSays = () => LIMIT;
let workingSays = () => ({ content: 'Still here.' });

before(async () => {
  limited = await startStubModel((p) => limitedSays(p));
  working = await startStubModel((p) => workingSays(p));
  discord = await startFakeDiscord();
  const booted = await bootServer({
    keepOn: ['DISCORD'],
    env: { PROTO_FAMILIAR_DISCORD_API_BASE: discord.apiBase },
    settings: {
      connections: [
        { id: 'main', name: 'Main plan', provider: 'custom', baseUrl: limited.url, apiKey: '', model: 'main-model' },
        { id: 'spare', name: 'Spare', provider: 'custom', baseUrl: working.url, apiKey: '', model: 'spare-model' },
      ],
      primaryConnectionId: 'main', fallbackConnectionIds: [],
      discordEnabled: true, discordBotToken: 'test-token', discordWardUserId: WARD,
    },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
  const connected = await Promise.race([discord.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 20_000))]);
  if (!connected) skipReason = 'the gateway never identified';
});
after(async () => { await srv?.stop(); await discord?.close(); await limited?.close(); await working?.close(); });

const tail = () => srv.log().split('\n').filter((l) => /\[discord\]/.test(l)).slice(-5).join(' | ');
// My human's own chat only: the app's alert goes to their bot DM (ALERTS).
const ALERTS = `8${WARD}`;
const inChat = () => discord.posts.filter((p) => p.channelId === DM).map((p) => p.content);
const alerts = () => discord.posts.filter((p) => p.channelId === ALERTS).map((p) => p.content);
async function say(content, expectPosts = 1) {
  const from = inChat().length;
  discord.sendMessage({ authorId: WARD, username: 'ward', channelId: DM, content });
  const ok = await waitForValue(() => inChat().length >= from + expectPosts, 30_000);
  return { ok, posts: inChat().slice(from) };
}

test('discord: my human gets an answer from the other connection, with an empty fallback order', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const r = await say('hello, are you there');
  assert.ok(r.ok, tail());
  assert.deepEqual(r.posts, ['Still here.']);
  assert.equal(limited.requests.length, 1, 'the main connection was asked first, once');
  assert.ok((working.requests.at(-1).tools ?? []).length, 'and the other one had my tools');
  const line = await waitForValue(() => readFileSync(path.join(srv.root, 'logs', 'turn-tools.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1));
  assert.ok(line, 'the turn is in the log');
  assert.equal(line.outcome, 'done');
  assert.equal(line.model, 'spare-model', 'the log names the one that answered');
  assert.deepEqual(line.connectionTries.map((x) => [x.connection, x.ok]), [['Main plan', false], ['Spare', true]]);
});

test('discord: a plan that runs out after a tool ran carries on elsewhere, and the tool isn\'t run again', async (t) => {
  if (skipReason) return t.skip(skipReason);
  limitedSays = (p) => (lastIsTool(p) ? LIMIT : { content: 'Let me look.', toolCalls: [toolCall('use_tool', { name: 'list_files', arguments: { dir: 'tomes' } })] });
  workingSays = (p) => ({ content: lastIsTool(p) ? 'Found them.' : 'I never saw the files.' });
  const before = limited.requests.length;
  const r = await say('look in my files', 2);
  assert.ok(r.ok, tail());
  assert.deepEqual(r.posts, ['Let me look.', 'Found them.']);
  assert.equal(limited.requests.length - before, 2, 'one round with the call, one that hit the limit');
});

test('discord: when nobody answers, my human reads what each connection said', async (t) => {
  if (skipReason) return t.skip(skipReason);
  limitedSays = () => LIMIT;
  workingSays = () => ({ status: 503, json: { error: 'busy' } });
  const before = [limited.requests.length, working.requests.length];
  const r = await say('anyone?');
  assert.ok(r.ok, tail());
  assert.match(r.posts[0], /None of the connections I can use answered: Main plan: usage limit reached, resets 2026-01-01 00:00; Spare: error 503/);
  assert.deepEqual([limited.requests.length - before[0], working.requests.length - before[1]], [1, 1], 'each asked once');
  // …and the app says so itself, once, in their DM.
  assert.ok(await waitForValue(() => alerts().length), 'the alert reached Discord');
  assert.match(alerts()[0], /App notice: .* can't answer right now/);
  assert.match(alerts()[0], /Main plan: usage limit reached.*\n- Spare: error 503/);
  await say('still nobody?');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(alerts().length, 1, 'a second failure is not a second alert');
  workingSays = () => ({ content: 'Back.' });
  assert.deepEqual((await say('and now?')).posts, ['Back.']);
  assert.ok(await waitForValue(() => alerts().length === 2), 'told when it works again');
  assert.match(alerts()[1], /can answer again[\s\S]*Spare is answering/);
});

test('web: the page reports a message nobody answered, and the banner waits in the outbox', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const r = await srv.post('/api/unreachable/reply-failed', { tries: [{ connection: 'Main plan', provider: 'custom', model: 'main-model', error: 'fetch failed' }] });
  assert.equal(r.status, 200);
  const item = await waitForValue(async () => (await srv.get('/api/outbox?pending=1')).items.find((i) => i.kind === 'unreachable' && /when you wrote here/.test(i.body)));
  assert.ok(item, `the banner is there: ${srv.log().split('\n').filter((l) => /\[unreachable\]|\[outbox\]/.test(l)).slice(-6).join(' | ')}`);
  assert.match(item.title, /can't answer right now/);
  assert.match(item.body, /Main plan: not reachable/);
  assert.equal((await srv.post('/api/unreachable/reply-failed', { tries: 'nonsense' })).status, 200);
});

test('discord: someone else\'s message doesn\'t reach into my human\'s other connections', async (t) => {
  if (skipReason) return t.skip(skipReason);
  limitedSays = () => LIMIT;
  workingSays = () => ({ content: 'Hi Sam.' });
  const SAM = '900000000000000077';
  const made = await srv.post('/api/village/villagers', { name: 'Sam', aliases: [{ platform: 'discord', id: SAM, handle: 'sam' }] });
  assert.ok(made.status < 300, made.text);
  const before = [limited.requests.length, working.requests.length];
  discord.sendMessage({ channelId: `8${SAM}`, authorId: SAM, username: 'sam', content: 'hey' });
  const end = Date.now() + 20_000;
  while (limited.requests.length === before[0] && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  assert.ok(limited.requests.length > before[0], `my main connection was asked: ${tail()}`);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(working.requests.length, before[1], 'the other saved connection was left alone');
});

test('safety check: the real look, at severe, is answered by the other connection', async (t) => {
  if (skipReason) return t.skip(skipReason);
  limitedSays = () => LIMIT;
  workingSays = () => ({ content: '{"action":"reach_out","message":"Hey. I am right here.","nextCheckInMs":900000}' });
  const before = [limited.requests.length, working.requests.length];
  const code = `const { decideTriageViaLLM } = await import('./cerebellum.js');
    const d = await decideTriageViaLLM({ threat: { tier: 'severe', level: 9 }, silenceMs: 3600000, signals: [] });
    console.log('RESULT' + JSON.stringify(d)); process.exit(0);`;
  const out = await new Promise((resolve) => execFile(process.execPath, ['--input-type=module', '-e', code], {
    cwd: srv.root, timeout: 40_000,
    env: { ...process.env, PROTO_FAMILIAR_UNRUH_DISABLED: '1', PROTO_FAMILIAR_PHYLACTERY_DISABLED: '1' },
  }, (err, stdout, stderr) => resolve({ err, stdout, stderr })));
  const line = out.stdout.split('\n').find((l) => l.startsWith('RESULT'));
  assert.ok(line, `the look finished: ${out.err?.message ?? ''} ${out.stderr.slice(-400)}`);
  const d = JSON.parse(line.slice(6));
  assert.equal(d.action, 'reach_out');
  assert.equal(d.message, 'Hey. I am right here.');
  assert.equal(d.nextCheckInMs, 900000);
  assert.deepEqual(d.calls.map((x) => [x.connection, x.ok]), [['Main plan', false], ['Spare', true]]);
  assert.deepEqual([limited.requests.length - before[0], working.requests.length - before[1]], [1, 1]);
});
