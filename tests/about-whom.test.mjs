// Who a memory I put down is about, and what follows from it (src/memory/about-whom.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { aboutWhom, staysPrivate, aboutFields, aboutWords } from '../src/memory/about-whom.js';

const registry = { villagers: [
  { id: 'v-sam', name: 'Sam', nicknames: ['Moth'] }, { id: 'v-pair', name: 'Rowan and Kit' },
  { id: 'v-1', name: 'Rowan', nicknames: ['Ro'] }, { id: 'v-2', name: 'Robin', nicknames: ['Ro'] },
] };
const who = (about) => aboutWhom(about, { registry, userName: 'Alex', charName: 'Moss' });
const short = (w) => [w.me, w.ward, w.unsure, w.people.map((v) => v.id), w.others];

test('my human and me, by whatever we are called', () => {
  for (const s of ['Alex', '@alex', 'my human', '{{user}}', 'Alex.']) assert.deepEqual(short(who(s)), [false, true, false, [], []], s);
  for (const s of ['me', 'Moss', 'myself', ['I']]) assert.deepEqual(short(who(s)), [true, false, false, [], []], String(s));
  assert.deepEqual(short(who(['Alex', 'me'])), [true, true, false, [], []]);
});

test('friends by name or nickname, once each, and people who are not in the Village', () => {
  assert.deepEqual(short(who(['Moth', 'sam', 'me'])), [true, false, false, ['v-sam'], []]);
  assert.deepEqual(short(who('Sam, Juno and Alex')), [false, true, false, ['v-sam'], ['Juno']]);
  assert.deepEqual(short(who('Rowan and Kit')), [false, false, false, ['v-pair'], []], 'one entry with "and" in its name');
});

test('nothing said, nobody, not sure, or a name two people share', () => {
  for (const s of [undefined, null, []]) assert.equal(who(s), null);
  assert.deepEqual(short(who('nobody')), [false, false, false, [], []]);
  for (const s of ['unsure', 'not sure', '', ['?']]) assert.equal(who(s).unsure, true, String(s));
  assert.deepEqual([who('Ro').unsure, who('Ro').unclear], [true, ['Ro could be Rowan (id: v-1), Robin (id: v-2)']]);
  assert.deepEqual(who(['Rowan']).people.map((v) => v.id), ['v-1'], 'an actual name is never unclear');
});

test('only what is about my human or me, and not marked private, can ever be opened', () => {
  for (const s of ['Alex', 'me', 'nobody']) assert.deepEqual([staysPrivate(who(s)), aboutFields(who(s))], [false, {}], s);
  assert.equal(staysPrivate(null), false);
  assert.deepEqual(aboutFields(null, true), { sourceMeta: { stays_private: true } });
  assert.deepEqual(aboutFields(who(['Alex', 'Sam', 'Juno'])), { sourceMeta: { about: ['v-sam', 'Juno'], stays_private: true } });
  assert.deepEqual(aboutFields(who('unsure')), { sourceMeta: { stays_private: true }, attributionConfidence: 0.3 });
});

test('no Village to look in: the name is kept, and it stays between us', () => {
  assert.deepEqual(aboutFields(aboutWhom('Sam', { registry: null })), { sourceMeta: { about: ['Sam'], stays_private: true } });
});

test('in words', () => {
  assert.equal(aboutWords(who(['Moth', 'Juno', 'me']), true), ', about Sam, Juno and me, just between my human and me');
  assert.equal(aboutWords(who('unsure')), ", not sure who it's about");
  assert.equal(aboutWords(null), '');
});
