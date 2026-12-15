// The memory extractor is told which day each message is from. The
// transcript used to carry no dates, so a fact that named a day was a guess:
// one day's morning lines could be filed under the next day's name. Code now
// writes a "[Day: …]" line, on my human's clock, before each day's first
// message, and the prompt says to take day names from those.

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROTO_FAMILIAR_NAME_FIELDS_DISABLED = '1';

const { buildExtractionMessages, dayMarkerText, buildPrompt, buildSharedRoomPrompt, processJob } = await import('../src/memory/memorization.js');

const SLICE = [
  { role: 'assistant', content: 'Morning. Tea first, then the bag by the door.', timestamp: '2030-03-05T06:00:00Z' },
  { role: 'user', content: 'up, tea made', timestamp: '2030-03-05T06:20:00Z' },
  { role: 'assistant', content: 'Good. Pottery at nine.', timestamp: '2030-03-05T06:21:00Z' },
  { role: 'user', content: 'back home, tired but good', timestamp: '2030-03-05T23:30:00Z' },
  { role: 'assistant', content: 'Proud of you. Sleep.', timestamp: '2030-03-05T23:31:00Z' },
];

test('day markers are written on my human\'s clock, not the server\'s', () => {
  assert.equal(dayMarkerText('2030-03-05T23:30:00Z', 'Europe/Berlin'), '[Day: Wednesday, 6 March 2030]');
  assert.equal(dayMarkerText('2030-03-05T23:30:00Z', 'America/Los_Angeles'), '[Day: Tuesday, 5 March 2030]');
  assert.equal(dayMarkerText('not a date', 'Europe/Berlin'), null);
  assert.match(dayMarkerText('2030-03-05T12:00:00Z', 'Not/AZone'), /^\[Day: \w+day, \d+ March 2030\]$/, 'an unknown zone falls back, never throws');
});

test('a marker goes before the first message of each day, and only there', () => {
  const msgs = buildExtractionMessages({ instructions: 'notes', messages: SLICE, settings: { wardTimeZone: 'Europe/Berlin' } });
  const markers = msgs.filter(m => m.role === 'system' && m.content.startsWith('[Day:'));
  assert.deepEqual(markers.map(m => m.content), ['[Day: Tuesday, 5 March 2030]', '[Day: Wednesday, 6 March 2030]']);
  const i = msgs.findIndex(m => m.content === '[Day: Wednesday, 6 March 2030]');
  assert.equal(msgs[i + 1].content, 'back home, tired but good', 'the late-night line starts the next day in Berlin');
  assert.equal(msgs[0].content, 'notes');
  assert.equal(msgs.at(-1).role, 'system', 'the closing cue stays last');
});

test('messages without timestamps get no markers', () => {
  const msgs = buildExtractionMessages({ instructions: 'notes', messages: SLICE.map(({ timestamp, ...m }) => m) });
  assert.equal(msgs.filter(m => String(m.content).startsWith('[Day:')).length, 0);
});

test('both extraction prompts say to take day names from the markers', () => {
  for (const p of [buildPrompt(SLICE), buildSharedRoomPrompt(SLICE)]) assert.match(p, /\[Day: …\] lines in the logs/);
});

test('PIPELINE: processJob sends the markers to the extractor', async () => {
  const sent = [];
  await processJob({
    sessionId: 's-day-1', scope: 'session', topicId: 't', topicLabel: 'chat',
    provider: 'nanogpt', apiKey: 'sk-test', model: 'm', baseUrl: null, audienceTag: 'ward-private', messages: SLICE,
  }, {
    readSettings: () => ({ wardTimeZone: 'Europe/Berlin', followupsEnabled: false }),
    callProvider: async ({ messages }) => { sent.push(messages); return { content: JSON.stringify({ facts: [{ content: 'My human made it to pottery.', category: 'basics', confidence: 1, temporality: 'episodic' }], relations: [] }), finishReason: 'stop' }; },
    getRegistry: async () => ({ villagers: [] }),
    getRememberMap: async () => null,
    getStandingConsent: async () => ({}),
    getScheduleWindow: async () => ({ nodes: [], linked: [] }),
    graphRelate: async () => ({ ok: true }),
    createMemoryFull: async () => ({ ok: true, id: 'mem-x' }),
    applyMemoryIntegrityGate: async ({ memoryArgs }) => ({ write: true, action: 'write', memoryArgs }),
    listTrackers: async () => ({ ok: true, trackers: [] }),
    logTrackerEntry: async () => ({ ok: true }),
    heldPromisesSince: async () => [],
    backPromises: async () => [],
  });
  assert.ok(sent.length, 'the extractor was called');
  assert.ok(sent[0].some(m => m.content === '[Day: Tuesday, 5 March 2030]'));
});
