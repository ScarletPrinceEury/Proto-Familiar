// When a connection fails, the next one worth trying gets the call (0.14.168).
// A used-up plan used to silence safety checks, Discord and calls until it reset,
// even with other connections saved, because the fallback order was empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fullConnectionChain, anyConnectionFallback } from '../src/util/connection-chain.js';
import { callTriageDeliberation } from '../cerebellum.js';
import { replyFallbackWorthy, allConnectionsFailedNote } from '../src/discord/discord-gateway.js';
import { createVoiceChatTurn } from '../src/voice/voice-chat-turn.js';

const c = (id, provider, extra = {}) => ({ id, name: id, provider, apiKey: `key-${provider}`, model: `model-${id}`, ...extra });
const MAIN = c('main', 'zai-coding');
const SAME = c('same', 'zai-coding');
const OTHER = c('other', 'nanogpt');
const settings = (over = {}) => ({ connections: [MAIN, SAME, OTHER], primaryConnectionId: 'main', fallbackConnectionIds: [], ...over });
const ids = (chain) => chain.map((x) => x.id);

// ── the chain ──────────────────────────────────────────────────────────────

test('an empty fallback order still reaches the other saved connections, another provider first', () => {
  assert.deepEqual(ids(fullConnectionChain(settings(), MAIN)), ['main', 'other', 'same']);
});

test('my human\'s own order goes before the rest; a pinned connection goes before the main one', () => {
  assert.deepEqual(ids(fullConnectionChain(settings({ fallbackConnectionIds: ['same'] }), MAIN)), ['main', 'same', 'other']);
  assert.deepEqual(ids(fullConnectionChain(settings(), OTHER)), ['other', 'main', 'same']);
});

test('others: false stops at the main connection and my human\'s order', () => {
  assert.deepEqual(ids(fullConnectionChain(settings(), OTHER, { others: false })), ['other', 'main']);
  assert.deepEqual(ids(fullConnectionChain(settings({ fallbackConnectionIds: ['same'] }), OTHER, { others: false })), ['other', 'main', 'same']);
});

test('an unusable connection is skipped, wherever it sits; the same request isn\'t sent twice', () => {
  const noKey = { ...MAIN, apiKey: '' };
  assert.deepEqual(ids(fullConnectionChain(settings({ connections: [noKey, OTHER] }), noKey)), ['other'], 'a first connection with no key');
  assert.deepEqual(ids(fullConnectionChain(settings(), null)), ['main', 'same', 'other'], 'no first connection at all');
  const twin = { ...MAIN, id: 'twin', name: 'twin' };
  assert.deepEqual(ids(fullConnectionChain(settings({ connections: [MAIN, twin, OTHER] }), MAIN)), ['main', 'other']);
  assert.deepEqual(fullConnectionChain({}, null), []);
});

test('the setting is on unless my human switched it off', () => {
  assert.equal(anyConnectionFallback({}), true);
  assert.equal(anyConnectionFallback({ fallbackAnyConnection: false }), false);
});

// ── safety checks ──────────────────────────────────────────────────────────

const LIMIT = { status: 429, body: '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted."}}' };
const answer = (content) => ({ status: 200, body: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }) });
/** A fetch that answers by model name, and remembers who was asked. */
function byModel(map) {
  const asked = [];
  const fn = async (_url, opts) => {
    const { model } = JSON.parse(opts.body);
    asked.push(model.replace('model-', ''));
    const r = map[model.replace('model-', '')];
    if (r === 'hang') {
      return new Promise((_, rej) => {
        const stop = () => rej(opts.signal.reason);
        if (opts.signal.aborted) stop(); else opts.signal.addEventListener('abort', stop);
        setTimeout(() => {}, 1000);
      });
    }
    if (r instanceof Error) throw r;
    return { ok: r.status === 200, status: r.status, text: async () => r.body, json: async () => JSON.parse(r.body) };
  };
  fn.asked = asked;
  return fn;
}
const look = (map, over = {}) => {
  const fetchFn = byModel(map);
  return callTriageDeliberation({ chain: [MAIN, OTHER, SAME], messages: [{ role: 'user', content: 'x' }], fetchFn, ...over })
    .then((r) => ({ ...r, asked: fetchFn.asked }));
};

test('safety check: a used-up plan moves to the next connection, and the log says who answered', async () => {
  const r = await look({ main: LIMIT, other: answer('{"action":"wait"}') });
  assert.equal(r.ok, true);
  assert.equal(r.text, '{"action":"wait"}');
  assert.deepEqual(r.asked, ['main', 'other']);
  assert.deepEqual(r.calls.map((x) => [x.connection, x.ok]), [['main', false], ['other', true]]);
  assert.equal(r.calls[0].usageLimit, true);
  assert.ok(!JSON.stringify(r.calls).includes('key-'), 'never a key in the log');
});

test('safety check: a refused key, a bad request and an unreadable answer all move on too', async () => {
  const readable = (t) => { try { return JSON.parse(t); } catch { return null; } };
  for (const bad of [{ status: 401, body: 'no' }, { status: 400, body: 'no' }, new TypeError('fetch failed'), answer('I would rather not say.')]) {
    const r = await look({ main: bad, other: answer('{"action":"wait"}') }, { readable });
    assert.equal(r.ok, true, JSON.stringify(bad));
    assert.deepEqual(r.asked, ['main', 'other']);
  }
});

test('safety check: when nobody answers it is a failed look, never a made-up decision', async () => {
  const r = await look({ main: LIMIT, other: LIMIT, same: LIMIT });
  assert.equal(r.ok, false);
  assert.equal(r.decision.action, 'wait');
  assert.equal(r.decision.failed, true, 'so the next tick looks again');
  assert.equal(r.decision.calls.length, 3);
});

test('safety check: hung connections are bounded together, so one look can\'t hold the next', async () => {
  const t0 = Date.now();
  const r = await look({ main: 'hang', other: 'hang', same: 'hang' }, { timeoutMs: 150, totalTimeoutMs: 220 });
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 900);
  assert.deepEqual(r.asked, ['main', 'other'], 'the third is not started once the look\'s time is up');
});

// ── replies ────────────────────────────────────────────────────────────────

const e = (status, message = `provider x returned ${status}`, extra = {}) => Object.assign(new Error(message), status ? { status } : {}, extra);

test('reply: which failures another connection can get past', () => {
  for (const err of [e(429), e(500), e(401), e(403), e(410), e(null, 'fetch failed'), Object.assign(new Error('t'), { name: 'TimeoutError' })]) {
    assert.equal(replyFallbackWorthy(err), true, err.message);
    assert.equal(replyFallbackWorthy(err, { tools: true }), true, `${err.message} with tools`);
  }
  assert.equal(replyFallbackWorthy(e(400)), true);
  assert.equal(replyFallbackWorthy(e(400), { tools: true }), false, 'the plain reply on the same connection comes first');
  assert.equal(replyFallbackWorthy(e(400, 'Model X is retired and is no longer available.'), { tools: true }), true);
  assert.equal(replyFallbackWorthy(e(400, "This model's maximum context length is 131072 tokens.")), false, 'the rollover handles that');
  assert.equal(replyFallbackWorthy(e(null, 'empty', { emptyReply: true })), false, 'an empty answer is an answer');
});

test('reply: the note says what each connection did', () => {
  const note = allConnectionsFailedNote([
    { connection: 'Plan A', error: 'provider zai returned 429: Limit Exhausted', usageLimit: true },
    { connection: 'Nano', error: 'The operation was aborted due to timeout' },
    { connection: 'Deep', error: 'provider nanogpt returned 503: busy' },
    { connection: 'Local', error: 'fetch failed' },
  ]);
  assert.match(note, /Plan A: usage limit reached; Nano: no answer in time; Deep: error 503; Local: not reachable/);
});

// ── voice calls ────────────────────────────────────────────────────────────

function voice(map, over = {}) {
  const asked = [];
  const fetchFn = async (_url, opts) => {
    const b = JSON.parse(opts.body);
    asked.push({ id: b.model.replace('model-', ''), retry: b.turn?.retry === true });
    const r = map[b.model.replace('model-', '')];
    return { ok: r.status === 200, status: r.status, headers: { get: () => null }, json: async () => r.json };
  };
  const run = createVoiceChatTurn({ port: 1, readSettings: () => settings(over), connectionForFeature: () => MAIN, fetchFn, sleep: async () => {} });
  return { run, asked };
}
const said = (content) => ({ status: 200, json: { choices: [{ finish_reason: 'stop', message: { content } }] } });
const LIMITED = { status: 429, json: { error: 'Limit Exhausted' } };

test('voice: a used-up plan is answered on the next connection, as a retry of the same turn', async () => {
  const v = voice({ main: LIMITED, other: said('Right here.') });
  assert.equal(await v.run({ transcript: 'hello', turn: { turnId: 't1' } }), 'Right here.');
  assert.deepEqual(v.asked, [{ id: 'main', retry: false }, { id: 'other', retry: true }]);
});

test('voice: a turn whose tools already ran is not started again on another connection', async () => {
  const v = voice({ main: { status: 409, json: { _turnAlreadyRan: { messages: [] } } }, other: said('again') });
  assert.equal(await v.run({ transcript: 'hello', turn: { turnId: 't1' } }), null);
  assert.deepEqual(v.asked.map((a) => a.id), ['main']);
});

test('voice: someone else in the call stays on the main connection and my human\'s own order', async () => {
  const v = voice({ main: LIMITED, other: said('no'), same: said('no') });
  assert.equal(await v.run({ transcript: 'hello', speaker: 'sam-x2' }), null);
  assert.deepEqual(v.asked.map((a) => a.id), ['main']);
});

test('voice: switched off, it stops where my human\'s order stops', async () => {
  const v = voice({ main: LIMITED, other: said('no'), same: said('no') }, { fallbackAnyConnection: false });
  assert.equal(await v.run({ transcript: 'hello' }), null);
  assert.deepEqual(v.asked.map((a) => a.id), ['main']);
});

// ── the web chat's own list keeps the same order as the server's ───────────

test('web chat: the page walks the same connections in the same order as the server', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf('function getConnectionSequence() {');
  const body = src.slice(at, src.indexOf('\n}\n', at) + 2);
  const page = (state) => new Function('state', 'connUsable', 'getPrimaryConnection', `${body}; return getConnectionSequence();`)(
    { provider: '', apiKey: '', baseUrl: '', model: '', ...state },
    (x) => !!(x.apiKey && x.model),
    () => state.connections.find((x) => x.id === state.primaryConnectionId) ?? null,
  );
  for (const s of [settings(), settings({ fallbackConnectionIds: ['same'] }), settings({ fallbackConnectionIds: ['other', 'same'] })]) {
    assert.deepEqual(ids(page(s)), ids(fullConnectionChain(s, MAIN)));
  }
  const off = settings({ fallbackAnyConnection: false });
  assert.deepEqual(ids(page(off)), ['main']);
});
