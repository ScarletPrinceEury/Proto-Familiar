// Other names people go by (0.14.181): a message to a nickname gets to the
// person, wherever I work out who somebody means. The room gate stays out of
// it: calling yourself by somebody's nickname gets you nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { extractFunctionSource } from './_vm-extract.mjs';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';

const { cleanNicknames, peopleCalled, personCalled, personToReach, villageNames, MAX_NICKNAMES } = await import('../src/village/names.js');
const { appendRelayLine } = await import('../src/village/relay-log.js');
const { personNamedIn } = await import('../src/village/reach-policy.js');
const { normalizeRegistry, upsertVillager } = await import('../src/village/village.js');
const { buildVillagePresenceBlock } = await import('../src/village/village-presence.js');
const { audienceTagFor, resolveAudience } = await import('../src/village/audience.js');
const { villagerMatchers, namedVillagers } = await import('../src/tomes/tome-audience.js');
const { peopleNames, checkTomeTag } = await import('../src/tomes/tome-tags.js');
const { getWarmVillagers, buildReachoutPrompt } = await import('../src/warmth/reachout.js');
const { processJob, buildVillagerLegendBlock } = await import('../src/memory/memorization.js');
const { applyMemoryIntegrityGate } = await import('../src/safety/memory-integrity.js');
const cerebellum = await import('../cerebellum.js');

const dc = (id, handle) => [{ platform: 'discord', id, ...(handle ? { handle } : {}) }];
const registry = (extra = []) => normalizeRegistry({
  categories: [{ id: 'friends', name: 'Friends', grants: { identityBasic: true } }],
  villagers: [
    { id: 'v-rowan', name: 'Rowan Hale', nicknames: ['Moth', 'R'], relationToFamiliar: 'warm', categoryIds: ['friends'], aliases: dc('501', 'mothwing') },
    { id: 'v-sam', name: 'Sam', categoryIds: ['friends'], aliases: dc('502') },
    ...extra,
  ],
});
const EMPTY_TWIN = { id: 'v-moth', name: 'Moth' };
const names = (list) => list.map((v) => v.id);

// ── the names themselves ────────────────────────────────────────────────────

test('nicknames: trimmed, once each, never the name itself, a list or a comma line', () => {
  assert.deepEqual(cleanNicknames([' Moth ', 'moth', '@Moth', 'Little   Ro', '', null, 7, 'Rowan'], 'rowan'), ['Moth', 'Little Ro']);
  assert.deepEqual(cleanNicknames('Moth, Ro,, '), ['Moth', 'Ro']);
  assert.deepEqual(cleanNicknames(undefined), []);
  assert.equal(cleanNicknames(Array.from({ length: 40 }, (_, i) => `n${i}`)).length, MAX_NICKNAMES);
});

test('an entry keeps them, a save that leaves them out changes nothing, an empty list clears them', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-names-'));
  const filePath = path.join(dir, 'village.json');
  try {
    const made = await upsertVillager({ name: 'Rowan', nicknames: ['Moth', 'rowan'] }, { filePath });
    assert.deepEqual(made.nicknames, ['Moth']);
    assert.deepEqual((await upsertVillager({ id: made.id, notes: 'likes moss' }, { filePath })).nicknames, ['Moth']);
    assert.deepEqual(normalizeRegistry(JSON.parse(readFileSync(filePath, 'utf8'))).villagers[0].nicknames, ['Moth']);
    assert.equal('nicknames' in await upsertVillager({ id: made.id, nicknames: [] }, { filePath }), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('somebody is found by id, name, nickname or handle, whatever the case or a leading @', () => {
  for (const q of ['v-rowan', 'rowan hale', 'MOTH', '@moth', ' Moth ', 'mothwing', 'r']) assert.deepEqual(names(peopleCalled(registry(), q)), ['v-rowan'], q);
  assert.deepEqual(peopleCalled(registry(), 'Rowan'), [], 'half a name is not a match');
  assert.deepEqual(peopleCalled(registry(), ''), []);
  assert.deepEqual(villageNames(registry()), ['Rowan Hale', 'Moth', 'Sam'], 'a one-letter nickname is no word to scan for');
});

test('two people with the name: a message goes to the only one with an account, and to nobody when that is not clear', () => {
  assert.equal(personToReach(registry([EMPTY_TWIN]), 'Moth').person.id, 'v-rowan');
  const both = personToReach(registry([{ ...EMPTY_TWIN, aliases: dc('503') }]), 'Moth');
  assert.equal(both.person, null);
  assert.deepEqual(names(both.several), ['v-rowan', 'v-moth']);
  assert.equal(personToReach(registry([{ ...EMPTY_TWIN, aliases: dc('503') }]), 'v-moth').person.id, 'v-moth', 'an id always settles it');
});

test('in a text, a name belongs to the one really called that; a nickname two people share says nothing', () => {
  assert.equal(personCalled(registry(), 'moth').id, 'v-rowan');
  assert.equal(personCalled(registry([EMPTY_TWIN]), 'Moth').id, 'v-moth');
  assert.equal(personCalled(registry([{ id: 'v-ida', name: 'Ida', nicknames: ['Moth'] }]), 'Moth'), null);
});

// ── passing messages on ─────────────────────────────────────────────────────

function wire(reg) {
  const got = { sent: [], logged: [], noted: [], upserts: [] };
  cerebellum.initCerebellumTools({
    getVillageRegistry: async () => reg,
    upsertVillager: async (a) => { got.upserts.push(a); return { id: a.id ?? 'v-new', name: a.name ?? reg.villagers.find((v) => v.id === a.id)?.name, nicknames: a.nicknames }; },
    relayToDiscord: async (m) => { got.sent.push(m); return { ok: true, recorded: true }; },
    logRelay: async (l) => { got.logged.push(l); },
    searchRestricted: async () => ({ hit: false }),
    mirrorToWard: async () => ({ id: 'm' }),
    readPrivateList: () => ['Tilly Marsh'],
    addVillagerTell: async (a) => { got.noted.push(a); return { ok: true, id: 't-1' }; },
  });
  return got;
}
const call = (name, args, ctx = { wardPrivate: true }) => cerebellum.executeToolCall(name, JSON.stringify(args), ctx);

test('a relay to a nickname reaches the person, past an empty entry with that name', async () => {
  const got = wire(registry([EMPTY_TWIN]));
  assert.match(await call('relay_message', { to: 'Moth', message: 'Soup at seven.' }), /^Sent to Rowan Hale: "Soup at seven\."/);
  assert.equal(got.sent[0].recipientUserId, '501');
  assert.equal(got.logged.length, 0, 'the sender logs the ones that go out');
});

test('two reachable people with the name: nothing goes, and I hear which ids to pick from', async () => {
  const got = wire(registry([{ ...EMPTY_TWIN, aliases: dc('503') }]));
  assert.equal(await call('relay_message', { to: 'Moth', message: 'Soup at seven.' }),
    'Not sent: more than one person in the Village goes by "Moth": Rowan Hale (id: v-rowan), Moth (id: v-moth). I use the id of the one I mean as "to".');
  assert.match(await call('note_to_tell_villager', { villagerId: 'Moth', what: 'The moss is back.' }), /^Nothing noted yet: more than one person/);
  assert.equal(got.sent.length + got.noted.length, 0);
  assert.match(await call('relay_message', { to: 'v-moth', message: 'Soup at seven.' }), /^Sent to Moth/);
});

test('something I set aside for a nickname is held for the person', async () => {
  const got = wire(registry());
  assert.match(await call('note_to_tell_villager', { villagerId: 'moth', what: 'The moss is back.' }), /comes up when Rowan Hale next talks to me/);
  assert.equal(got.noted[0].villagerId, 'v-rowan');
  wire(registry([{ id: 'v-pat', name: 'Pat' }]));
  assert.match(await call('note_to_tell_villager', { villagerId: 'Pat', what: 'The moss is back.' }), /There's no Discord account on Pat's Village entry yet, so it waits until there is\.$/);
  assert.doesNotMatch(await call('note_to_tell_villager', { villagerId: 'Sam', what: 'The moss is back.' }), /account/);
});

test('every relay that does not go out is logged with why, minus what my human keeps between us', async () => {
  const got = wire(registry([{ id: 'v-pat', name: 'Pat' }]));
  await call('relay_message', { to: 'Nobody', message: 'hello' });
  await call('relay_message', { to: 'Pat', message: 'ask Tilly Marsh' });
  await call('relay_message', { to: 'Sam', message: 'hello' }, { noticing: true, wardPrivate: true });
  cerebellum.initCerebellumTools({ relayToDiscord: async () => ({ ok: false, error: 'Cannot send messages to this user' }) });
  await call('relay_message', { to: 'Sam', message: 'hello' });
  cerebellum.initCerebellumTools({ readPrivateList: () => { throw new Error('unreadable'); } });
  await call('relay_message', { to: 'Pat', message: 'ask Tilly Marsh' });
  assert.deepEqual(got.logged.map((l) => [l.to, l.sent]), [['Nobody', false], ['Pat', false], ['Sam', false], ['Sam', false], ['Pat', false]]);
  assert.match(got.logged[0].why, /I don't know anyone or any place called "Nobody".*village_upsert, also_called/);
  assert.equal(got.logged[1].text, 'ask [private]');
  assert.match(got.logged[2].why, /says they don't know about me/);
  assert.match(got.logged[3].why, /Cannot send messages/);
  assert.equal(got.logged[4].text, null, 'without the list, the words stay out');
});

test('a log that cannot be written never changes the answer', async () => {
  wire(registry());
  cerebellum.initCerebellumTools({ logRelay: async () => { throw new Error('disk full'); } });
  assert.match(await call('relay_message', { to: 'Nobody', message: 'hello' }), /I don't know anyone/);
});

test('the relay log is one line per message', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-relaylog-'));
  const file = path.join(dir, 'logs', 'relays.jsonl');
  try {
    await appendRelayLine({ to: 'Sam', sent: false, why: 'no account', text: 'two\nlines' }, file);
    await appendRelayLine({ to: 'Sam', text: 'hi', at: '2026-01-01T00:00:00Z' }, file);
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].sent, false);
    assert.ok(Date.parse(lines[0].at));
    assert.equal(lines[1].at, '2026-01-01T00:00:00Z');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── keeping the entries ─────────────────────────────────────────────────────

test('I add and take off other names without losing the ones there', async () => {
  const got = wire(registry());
  assert.match(await call('village_upsert', { id: 'v-rowan', also_called: ['Ro', 'moth'] }), /^Rowan Hale updated in the Village \(id: v-rowan\), also called Moth, R, Ro\./);
  assert.deepEqual(got.upserts[0].nicknames, ['Moth', 'R', 'Ro']);
  await call('village_upsert', { id: 'v-rowan', no_longer_called: ['MOTH'] });
  assert.deepEqual(got.upserts[1].nicknames, ['R']);
  await call('village_upsert', { id: 'v-rowan', notes: 'likes moss' });
  assert.equal('nicknames' in got.upserts[2], false, 'untouched when I don\'t mention them');
  assert.match(await call('village_upsert', { id: 'v-sam', also_called: 'Moth' }), /There's another entry that goes by Moth: Rowan Hale \(id: v-rowan\)\./);
});

test('no second entry for somebody who has one', async () => {
  const got = wire(registry());
  assert.match(await call('village_upsert', { name: 'Moth' }), /^Not added: somebody in the Village already goes by "Moth": Rowan Hale \(id: v-rowan\)\./);
  assert.equal(got.upserts.length, 0);
  assert.match(await call('village_upsert', { name: 'Moth (from work)' }), /added in the Village/);
});

test('village_lookup finds them by nickname and shows it', async () => {
  wire(registry());
  const out = await call('village_lookup', { name: 'moth' });
  assert.match(out, /- Rowan Hale \(id: v-rowan\), also called Moth, R — reachable on Discord/);
  assert.doesNotMatch(out, /Sam/);
});

// ── knowing who's meant ─────────────────────────────────────────────────────

test('naming them by nickname brings up their card, with the name on it', () => {
  const block = (text) => buildVillagePresenceBlock({ registry: registry(), text });
  assert.match(block('how is Moth doing?'), /- Rowan Hale, also called Moth, R/);
  assert.equal(block('r u there? mothballs'), '', 'one letter or part of a word is not them');
});

test('"Ask Moth whether…" is for Rowan', () => {
  assert.equal(personNamedIn('Ask Moth whether the kiln held', registry().villagers)?.id, 'v-rowan');
  assert.equal(personNamedIn('Ask Mothers about it', registry().villagers), null);
});

test('my warm reach-out and a ponder see the nickname beside the name', () => {
  const warm = getWarmVillagers(registry());
  assert.match(buildReachoutPrompt({ warmVillagers: warm }), /Rowan Hale \(villagerId v-rowan\), also called Moth, R/);
});

test('a tome note that uses a nickname is about that person', () => {
  const m = villagerMatchers(registry());
  assert.deepEqual(names(namedVillagers({ content: 'Moth hates coriander.' }, m)), ['v-rowan']);
  assert.deepEqual(names(namedVillagers({ content: 'Rowan Hale hates coriander.' }, m)), ['v-rowan']);
  assert.deepEqual(namedVillagers({ content: 'Moths ate the jumper.' }, m), []);
  assert.deepEqual(checkTomeTag('self', 'Moth hates coriander.', peopleNames({ registry: registry() })), { tag: 'general:sensitive', heldBy: 'moth' });
});

test('pipeline: a fact about "Moth" is filed as about Rowan, under Rowan\'s own settings', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-names-mem-'));
  try {
    const run = async (remember) => {
      const writes = []; const prompts = [];
      const reg = registry(); reg.villagers[0].remember = remember;
      await processJob({
        sessionId: 's-names', scope: 'session', topicId: 't', topicLabel: 'chat', audienceTag: 'ward-private',
        messages: [{ role: 'user', content: 'Moth got the job at the pottery studio, long enough to keep' }, { role: 'assistant', content: 'oh lovely, tell Moth well done' }],
        provider: 'nanogpt', apiKey: 'sk-test', model: 'm', baseUrl: null,
      }, {
        callProvider: async (...a) => { prompts.push(JSON.stringify(a)); return { content: JSON.stringify({ facts: [{ content: 'Rowan started at the pottery studio.', category: 'basics', subjects: ['Moth'], confidence: 1, temporality: 'standing' }], relations: [] }), finishReason: 'stop' }; },
        getRegistry: async () => reg, getRememberMap: async () => null, getStandingConsent: async () => ({}),
        getScheduleWindow: async () => ({ nodes: [], linked: [] }), listTrackers: async () => ({ trackers: [] }),
        heldPromisesSince: async () => [], backPromises: async () => [],
        createMemoryFull: async (m) => { writes.push(m); return { ok: true, id: 'm1' }; },
        applyMemoryIntegrityGate: (a) => applyMemoryIntegrityGate({ ...a, tomesDir: dir }),
      });
      return { writes, prompts };
    };
    const kept = await run({ basics: true });
    assert.equal(kept.writes.length, 1);
    assert.match(JSON.stringify(kept.writes[0]), /v-rowan/, 'filed under them');
    assert.match(kept.prompts[0], /Rowan Hale, also called Moth, R/, 'the extraction is told who Moth is');
    await assert.rejects(run({ basics: false }), /dropped by remember gate/, 'their "never" holds under a nickname too');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the legend does not card somebody for a one-letter nickname', () => {
  assert.equal(buildVillagerLegendBlock([{ role: 'user', content: 'r u coming over later today?' }, { role: 'assistant', content: 'yes!' }], registry(), { wardName: 'W' }), '');
});

// ── the page ────────────────────────────────────────────────────────────────

const page = (() => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({});
  vm.runInContext(['vlNamesOf', 'villagerCalled', 'vlNameClashText'].map((n) => extractFunctionSource(src, n)).join('\n'), ctx);
  return ctx;
})();

test('the editor says which of two entries is the spare, whichever one is open', () => {
  const reg = registry([EMPTY_TWIN]);
  const clash = (id, typed, hasDiscord) => page.vlNameClashText(reg, id, typed, hasDiscord);
  assert.equal(clash('v-rowan', ['Rowan Hale', 'Moth'], true), "There's another entry that goes by Moth. If that's the same person, the other one can go, this one has the Discord account.");
  assert.equal(clash('v-moth', ['Moth', ''], false), "There's another entry that goes by Moth (Rowan Hale). If that's the same person, this one can go, the other has the Discord account.");
  assert.equal(clash(null, ['sam'], true), "There's another entry that goes by Sam. If that's the same person, one of the two can go.");
  assert.equal(clash('v-sam', ['Sam', ' '], true), '');
});

test('"who\'s here" takes a nickname my human types, but not one two people share', () => {
  assert.equal(page.villagerCalled(registry(), ' moth ').id, 'v-rowan');
  assert.equal(page.villagerCalled(registry([EMPTY_TWIN]), 'Moth').id, 'v-moth', 'the real name first');
  assert.equal(page.villagerCalled(registry([{ id: 'v-ida', name: 'Ida', nicknames: ['Moth'] }]), 'Moth'), null);
  assert.equal(page.villagerCalled(null, 'Moth'), null);
});

// ── what it must not do ─────────────────────────────────────────────────────

test('a stranger who calls themselves by a nickname is still a stranger to the room gate', () => {
  const reg = registry();
  const as = (name) => resolveAudience({ location: null, participants: [{ id: null, name }] }, reg);
  assert.deepEqual(as('Moth'), as('Some Stranger'));
  assert.notDeepEqual(as('Moth'), as('Rowan Hale'));
  assert.equal(audienceTagFor({ participants: [{ id: null, name: 'Moth' }] }, reg), audienceTagFor({ participants: [{ id: null, name: 'Some Stranger' }] }, reg));
});
