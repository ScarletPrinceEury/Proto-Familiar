// A connection whose model the provider retired (HTTP 410, "… is retired and
// is no longer available") used to fail every turn of the room set to it, with
// nothing telling my human. Now (0.14.164) the first such answer is recorded,
// my human gets one note, the turn is answered on the main connection, and
// later picks of that room's or a feature's own connection pass over it.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { bootServer, waitForValue, startStubModel } from './helpers/boot-server.mjs';
import { startFakeDiscord } from './helpers/fake-discord.mjs';

const { isModelGoneError, markModelGone, isModelGone, usableConnection, __setModelsGoneFileForTest } = await import('../src/util/models-gone.js');
const { connectionForFeature } = await import('../cerebellum.js');

// ── Units ──────────────────────────────────────────────────────────────────

test('what counts as a gone model, and what is only a passing failure', () => {
  const e = (status, message) => Object.assign(new Error(message), { status });
  assert.equal(isModelGoneError(e(410, 'gone')), true);
  assert.equal(isModelGoneError(e(400, 'Model X is retired and is no longer available. Use Y.')), true);
  assert.equal(isModelGoneError(e(404, 'The model `x` does not exist')), true);
  assert.equal(isModelGoneError(e(404, 'route not found')), false, 'a 404 that is not about the model');
  for (const [s, m] of [[429, 'rate limited'], [500, 'server error'], [401, 'bad key'], [400, 'context length exceeded']]) {
    assert.equal(isModelGoneError(e(s, m)), false, `${s} ${m}`);
  }
});

test('a recorded gone model is passed over for the main connection, never the main one itself', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-models-gone-'));
  __setModelsGoneFileForTest(path.join(dir, '.models-gone.json'));
  try {
    const main = { id: 'main', provider: 'p', model: 'good', apiKey: 'k' };
    const pinned = { id: 'pin', provider: 'p', model: 'old', apiKey: 'k' };
    assert.equal(usableConnection(pinned, main), pinned);
    assert.equal(markModelGone({ provider: 'p', model: 'old' }), true);
    assert.equal(markModelGone({ provider: 'p', model: 'old' }), false, 'once');
    assert.equal(isModelGone(pinned), true);
    assert.equal(usableConnection(pinned, main), main);
    markModelGone({ provider: 'p', model: 'good' });
    assert.equal(usableConnection(main, main), main, 'the main connection stays, even if gone');
    const settings = { connections: [main, pinned], primaryConnectionId: 'main', featureConnections: { memorization: 'pin' } };
    assert.equal(connectionForFeature(settings, 'memorization').id, 'main');
  } finally { __setModelsGoneFileForTest(null); rmSync(dir, { recursive: true, force: true }); }
});

// ── Route: a Discord room set to a retired model ───────────────────────────

const WARD = '900000000000000002';
const DM = '900000000000000003';
let main; let gone; let discord; let srv; let skipReason = null;

before(async () => {
  main = await startStubModel(() => ({ content: 'Answered on the main connection.' }));
  gone = await startStubModel(() => ({ status: 410, json: { error: { message: 'Old Model 1.0 is retired and is no longer available.' } } }));
  discord = await startFakeDiscord();
  const booted = await bootServer({
    keepOn: ['DISCORD'],
    env: { PROTO_FAMILIAR_DISCORD_API_BASE: discord.apiBase },
    settings: {
      connections: [
        { id: 'main', name: 'main', provider: 'custom', baseUrl: main.url, apiKey: '', model: 'good-model' },
        { id: 'old', name: 'old', provider: 'custom', baseUrl: gone.url, apiKey: '', model: 'old-model-1.0' },
      ],
      primaryConnectionId: 'main',
      discordEnabled: true, discordBotToken: 'test-token', discordWardUserId: WARD,
    },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
  const connected = await Promise.race([discord.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 20_000))]);
  if (!connected) skipReason = 'the gateway never identified';
});

after(async () => { await srv?.stop(); await discord?.close(); await main?.close(); await gone?.close(); });

const outboxItems = () => {
  const raw = JSON.parse(readFileSync(path.join(srv.root, 'tomes', '.outbox.json'), 'utf8'));
  return Array.isArray(raw) ? raw : (raw.items ?? []);
};

test('route: a room set to a retired model is answered on the main connection, recorded, and noted once', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const loc = await srv.post('/api/village/locations', { key: `discord:dm:${DM}`, label: 'Test room', connectionId: 'old' });
  assert.ok(loc.status < 300, loc.text);
  const before = discord.posts.length;
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'hello there' });
  const ok = await discord.waitForPosts(before + 1, 30_000);
  assert.ok(ok, `a reply arrived: ${srv.log().split('\n').filter((l) => /discord|models-gone/.test(l)).slice(-4).join(' | ')}`);
  assert.equal(discord.posts.at(-1).content, 'Answered on the main connection.');
  const rec = path.join(srv.root, 'tomes', '.models-gone.json');
  assert.ok(await waitForValue(() => existsSync(rec)), 'recorded');
  assert.ok(JSON.parse(readFileSync(rec, 'utf8'))['custom|old-model-1.0']);
  const mine = () => outboxItems().filter((i) => i.originId === 'model-gone:custom|old-model-1.0');
  assert.equal((await waitForValue(() => (mine().length ? mine() : null)))?.length, 1);

  // A second message: the room's connection is passed over from the start.
  const goneCallsBefore = gone.requests?.length ?? null;
  discord.sendMessage({ channelId: DM, authorId: WARD, username: 'ward', content: 'and again' });
  assert.ok(await discord.waitForPosts(before + 2, 30_000));
  assert.equal(discord.posts.at(-1).content, 'Answered on the main connection.');
  if (goneCallsBefore != null) assert.equal(gone.requests.length, goneCallsBefore, 'the retired model is not asked again');
  const outbox2 = outboxItems();
  assert.equal(outbox2.filter((i) => i.originId === 'model-gone:custom|old-model-1.0').length, 1, 'still one note');
});
