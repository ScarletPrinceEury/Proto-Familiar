// memory-connection.js: memory work goes on to the main connection, then the
// fallback order, when its own gives no answer (0.14.179).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { memoryCaller, memoryChat, memoryConnections } from '../src/memory/memory-connection.js';
import { processJob } from '../src/memory/memorization.js';
import { _resetNameFieldCache } from '../name-field.js';

const conn = (id, provider, model, extra = {}) => ({ id, name: `${id} name`, provider, model, apiKey: `key-${id}`, ...extra });
const MEM = conn('mem', 'zai-coding', 'small');
const MAIN = conn('main', 'nanogpt', 'big');
const TICKED = conn('ticked', 'openrouter', 'spare');
const OTHER = conn('other', 'openrouter', 'never-ticked');
const settings = (over = {}) => ({
  connections: [OTHER, MEM, MAIN, TICKED], primaryConnectionId: 'main', fallbackConnectionIds: ['ticked'],
  featureConnections: { memorization: 'mem' }, ...over,
});
const LIMIT = 'Provider zai-coding returned 429: {"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted."}}';
const ids = (chain) => chain.map(c => c.id);

test('the order: its own, the main one, the ticked ones, and never an unticked one', () => {
  assert.deepEqual(ids(memoryConnections(settings(), MEM)), ['mem', 'main', 'ticked']);
  assert.deepEqual(ids(memoryConnections(settings({ fallbackConnectionIds: [] }), MEM)), ['mem', 'main']);
  assert.deepEqual(ids(memoryConnections(settings(), MAIN)), ['main', 'ticked'], 'the main one is asked once');
  assert.deepEqual(ids(memoryConnections(settings({ memoryFallbacksEnabled: false }), MEM)), ['mem'], 'switched off');
});

test('a queued job carries no name, so the saved connection it came from is used', () => {
  const job = { provider: MEM.provider, model: MEM.model, apiKey: MEM.apiKey, baseUrl: null, sessionId: 's-1', messages: [] };
  assert.equal(memoryConnections(settings(), job)[0].name, 'mem name');
  // Its connection was deleted since: the job's own details still go first.
  const gone = memoryConnections(settings({ connections: [MAIN] }), job);
  assert.deepEqual(gone.map(c => c.model), ['small', 'big']);
});

test('any failure moves on, and later calls stay with the one that answered', async () => {
  const asked = [];
  const ask = memoryCaller({
    settings: settings(), first: MEM,
    call: async (c, args, { fallback }) => {
      asked.push([c.id, args, fallback]);
      if (c.id === 'mem') throw new Error('Provider zai-coding returned 401: bad key');
      return `${c.id} did ${args}`;
    },
  });
  assert.equal(await ask('one'), 'main did one');
  assert.equal(await ask('two'), 'main did two');
  assert.deepEqual(asked, [['mem', 'one', false], ['main', 'one', true], ['main', 'two', true]]);
});

test('when none answers, the error names each one and what it said', async () => {
  const ask = memoryCaller({
    settings: settings(), first: MEM,
    call: async (c) => { throw new Error(c.id === 'mem' ? LIMIT : `Provider ${c.provider} returned 503: down`); },
  });
  await assert.rejects(ask(), (err) => {
    assert.equal(err.message, 'No connection answered: mem name (usage limit reached), main name (error 503), ticked name (error 503)');
    assert.equal(err.usageLimited, false);
    return true;
  });
  const alone = memoryCaller({ settings: settings({ memoryFallbacksEnabled: false }), first: MEM, call: async () => { throw new Error(LIMIT); } });
  await assert.rejects(alone(), { message: LIMIT });
});

test('memoryChat: no connection is null, not an error', async () => {
  assert.equal(await memoryChat({}, null, { messages: [], where: 'x' }), null);
});

// ── The whole job ────────────────────────────────────────────────────
const job = (over = {}) => ({
  sessionId: 's-1', scope: 'session', topicId: 't', topicLabel: 'chat', audienceTag: 'village-room', baseUrl: null,
  provider: MEM.provider, model: MEM.model, apiKey: MEM.apiKey,
  messages: [
    { role: 'user', content: 'we painted the garden fence green this afternoon and it looks lovely' },
    { role: 'assistant', content: 'I like that green' },
  ],
  ...over,
});
const jobDeps = (callProvider, writes, s = settings()) => ({
  callProvider, readSettings: () => s,
  getRegistry: async () => ({ villagers: [] }), getRememberMap: async () => null, getStandingConsent: async () => ({}),
  getScheduleWindow: async () => ({ nodes: [], linked: [] }), listTrackers: async () => ({ ok: true, trackers: [] }),
  graphRelate: async () => ({ ok: true }), heldPromisesSince: async () => [], backPromises: async () => [],
  applyMemoryIntegrityGate: async () => ({ write: true }),
  createMemoryFull: async (m) => { writes.push(m); return { ok: true, id: `m-${writes.length}` }; },
});
const FACTS = { content: JSON.stringify({ facts: [{ content: 'My human painted the garden fence green.', category: 'basics', confidence: 1, temporality: 'episodic' }], relations: [] }), finishReason: 'stop' };

test('pipeline: the memory connection is used up, the main one saves the memory', async () => {
  _resetNameFieldCache();
  const sent = [], writes = [];
  await processJob(job(), jobDeps(async (req) => {
    sent.push(req);
    if (req.provider === 'zai-coding') throw new Error(LIMIT);
    return FACTS;
  }, writes));
  assert.deepEqual(sent.map(r => [r.provider, r.model, r.apiKey]), [['zai-coding', 'small', 'key-mem'], ['nanogpt', 'big', 'key-main']]);
  assert.deepEqual(sent[1].messages.map(m => m.content), sent[0].messages.map(m => m.content), 'asked the same thing');
  assert.equal(writes.length, 1);
  assert.match(writes[0].content, /fence/);
});

test('pipeline: switched off, the job waits for its own connection', async () => {
  const sent = [], writes = [];
  await assert.rejects(processJob(job(), jobDeps(async (req) => { sent.push(req.provider); throw new Error(LIMIT); }, writes, settings({ memoryFallbacksEnabled: false }))), { message: LIMIT });
  assert.deepEqual(sent, ['zai-coding']);
  assert.equal(writes.length, 0);
});

test('pipeline: a connection that refuses the name field is asked again without it before moving on', async () => {
  _resetNameFieldCache();
  const sent = [], writes = [];
  await processJob(job(), jobDeps(async (req) => {
    const named = req.messages.some(m => m.name);
    sent.push([req.provider, named]);
    if (named) throw new Error(`Provider ${req.provider} returned 400: unknown field name`);
    return FACTS;
  }, writes));
  assert.deepEqual(sent, [['zai-coding', true], ['zai-coding', false]]);
  assert.equal(writes.length, 1);
});
