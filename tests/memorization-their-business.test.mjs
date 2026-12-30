// Something my human told me in private that's somebody else's own business
// (tellsTheirBusiness). A person who isn't in the Village used to drop out of a
// fact's subjects, so "Juno's in hospital" was stored like a fact about my human and
// opened by topic. Being mentioned is still no reason to lock a fact.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { processJob, tellsTheirBusiness, buildPrompt } from '../src/memory/memorization.js';

const registry = { categories: [{ id: 'friends', name: 'Friends', grants: {} }], villagers: [
  { id: 'v-sam', name: 'Sam', standingConsent: { wardAgreed: true, villagerAgreed: true }, disclosure: { basics: 'friends' } },
] };
const MESSAGES = [{ role: 'user', content: 'Juno is ill.' }, { role: 'assistant', content: 'Oh no.' }];

/** What gets stored for these facts, through the whole job. */
async function kept(facts, { audienceTag = 'ward-private' } = {}) {
  const writes = [];
  await processJob({ sessionId: 's-1', scope: 'session', topicId: 't', topicLabel: 'chat', provider: 'nanogpt', apiKey: 'sk-test', model: 'm', baseUrl: null, audienceTag, messages: MESSAGES }, {
    readSettings: () => ({ userName: 'Alex', charName: 'Moss' }),
    callProvider: async () => ({ content: JSON.stringify({ facts: facts.map((f) => ({ confidence: 1, temporality: 'episodic', ...f })), relations: [] }), finishReason: 'stop' }),
    getRegistry: async () => registry,
    getRememberMap: async () => null,
    getStandingConsent: async () => ({}),
    getScheduleWindow: async () => ({ nodes: [], linked: [] }),
    graphRelate: async () => ({ ok: true }),
    createMemoryFull: async (m) => { writes.push(m); return { ok: true, id: `mem-${writes.length}`, merged: true }; },
    applyMemoryIntegrityGate: async ({ memoryArgs }) => ({ write: true, action: 'write', memoryArgs }),
    listTrackers: async () => ({ ok: true, trackers: [] }),
    logTrackerEntry: async () => ({ ok: true }),
    heldPromisesSince: async () => [],
    backPromises: async () => [],
  });
  return Object.fromEntries(writes.map((w) => [w.content, [w.audience, w.sourceMeta?.about]]));
}

test('PIPELINE: where a fact with somebody else in it lands', async () => {
  const out = await kept([
    { content: 'Juno is in hospital.', category: 'health_info', subjects: ['Juno'], their_business: true },
    { content: 'Juno came over for tea.', category: 'basics', subjects: ['Juno'], their_business: false },
    { content: 'Juno feels low.', category: 'emotional_content', subjects: ['Juno'] },
    { content: 'Juno has a bike.', category: 'basics', subjects: ['Juno'] },
    { content: 'Alex drove Rowan to the clinic.', category: 'whereabouts', subjects: [], their_business: true },
    { content: 'Alex likes rain.', category: 'views', subjects: ['Alex'] },
    { content: 'Usagi loves Mamoru.', category: 'relationships', subjects: ['Usagi'], fictional: true },
    { content: 'Sam moved to a new team.', category: 'basics', subjects: ['Sam'], their_business: true },
    { content: 'Sam and Juno split up.', category: 'basics', subjects: ['Sam', 'Juno'], their_business: true },
  ]);
  const open = ['ward-content-gated', undefined];
  assert.deepEqual(out, {
    'Juno is in hospital.': ['ward-private', ['Juno']],
    'Juno came over for tea.': open,
    'Juno feels low.': ['ward-private', ['Juno']],
    'Juno has a bike.': open,
    'Alex drove Rowan to the clinic.': ['ward-private', undefined],
    'Alex likes rain.': open,
    'Usagi loves Mamoru.': open,
    'Sam moved to a new team.': ['friends', undefined],   // Sam picked that circle for it
    'Sam and Juno split up.': ['ward-private', ['Juno']], // Juno didn't
  });
});

test('PIPELINE: a shared room heard it already, so it stays in that room as before', async () => {
  const out = await kept([{ content: 'Juno is in hospital.', category: 'health_info', subjects: ['Juno'], their_business: true }], { audienceTag: 'friends' });
  assert.deepEqual(out, { 'Juno is in hospital.': ['friends', undefined] });
});

test('my own answer counts; without one, only the tender kinds stay', () => {
  const t = (fact, category, strangers = ['Juno']) => tellsTheirBusiness(fact, { category, strangers });
  assert.deepEqual([t({}, 'health_info'), t({}, 'whereabouts'), t({}, 'basics'), t({}, 'views'), t({}, 'health_info', [])], [true, true, false, false, false]);
  assert.deepEqual([t({ their_business: false }, 'health_info'), t({ their_business: true }, 'basics', []), t({ their_business: true, fictional: true }, 'basics')], [false, true, false]);
  assert.match(buildPrompt(MESSAGES), /"their_business": false,[^]*their_business — true when/);
});
