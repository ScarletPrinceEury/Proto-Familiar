// Saying things to people who aren't my human (0.14.172, ward decision): warm
// people get a DM, neutral ones only a room we share, nobody else is written to
// first. What I set aside for someone comes up when they talk to me, and is done
// once I've really said it.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';

const { waysToReach, peopleICanReach, personNamedIn } = await import('../src/village/reach-policy.js');
const { reachPerson, readersOf, channelIdOf } = await import('../src/village/reach-person.js');
const { noteInRoom, seedRoomPresence, readRoomPresence, roomsWith, SEEN_WITHIN_MS } = await import('../src/village/room-presence.js');
const { thoughtsFor, settleHeldThoughts, heldForOthersLines, __resetHeldThoughtsForTest } = await import('../src/village/held-thoughts.js');
const { buildNoticingPrompt } = await import('../src/safety/noticing.js');
const { ponderOnce } = await import('../src/pondering/pondering.js');
const cerebellum = await import('../cerebellum.js');
const thalamus = await import('../thalamus.js');

const NOW = Date.parse('2026-12-29T18:00:00Z');
const GARDEN = 'discord:guild:42:channel:1001';
const QUIET = 'discord:guild:42:channel:1002';
const dc = (id) => [{ platform: 'discord', id }];
const registry = () => ({
  categories: [
    { id: 'strangers', name: 'Strangers', builtin: true, grants: {} },
    { id: 'friends', name: 'Friends', grants: { identityBasic: true, topics: { general: 'open' } } },
  ],
  villagers: [
    { id: 'v-wren', name: 'Wren', relationToFamiliar: 'warm', categoryIds: ['friends'], aliases: dc('501'), notes: 'plays the cello' },
    { id: 'v-sam', name: 'Sam', relationToFamiliar: 'neutral', categoryIds: ['friends'], aliases: dc('502') },
    { id: 'v-ida', name: 'Ida', relationToFamiliar: 'neutral', categoryIds: ['friends'], aliases: dc('503') },
    { id: 'v-lou', name: 'Lou', relationToFamiliar: 'unaware', categoryIds: ['friends'], aliases: dc('504') },
    { id: 'v-max', name: 'Max', relationToFamiliar: 'wary-of-ai', categoryIds: ['friends'], aliases: dc('505') },
    { id: 'v-new', name: 'Noor', relationToFamiliar: 'neutral', categoryIds: ['friends'], aliases: dc('506') },
  ],
  locations: [
    { key: GARDEN, label: 'the garden room', assignedCategoryId: 'friends', mode: 'active' },
    { key: QUIET, label: 'the quiet room', assignedCategoryId: 'friends', mode: 'strict' },
  ],
});
const everyone = Object.fromEntries(['v-wren', 'v-sam', 'v-lou', 'v-max', 'v-new'].map((id) => [id, NOW - 1000]));
const presence = { [GARDEN]: everyone, [QUIET]: { 'v-ida': NOW - 1000 } };
const who = (id) => registry().villagers.find((v) => v.id === id);
const ways = (id, opts = {}) => waysToReach(who(id), { registry: registry(), presence, nowMs: NOW, ...opts });
const hows = (r) => r.ways.map((w) => w.how);

let tmp;
beforeEach(() => { tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-reach-')); __resetHeldThoughtsForTest(); });
afterEach(() => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ } });

// ── who I may write to first ────────────────────────────────────────────────

test('warm gets a DM, then a shared room; neutral only the room; others not at all', () => {
  assert.deepEqual(hows(ways('v-wren')), ['dm', 'room']);
  assert.deepEqual(hows(ways('v-sam')), ['room']);
  assert.deepEqual(hows(ways('v-new')), ['room']);
  assert.match(waysToReach({ id: 'v-x', name: 'Xan', aliases: dc('9') }, { registry: registry(), presence }).why, /says they don't know about me/, 'nothing chosen is "unaware", as in the Village editor');
  assert.equal(ways('v-lou').why, "their Village entry says they don't know about me, so I don't write to them first");
  assert.match(ways('v-max').why, /rather not hear from an AI/);
  assert.equal(ways('v-lou').ways.length + ways('v-max').ways.length, 0);
});

test('every other stance in the Village editor means I don\'t write first', () => {
  for (const relationToFamiliar of ['unaware', 'tolerates-for-ward', 'wary-of-ai', 'hostile']) {
    const v = { ...who('v-wren'), relationToFamiliar };
    assert.equal(waysToReach(v, { registry: registry(), presence, nowMs: NOW }).ways.length, 0, relationToFamiliar);
    assert.ok(!peopleICanReach({ ...registry(), villagers: [v] }, { presence, nowMs: NOW }).length, relationToFamiliar);
  }
});

test('a room counts only when my human set it to active, and when they were there lately', () => {
  assert.match(ways('v-ida').why, /I only speak when I'm spoken to/);
  assert.match(ways('v-sam', { nowMs: NOW + SEEN_WITHIN_MS + 5000 }).why, /no room Sam and I have both been in/);
  assert.match(ways('v-wren', { isBlocked: (id) => id === '501' }).why, /Wren is blocked/);
});

test('a thought can be for anyone I could write to or share a room with, strict rooms included', () => {
  const ids = peopleICanReach(registry(), { presence, nowMs: NOW }).map((v) => v.id).sort();
  assert.deepEqual(ids, ['v-ida', 'v-new', 'v-sam', 'v-wren']);
});

test('an entry with no account says that, not that they turned me down', () => {
  const bare = (relationToFamiliar) => waysToReach({ id: 'v-x', name: 'Xan', aliases: [], relationToFamiliar }, { registry: registry(), presence, nowMs: NOW }).why;
  assert.equal(bare('unaware'), "there's no Discord account on their Village entry");
  assert.equal(bare(undefined), "there's no Discord account on their Village entry");
  assert.equal(bare('warm'), "there's no Discord account on their Village entry, and there's no room Xan and I have both been in lately");
});

test('"Ask Sam whether…" is for Sam', () => {
  const people = registry().villagers;
  assert.equal(personNamedIn('Ask Sam whether the kiln held', people)?.id, 'v-sam');
  assert.equal(personNamedIn('I want to tell Wren about the cello suite', people)?.id, 'v-wren');
  assert.equal(personNamedIn('Ask my human how Sam is doing', people), null, 'about Sam, not for Sam');
  assert.equal(personNamedIn('Ask Samantha about it', people), null, 'a longer name is someone else');
  assert.equal(personNamedIn('Sam likes kilns', people), null);
});

// ── who is where ────────────────────────────────────────────────────────────

test('rooms fill once from recent conversations, then from what people write', async () => {
  const logs = path.join(tmp, 'logs'); mkdirSync(logs);
  const file = path.join(tmp, 'presence.json');
  const put = (name, body, ageMs = 0) => {
    writeFileSync(path.join(logs, name), typeof body === 'string' ? body : JSON.stringify(body));
    const t = (Date.now() - ageMs) / 1000; utimesSync(path.join(logs, name), t, t);
  };
  put('a.json', { location: { key: GARDEN }, participants: [{ id: 'v-sam', name: 'Sam' }, { id: null, name: 'someone' }] });
  put('b.json', { location: { key: QUIET }, participants: [{ id: 'v-ida' }] }, SEEN_WITHIN_MS + 86_400_000);
  put('c.json', { location: { key: 'discord:dm:9' }, participants: [{ id: 'v-lou' }] });
  put('broken.json', '{');
  assert.deepEqual(await seedRoomPresence({ logsDir: logs }, file), { seeded: true, rooms: 1 });
  assert.deepEqual(Object.keys((await readRoomPresence(file))[GARDEN]), ['v-sam']);
  assert.deepEqual(await seedRoomPresence({ logsDir: logs }, file), { seeded: false }, 'only the first time');
  await Promise.all([noteInRoom({ locationKey: GARDEN, villagerId: 'v-wren' }, file), noteInRoom({ locationKey: QUIET, villagerId: 'v-sam' }, file)]);
  const now = await readRoomPresence(file);
  assert.deepEqual(roomsWith('v-sam', now, registry()).map((l) => l.key).sort(), [GARDEN, QUIET]);
  assert.deepEqual(roomsWith('v-wren', now, registry()).map((l) => l.key), [GARDEN]);
});

// ── writing to someone ──────────────────────────────────────────────────────

function outbox({ dmFails = false, restricted = async () => ({ hit: false }), thoughts = null } = {}) {
  const sent = []; const asked = []; const read = [];
  return {
    sent, asked, read,
    go: (villagerId, extra = {}) => reachPerson({
      villagerId, message: 'did the kiln hold?', loadRegistry: async () => registry(), readPresence: async () => presence, nowMs: NOW,
      send: async (m) => { sent.push(m); return dmFails && m.recipientUserId ? { ok: false, error: 'Cannot send messages to this user' } : { ok: true }; },
      searchRestricted: async (q) => { asked.push(q); return restricted(q); },
      ...(thoughts ? { readThoughts: async (q) => { read.push(q); return thoughts(q); } } : {}),
      ...extra,
    }),
  };
}

test('someone neutral is spoken to by name in our room, never in a DM', async () => {
  const o = outbox();
  const r = await o.go('v-sam');
  assert.deepEqual({ ok: r.ok, how: r.how, place: r.place }, { ok: true, how: 'room', place: 'Sam in the garden room' });
  assert.equal(o.sent.length, 1);
  assert.equal(o.sent[0].channelId, '1001');
  assert.equal(o.sent[0].recipientUserId, undefined);
  assert.deepEqual(o.sent[0].mention, { id: '502', name: 'Sam' });
});

test('a warm friend a DM can\'t get to (a bot) hears it in our room', async () => {
  const o = outbox({ dmFails: true });
  const r = await o.go('v-wren');
  assert.equal(r.how, 'room');
  assert.deepEqual(o.sent.map((m) => m.recipientUserId ?? m.channelId), ['501', '1001']);
});

test('what goes to a room is checked for everyone who reads there', async () => {
  const readers = readersOf({ how: 'room', location: registry().locations[0] }, who('v-sam'), registry(), presence);
  assert.equal(readers.location, GARDEN);
  assert.deepEqual(readers.participants.map((p) => p.id).sort(), Object.keys(everyone).sort());
  const reg = registry();
  reg.villagers.find((v) => v.id === 'v-lou').categoryIds = ['strangers'];
  const o = outbox();
  await o.go('v-sam', { loadRegistry: async () => reg });
  assert.equal(o.asked[0].roomAudience, 'strangers', 'someone there my human doesn\'t trust narrows it');
});

for (const [what, opts, extra, say] of [
  ['something private in it', { restricted: async () => ({ hit: true }) }, {}, /isn't cleared for Sam/],
  ['a check that couldn\'t run', { restricted: async () => ({ hit: false, failed: true }) }, {}, /privacy check couldn't run/],
  ['a village list that can\'t be read', {}, { loadRegistry: async () => { throw new Error('half-written'); } }, /privacy check couldn't run/],
  ['a held thought the room isn\'t cleared for', { thoughts: async () => ({ items: [] }) }, { thoughtId: 'kiln-a1' }, /isn't for everyone who reads there/],
]) {
  test(`it isn't sent with ${what}`, async () => {
    const o = outbox(opts);
    const r = await o.go('v-sam', extra);
    assert.equal(r.ok, false);
    assert.match(r.error, say);
    assert.equal(o.sent.length, 0);
  });
}

test('a held thought is read with the room\'s own gate before it goes', async () => {
  const o = outbox({ thoughts: async () => ({ items: [{ id: 'kiln-a1', content: 'x' }] }) });
  assert.equal((await o.go('v-sam', { thoughtId: 'kiln-a1' })).ok, true);
  assert.deepEqual(o.read[0].topicGrants, { general: 'open' });
  assert.ok(o.read[0].audiences.includes('friends') && !o.read[0].audiences.includes('ward-private'));
});

test('channel ids come from the location key', () => {
  assert.equal(channelIdOf(GARDEN), '1001');
  assert.equal(channelIdOf('discord:dm:5005'), '5005');
  for (const bad of ['web:session', '', null, 'discord:guild:42']) assert.equal(channelIdOf(bad), null);
});

// ── what I've set aside for them ────────────────────────────────────────────

const HELD = [{ id: 'kiln-a1', content: 'Ask Sam whether the pottery kiln held its heat overnight' }, { id: 'moss-b2', content: 'Tell Sam about the moss on the north wall' }, { id: 'jam-c3', content: 'Offer Sam the plum jam recipe' }];
const held = (over = {}) => thoughtsFor({ villager: who('v-sam'), isRoom: true, audiences: ['friends'], topicGrants: { general: 'open' }, read: async () => ({ items: HELD }), nowMs: NOW, ...over });

test('one at a time in a room, two in a DM, and a missing gate is a closed one', async () => {
  assert.deepEqual((await held()).map((t) => t.id), ['kiln-a1']);
  assert.deepEqual((await held({ isRoom: false })).map((t) => t.id), ['kiln-a1', 'moss-b2']);
  let q; await held({ audiences: undefined, topicGrants: null, read: async (a) => { q = a; return { items: [] }; } });
  assert.deepEqual([q.audiences, q.topicGrants], [[], {}]);
  assert.deepEqual(await held({ read: async () => { throw new Error('down'); } }), []);
});

test('said is done; unsaid rests after two turns and comes back later; a pass doesn\'t count', async () => {
  const dropped = [];
  const settle = (reply, shown, nowMs = NOW) => settleHeldThoughts({ reply, shown, name: 'Sam', drop: async (a) => { dropped.push(a.id); return { ok: true }; }, nowMs, deps: { readSettings: () => ({}), askModel: async () => '{"said":[]}', log: async () => {} } });
  for (let i = 0; i < 4; i += 1) await settle('', await held());
  assert.equal((await held())[0].id, 'kiln-a1', 'turns where I said nothing don\'t use it up');
  await settle('Soup first, then the train.', await held());
  await settle('Trains are late again.', await held());
  assert.equal((await held())[0].id, 'moss-b2', 'the next one gets its turn');
  assert.equal((await held({ nowMs: NOW + 7 * 3600e3 }))[0].id, 'kiln-a1', 'and it comes back');
  assert.deepEqual(dropped, []);
  await settle('Did the pottery kiln hold its heat overnight?', [{ id: 'kiln-a1', what: HELD[0].content, closes: 'said' }]);
  assert.deepEqual(dropped, ['kiln-a1']);
});

test('said, but the store can\'t take it off: it rests instead of being said again', async () => {
  const shown = [{ id: 'kiln-a1', what: HELD[0].content, closes: 'said' }];
  const r = await settleHeldThoughts({ reply: 'Did the pottery kiln hold its heat overnight?', shown, name: 'Sam', drop: async () => ({ ok: false, error: 'phylactery unavailable' }), nowMs: NOW, deps: { readSettings: () => ({}), log: async () => {} } });
  assert.deepEqual([r.said, r.resting], [[], ['kiln-a1']]);
  assert.equal((await held())[0].id, 'moss-b2');
});

test('in doubt, the question names who I was talking to', async () => {
  let prompt = '';
  await settleHeldThoughts({ reply: 'How is that pottery kiln these days, still warm?', shown: await held(), name: 'Sam', drop: async () => ({ ok: true }), nowMs: NOW, deps: { readSettings: () => ({}), askModel: async (p) => { prompt = p; return '{"said":[]}'; }, log: async () => {} } });
  assert.match(prompt, /^Here's what I just said to Sam:/);
});

test('a quiet moment lists what I hold for others, who for, and how it could go now', async () => {
  const all = [{ id: 'kiln-a1', villager_id: 'v-sam', content: 'Ask about the kiln' }, { id: 'suite-d4', villager_id: 'v-wren', content: 'The cello suite' }, { id: 'tea-e5', villager_id: 'v-lou', content: 'Tea' }];
  const reg = registry(); reg.locations = [];
  const got = await heldForOthersLines({ readAll: async () => ({ items: all }), loadRegistry: async () => reg, limit: 2 });
  assert.equal(got.total, 3);
  assert.match(got.lines[0], /^- \(kiln-a1\) for Sam: Ask about the kiln · not from me first: there's no room/);
  assert.match(got.lines[1], /^- \(suite-d4\) for Wren: The cello suite · a DM$/);
  assert.match(got.lines[2], /1 more/);
  assert.equal(await heldForOthersLines({ readAll: async () => { throw new Error('down'); }, loadRegistry: async () => reg }), null);
  const brief = buildNoticingPrompt({ heldForOthers: got });
  assert.match(brief, /Things I've been meaning to say to other people \(3 in all, oldest first\):\n- \(kiln-a1\)/);
  assert.match(brief, /relay_message/);
  assert.doesNotMatch(buildNoticingPrompt({}), /other people/);
});

// ── the tools ───────────────────────────────────────────────────────────────

function wire(over = {}) {
  const got = { sent: [], mirrored: [], dropped: [], noted: [] };
  cerebellum.initCerebellumTools({
    getVillageRegistry: async () => registry(),
    relayToDiscord: async (m) => { got.sent.push(m); return { ok: true, recorded: true }; },
    searchRestricted: async () => ({ hit: false }),
    mirrorToWard: async (m) => { got.mirrored.push(m); return { id: 'm' }; },
    readPrivateList: () => [],
    addVillagerTell: async (a) => { got.noted.push(a); return { ok: true, id: `t-${got.noted.length}` }; },
    listVillagerTells: async () => ({ items: HELD }),
    allVillagerTells: async () => ({ items: [{ id: 'kiln-a1', villager_id: 'v-sam', content: 'Ask about the kiln' }] }),
    dropVillagerTell: async ({ id }) => { got.dropped.push(id); return { ok: true, deleted: 1 }; },
    ...over,
  });
  return got;
}
const call = (name, args, ctx) => cerebellum.executeToolCall(name, JSON.stringify(args), ctx);

test('when my human asks, a relay to someone neutral is still a DM', async () => {
  const got = wire();
  await call('relay_message', { to: 'Sam', message: 'Running ten minutes late.' }, { wardPrivate: true });
  assert.equal(got.sent[0].recipientUserId, '502');
});

test('on my own idea the rule holds, whatever I asked for', async () => {
  const got = wire();
  for (const ctx of [{ noticing: true, wardPrivate: true }, { sitting: true, wardPrivate: true }]) {
    const out = await call('relay_message', { to: 'Lou', message: 'Hello!' }, ctx);
    assert.match(out, /^Not sent to Lou: their Village entry says they don't know about me, so I don't write to them first\. With note_to_tell_villager/);
  }
  assert.equal(got.sent.length + got.mirrored.length, 0);
});

test('a whole room, on my own idea: only an active one, and held when unsure', async () => {
  const own = { noticing: true, wardPrivate: true };
  const got = wire();
  assert.match(await call('relay_message', { to: 'the garden room', message: 'The moss is back.' }, own), /^Sent to the garden room/);
  assert.equal(got.sent[0].channelId, '1001');
  assert.equal(got.mirrored.length, 1);
  assert.match(await call('relay_message', { to: 'the quiet room', message: 'The moss is back.' }, own), /only speak when I'm spoken to/);
  assert.match(await call('relay_message', { to: 'the garden room', message: 'About that kiln.', thought: 'kiln-a1' }, own), /is for one person/);
  const dm = registry(); dm.locations.push({ key: 'discord:dm:504', label: 'Lou\'s DM', mode: 'active' });
  wire({ getVillageRegistry: async () => dm, relayToDiscord: async (m) => { got.sent.push(m); return { ok: true }; } });
  assert.match(await call('relay_message', { to: 'Lou\'s DM', message: 'Hello!' }, own), /needs the person's name/);
  wire({ searchRestricted: async () => ({ hit: false, failed: true }), relayToDiscord: async (m) => { got.sent.push(m); return { ok: true }; } });
  assert.match(await call('relay_message', { to: 'the garden room', message: 'The moss is back.' }, own), /privacy check couldn't run/);
  assert.equal(got.sent.length, 1, 'only the first one went');
  const asked = wire();
  assert.match(await call('relay_message', { to: 'the quiet room', message: 'Dinner at seven.' }, { wardPrivate: true }), /^Sent to the quiet room/, 'my human asking is different');
  assert.equal(asked.sent[0].channelId, '1002');
});

test('a warm friend, on my own idea: sent, my human sees it, and the thought is done', async () => {
  const got = wire();
  const out = await call('relay_message', { to: 'Wren', message: 'That cello suite is still in my head.', thought: 'kiln-a1' }, { noticing: true, wardPrivate: true });
  assert.match(out, /^Sent to Wren: .*kiln-a1 is done\.$/);
  assert.equal(got.sent[0].recipientUserId, '501');
  assert.match(got.mirrored[0].body, /cello suite/);
  assert.deepEqual(got.dropped, ['kiln-a1']);
});

test('setting something aside takes a name, and an unknown one is said, not kept', async () => {
  const got = wire();
  assert.match(await call('note_to_tell_villager', { villagerId: 'sam', what: 'the kiln' }), /^Noted \(t-1\)\. It comes up when Sam next talks to me\.$/);
  assert.equal(got.noted[0].villagerId, 'v-sam');
  assert.match(await call('note_to_tell_villager', { villagerId: 'Zed', what: 'the kiln' }), /don't know anyone called "Zed"/);
  assert.equal(got.noted.length, 1);
});

test('my intentions for someone move over in their own words, with a trace', async () => {
  const got = wire();
  const done = [];
  const reply = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
  delete process.env.PROTO_FAMILIAR_UNRUH_DISABLED;
  thalamus.__setPhylacteryClientForTest({ callTool: async () => reply({ ok: true }) });
  thalamus.__setUnruhClientForTest({ callTool: async ({ name, arguments: a }) => {
    if (name === 'intention_list') return reply({ ok: true, intentions: [{ id: 'i-1', what: 'Ask Sam about the kiln', status: 'active' }, { id: 'i-2', what: 'Tell Sam about the moss', status: 'active' }] });
    if (name === 'intention_done' || name === 'intention_complete') { done.push(a); return reply({ ok: true, updated: 1 }); }
    return reply({ ok: true });
  } });
  try {
    const out = await call('note_to_tell_villager', { villagerId: 'Sam', intention_ids: ['i-1', 'i-2', 'i-9'] });
    assert.match(out, /Moved to what I want to say to Sam: i-1, i-2\. Not moved: i-9/);
    assert.deepEqual(got.noted.map((n) => n.content), ['Ask Sam about the kiln', 'Tell Sam about the moss']);
    assert.deepEqual(done.map((d) => [d.id, d.outcome, d.went_into]), [['i-1', 'moved', 't-1'], ['i-2', 'moved', 't-2']]);
    const list = await call('intention_list', {}, { wardPrivate: true });
    assert.match(list, /For other people \(1\):\n- \(kiln-a1\) for Sam/);
    assert.doesNotMatch(await call('intention_list', {}, { wardPrivate: false }), /For other people/, 'not where others are');
  } finally {
    thalamus.__setPhylacteryClientForTest(null); thalamus.__setUnruhClientForTest(null);
    process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';
  }
});

test('a ponder\'s "Ask Sam…" with nobody named goes to Sam, not onto my human\'s list', async () => {
  const kept = [];
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: 'Kilns', content: 'They hold heat.', wants_to_save: [{ kind: 'tell', summary: 'Ask Sam whether the kiln held' }, { kind: 'tell', summary: 'Tell my human about kilns' }] }) } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  try {
    const r = await ponderOnce({ topic: 'kilns', provider: 'custom', apiKey: 'k', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', tomesDir: tmp, grounding: { villagers: [{ id: 'v-sam', name: 'Sam' }] }, storeTell: async (t) => { kept.push(t.summary); return { ok: true, id: 'x' }; } });
    assert.deepEqual(r.villager_tells.map((t) => [t.recipient, t.summary]), [['v-sam', 'Ask Sam whether the kiln held']]);
    assert.deepEqual(kept, ['Tell my human about kilns']);
  } finally { globalThis.fetch = real; }
});

test('a held message my human lets go takes the thought with it', async () => {
  const { holdRelay, releaseHeldRelay } = await import('../src/village/held-relays.js');
  const file = path.join(tmp, 'held.json');
  const rec = await holdRelay({ targetName: 'Sam', delivery: { channelId: '1001', mention: { id: '502', name: 'Sam' } }, message: 'm', reason: 'shape', thoughtId: 'kiln-a1', file });
  const dropped = []; const sent = [];
  const r = await releaseHeldRelay(rec.id, { file, send: async (m) => { sent.push(m); return { ok: true }; }, dropThought: async ({ id }) => { dropped.push(id); } });
  assert.equal(r.ok, true);
  assert.deepEqual(dropped, ['kiln-a1']);
  assert.deepEqual(sent[0].mention, { id: '502', name: 'Sam' });
});
