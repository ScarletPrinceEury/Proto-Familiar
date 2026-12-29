// The app tells my human when no model can answer, and when one can again
// (0.14.169). No model writes any of it.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  configureUnreachable, noteNobodyAnswered, noteAnswered, unreachableMessage, __resetUnreachableForTest, PROBE_EVERY_MS,
} from '../src/safety/unreachable.js';
import { crisisResourcesText, crisisRegion } from '../src/safety/crisis-lines.js';
import { failureReason } from '../src/util/connection-chain.js';

let dir, sent, clock, settings, tier;
const file = () => path.join(dir, 'state.json');
const boot = (over = {}) => configureUnreachable({
  send: async (item) => { sent.push(item); }, readSettings: () => settings, getTier: async () => tier,
  file: file(), now: () => clock.t, ...over,
});
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'pf-unreach-'));
  sent = []; clock = { t: 1_000_000_000 }; tier = 'calm';
  settings = { charName: 'Robin', wardTimeZone: 'Europe/Berlin' };
  __resetUnreachableForTest(); boot();
});
afterEach(() => { __resetUnreachableForTest(); rmSync(dir, { recursive: true, force: true }); });

const TRIES = [
  { connection: 'Plan A', model: 'a', ok: false, usageLimit: true, error: 'provider x returned 429: {"message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-01-01 00:00:00"}' },
  { connection: 'Plan B', model: 'b', ok: false, error: 'The operation was aborted due to timeout' },
];

test('one message when it starts, however many checks fail after, and one when it is back', async () => {
  await noteNobodyAnswered({ tries: TRIES, where: 'when you wrote here' });
  await noteNobodyAnswered({ tries: TRIES });
  await noteNobodyAnswered({ tries: TRIES });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'unreachable');
  assert.match(sent[0].title, /^App notice: Robin can't answer right now$/);
  assert.match(sent[0].body, /Plan A: usage limit reached, resets 2026-01-01 00:00/);
  assert.match(sent[0].body, /Plan B: no answer in time/);
  assert.doesNotMatch(sent[0].body, /Crisis resources/, 'not at calm');
  clock.t += 3 * 3_600_000;
  await noteAnswered({ connection: 'Plan B' });
  await noteAnswered({ connection: 'Plan B' });
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /Robin can answer again/);
  assert.match(sent[1].body, /Plan B is answering\. It was out for about 3 hours/);
});

test('at high or severe the same message carries the crisis lines, my human\'s own country first', async () => {
  await noteNobodyAnswered({ tries: TRIES, tier: 'severe' });
  assert.equal(sent.length, 1);
  const body = sent[0].body;
  assert.match(body, /Crisis resources/);
  assert.ok(body.indexOf('TelefonSeelsorge (Germany)') < body.indexOf('988'));
  await noteNobodyAnswered({ tries: TRIES, tier: 'severe' });
  assert.equal(sent.length, 1, 'said once');
});

test('concern that rises while it is out brings the crisis lines once', async () => {
  await noteNobodyAnswered({ tries: TRIES });
  tier = 'high';                              // read by the app when the caller doesn't know it
  await noteNobodyAnswered({ tries: TRIES });
  await noteNobodyAnswered({ tries: TRIES, tier: 'severe' });
  assert.equal(sent.length, 2);
  assert.match(sent[1].body, /Crisis resources/);
});

test('a restart in the middle neither repeats it nor forgets to say it is over', async () => {
  await noteNobodyAnswered({ tries: TRIES });
  __resetUnreachableForTest(); boot();
  await noteNobodyAnswered({ tries: TRIES });
  assert.equal(sent.length, 1);
  await noteAnswered({ connection: 'Plan A' });
  assert.equal(sent.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(file(), 'utf8')), {});
});

test('nothing is sent while something works, before boot, or switched off', async () => {
  await noteNobodyAnswered({ tries: [...TRIES, { connection: 'C', model: 'c', ok: true }] });
  await noteNobodyAnswered({ tries: [] });
  await noteAnswered({ connection: 'C' });
  settings.unreachableAlertEnabled = false;
  await noteNobodyAnswered({ tries: TRIES });
  __resetUnreachableForTest();
  await noteNobodyAnswered({ tries: TRIES });
  assert.deepEqual(sent, []);
});

test('a failing send or probe never reaches the caller', async () => {
  boot({ send: async () => { throw new Error('discord down'); }, getTier: async () => { throw new Error('no'); } });
  await noteNobodyAnswered({ tries: TRIES });
  await noteAnswered({ connection: 'Plan A' });
});

test('a message that could not go out is tried again, not counted as said', async () => {
  let down = true;
  boot({ send: async (item) => { if (down) throw new Error('outbox busy'); sent.push(item); } });
  await noteNobodyAnswered({ tries: TRIES });
  down = false;
  await noteNobodyAnswered({ tries: TRIES });
  assert.equal(sent.length, 1);
  down = true;  await noteAnswered({ connection: 'Plan A' });
  down = false; await noteAnswered({ connection: 'Plan A' });
  assert.match(sent[1]?.title ?? '', /can answer again/);
});

test('while it is out the probe asks again, and finding someone ends it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let up = false; let asked = 0;
  boot({ probe: async () => { asked++; return up ? 'Plan B' : null; } });
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
  t.mock.timers.tick(PROBE_EVERY_MS); await settle();
  assert.equal(asked, 0, 'no probe while nothing is wrong');
  await noteNobodyAnswered({ tries: TRIES });
  t.mock.timers.tick(PROBE_EVERY_MS); await settle();
  assert.equal(asked, 1);
  assert.equal(sent.length, 1);
  up = true;
  t.mock.timers.tick(PROBE_EVERY_MS); await settle();
  assert.equal(asked, 2);
  for (let i = 0; i < 40 && sent.length < 2; i++) await settle();
  assert.match(sent[1]?.title ?? '', /can answer again/);
  t.mock.timers.tick(PROBE_EVERY_MS * 3); await settle();
  assert.equal(asked, 2, 'and it stops asking');
});

test('one connection reads as one', () => {
  assert.match(unreachableMessage({ name: 'Robin', tries: [TRIES[0]] }).body, /^Your connection didn't answer, so Robin can't reply/);
});

test('crisis lines: the own country is first, and no line is ever left out', () => {
  const all = ['988 Suicide', '741741', 'Samaritans (UK)', 'TelefonSeelsorge (Germany)', '**142**', '**143**', '13 11 14', 'iasp.info', 'findahelpline.com'];
  for (const tz of [null, 'Europe/Berlin', 'Europe/Vienna', 'Europe/Zurich', 'Europe/London', 'America/New_York', 'Australia/Sydney', 'Asia/Tokyo']) {
    const text = crisisResourcesText(tz);
    for (const line of all) assert.equal(text.split(line).length, 2, `${line} once for ${tz}`);
  }
  assert.equal(crisisRegion('America/Sao_Paulo'), null, 'not every America/ zone is the US');
  assert.match(crisisResourcesText('Europe/Berlin').split('\n')[2], /0800 1110111/);
});

test('why a try failed, in words my human can act on', () => {
  assert.equal(failureReason({ error: 'provider x returned 503: busy' }), 'error 503');
  assert.equal(failureReason({ error: 'fetch failed' }), 'not reachable');
  assert.equal(failureReason({ error: 'x/y gave no complete answer within 180s' }), 'no answer in time');
});
