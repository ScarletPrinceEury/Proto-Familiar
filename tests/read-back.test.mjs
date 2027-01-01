// Reading back a stretch of what was said, a batch at a time (0.14.195).
// search_conversation said it reads back everything from the last hours and
// brought the newest 20, with no way to the older ones.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { momentOf, readMoment, readBackRequest, AT_ONCE_MAX, BUTLER_AT_ONCE_MAX } from '../src/sessions/read-back.js';
import { searchSessionLogs } from '../src/sessions/session-search.js';
import { REPO_ROOT } from '../repo-root.js';

const { executeToolCall } = await import('../cerebellum.js');

const MIN = 60_000, HOUR = 60 * MIN;
const ZONES = ['Europe/Berlin', 'America/Los_Angeles', 'Asia/Kolkata', 'UTC', null];
const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-read-back-'));
const made = [];
after(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
  for (const f of made) await fsp.rm(f, { force: true });
});

test('a moment the app hands out leads back to exactly that moment, clock changes included', () => {
  for (const tz of ZONES) {
    for (const day of ['2026-03-29', '2026-10-25', '2026-11-01', '2026-12-31']) {
      for (let t = Date.parse(`${day}T00:00:00.007Z`), end = t + 12 * HOUR; t < end; t += 10 * MIN) assert.equal(readMoment(momentOf(t, tz), tz), t, `${tz} ${new Date(t).toISOString()}`);
    }
  }
  assert.equal(momentOf(Date.parse('2026-12-31T21:41:07.512Z'), 'Europe/Berlin'), '2026-12-31T22:41:07.512+01:00');
});

test('a plain time is my human\'s clock; what isn\'t a time is refused', () => {
  const at = (s, tz = 'Europe/Berlin') => { const ms = readMoment(s, tz); return ms == null ? null : new Date(ms).toISOString(); };
  assert.equal(at('2026-12-31T22:30'), '2026-12-31T21:30:00.000Z');
  assert.equal(at('2026-07-01 22:30'), '2026-07-01T20:30:00.000Z');
  assert.equal(at('2026-12-31T22:30', 'America/Los_Angeles'), '2027-01-01T06:30:00.000Z');
  assert.equal(at('2026-12-31'), '2026-12-30T23:00:00.000Z');
  assert.equal(at('2026-12-31T21:30:00Z'), '2026-12-31T21:30:00.000Z');
  // Either side of the hour that's skipped in spring.
  assert.equal(at('2026-03-29T01:30'), '2026-03-29T00:30:00.000Z');
  assert.equal(at('2026-03-29T03:30'), '2026-03-29T01:30:00.000Z');
  for (const bad of ['22:30', 'last night', '2026-02-31T10:00', '2026-12-31T25:00', '', null]) assert.equal(at(bad), null, String(bad));
});

test('how many at once is mine to choose, within what there is room for', () => {
  const ask = (a, o) => readBackRequest(a, { nowMs: Date.parse('2026-12-31T23:00:00Z'), timeZone: 'UTC', ...o });
  assert.equal(ask({ since_hours: 3 }).limit, 20);
  assert.equal(ask({ query: 'tea' }).limit, 8);
  assert.equal(ask({ query: 'tea', limit: 60 }).limit, 60);
  assert.equal(ask({ since_hours: 3, limit: '150' }).limit, 150);
  assert.equal(ask({ since_hours: 3, limit: 5000 }).limit, AT_ONCE_MAX);
  assert.equal(ask({ since_hours: 3, limit: 5000 }, { max: BUTLER_AT_ONCE_MAX }).limit, 20);
  for (const odd of [0, -4, 'lots', null, Infinity]) assert.equal(ask({ since_hours: 3, limit: odd }).limit, 20, String(odd));
  assert.match(ask({}).error, /something to search for, or a stretch of time/);
  assert.match(ask({ since_hours: 3, before: 'earlier' }).error, /^before is a day and a time, like/);
  assert.match(ask({ since_hours: 3, before: '2026-12-31T19:00' }).error, /further back than the last 3 hours/);
  assert.equal(ask({ before: '2026-12-31T19:00' }).beforeMs, Date.parse('2026-12-31T19:00:00Z'));
  assert.equal(ask({ days: 2 }).stretch, true);
});

const write = async (dir, name, log) => { const f = path.join(dir, name); await fsp.writeFile(f, JSON.stringify(log)); return f; };

test('many messages with one and the same time stay together, undated ones aren\'t "before" anything, a villager DM stays shut', async () => {
  const T = Date.parse('2026-05-01T12:00:00Z');
  const say = (content, t) => ({ role: 'user', content, ...(t ? { timestamp: new Date(t).toISOString() } : {}) });
  await write(tmp, 'a.json', { sessionId: 'a', messages: [say('old one', T - HOUR), ...[...Array(7)].map((_, i) => say(`same ${i}`, T)), say('newest', T + MIN), say('no time on it')] });
  await write(tmp, 'dm.json', { sessionId: 'dm', audienceTag: 'villager:sam', location: { kind: 'villager-dm', key: 'discord:dm:sam' }, messages: [say('just for me', T)] });
  const read = async (o) => { let left = null; const r = await searchSessionLogs({ logsDir: tmp, onLeft: (n) => { left = n; }, limit: 3, ...o }); return [r.map((m) => m.text), left, r.at(-1)?.when]; };
  const [first, left, at] = await read({ beforeMs: T + HOUR });
  assert.deepEqual(first, ['newest', ...[...Array(7)].map((_, i) => `same ${i}`)]);
  assert.equal(left, 1);
  assert.deepEqual((await read({ beforeMs: at })).slice(0, 2), [['old one'], 0]);
  assert.deepEqual((await read({ sinceMs: T - 2 * HOUR, limit: 200 }))[0].filter((t) => /no time|just for me/.test(t)), []);
  assert.deepEqual((await read({ query: 'time' }))[0], ['no time on it'], 'by its words it is still found');
});

// A busy evening: 113 messages in three hours, and the answer near the start.
const word = `quokkaparade${process.pid}`;
const long = `${word} long ${'and on '.repeat(60)}end`;
test('pipeline: following the line under each batch reads the whole stretch, each message once', async () => {
  const now = Date.now();
  const messages = [...Array(113)].map((_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${word} #${i}`, timestamp: new Date(now - 175 * MIN + i * 90_000).toISOString() }));
  messages[4].content = long;
  await fsp.mkdir(path.join(REPO_ROOT, 'logs'), { recursive: true });
  made.push(await write(path.join(REPO_ROOT, 'logs'), `.read-back-test-${process.pid}.json`, { sessionId: `s-${word}`, messages }));
  const run = (args, ctx = {}) => executeToolCall('search_conversation', JSON.stringify(args), ctx);
  const numbers = (out) => [...out.matchAll(new RegExp(`${word} #(\\d+)`, 'g'))].map((m) => Number(m[1]));

  const seen = [];
  let args = { since_hours: 3 };
  for (let calls = 0; calls < 40; calls++) {
    const out = await run(args);
    seen.push(...numbers(out));
    const next = /The same call with before: "([^"]+)" brings the next ones, and limit can go up to 200 at once\.\)$/.exec(out)?.[1];
    if (!next) { assert.doesNotMatch(out, /older one/); break; }
    assert.equal(out.split('\n').filter((l) => l.startsWith('- [')).length, 20);
    args = { since_hours: 3, before: next };
  }
  assert.equal(seen.length, 112, 'all of them (the long one has no number)');
  assert.deepEqual(seen, [...seen].sort((a, b) => b - a), 'newest first, none twice');
  assert.equal(new Set(seen).size, 112);

  const all = await run({ since_hours: 3, limit: 200 });
  assert.equal(new Set(numbers(all)).size, 112);
  const shown = all.split('\n').find((l) => l.includes(`${word} long`));
  assert.match(shown, /…( \(|$)/, 'a cut message says so');
  assert.ok(!shown.includes(' end'));

  const words = await run({ query: word, limit: 10 });
  assert.equal(numbers(words).length, 10);
  assert.match(words, /\(103 more fit just as well\. A higher limit \(up to 200\), other words or a shorter time shows them\.\)$/);

  // My butler gets whole messages, so fewer of them, and can page just the same.
  const items = [];
  const his = await run({ since_hours: 3, limit: 200 }, { _items: (i) => items.push(...i) });
  assert.equal(items.length, 20);
  assert.match(his, /The same call with before: "[^"]+" brings the next ones\.\)$/);
  assert.ok((await run({ query: `${word} long` }, { _items: () => {} })).includes(long));

  assert.match(await run({ since_hours: 3, limit: 200 }, { discord: true, wardPrivate: false, audiences: ['friends'] }), /not from here/);
});
