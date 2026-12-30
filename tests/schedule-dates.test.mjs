// What's on between two dates, and log times on my human's clock.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
const { __setUnruhClientForTest } = await import('../thalamus.js');
const { executeToolCall } = await import('../cerebellum.js');
const { readSpan } = await import('../src/schedule/schedule-dates.js');
const { describeCall } = await import('../src/butler/results.js');
const fp = await import('../src/files/file-parts.js');
const { handoffTranscript } = await import('../src/sessions/handoff.js');

let windowNodes = [], series = [], recurringFails = false, windowFails = false;
const reply = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
before(() => __setUnruhClientForTest({ callTool: async ({ name, arguments: a }) => {
  if (name === 'schedule_list_recurring') {
    if (recurringFails) throw new Error('timed out');
    return reply({ ok: true, nodes: series.filter((n) => a.include_resolved || !n.resolution) });
  }
  if (name === 'schedule_find') return reply({ ok: true, matches: windowNodes.slice(0, 1) });
  if (windowFails) throw new Error('timed out');
  // Like Unruh: only what starts or ends in the window.
  const inside = (t) => !!t && t >= a.from_ts && t <= a.to_ts;
  return reply({ ok: true, nodes: [...windowNodes, ...series].filter((n) => inside(n.when) || inside(n.end)) });
} }));
const set = (w = [], s = [], { rec = false, win = false } = {}) => { windowNodes = w; series = s; recurringFails = rec; windowFails = win; };
const find = (args, ctx = { wardPrivate: true }) => executeToolCall('schedule_find', JSON.stringify(args), ctx);
const node = (id, when, extra = {}) => ({ id, type: 'event', label: id, when, payload: {}, resolution: null, ...extra });

test('an all-day thing is on its own day only, and one that lasts is on every day it lasts', async () => {
  set([node('fair', '2027-03-04T00:00:00', { end: '2027-03-05T00:00:00' }), node('trip', '2027-03-01T09:00:00', { end: '2027-03-08T18:00:00' })]);
  assert.match(await find({ from: '2027-03-04' }), /2 on the schedule[\s\S]*trip[\s\S]*Thu 4 Mar 2027, all day · fair/);
  const next = await find({ from: '2027-03-05' });
  assert.ok(/trip/.test(next) && !/fair/.test(next), next);
});

test('a line says when a thing ends', async () => {
  set([node('visit', '2027-01-08T16:00:00', { end: '2027-01-10T12:00:00' }), node('fair', '2027-01-08T00:00:00', { end: '2027-01-11T00:00:00' }),
    node('lesson', '2027-01-08T18:00:00', { end: '2027-01-08T19:30:00' }), node('party', '2027-01-08T20:00:00', { end: '2027-01-09T00:00:00' })]);
  const text = await find({ from: '2027-01-08' });
  assert.match(text, /Fri 8 Jan 2027, 16:00 until Sun 10 Jan 2027, 12:00 · visit/);
  assert.match(text, /Fri 8 Jan 2027, all day until Sun 10 Jan 2027 · fair/);
  assert.match(text, /Fri 8 Jan 2027, 18:00–19:30 · lesson/);
  assert.match(text, /Fri 8 Jan 2027, 20:00–00:00 · party/);
});

test('a repeating thing is there on each of its dates, across the clock change too', async () => {
  set([], [node('class', '2027-03-26T18:30:00', { payload: { recurrence: { freq: 'daily' }, resolutions: { '2027-03-27': 'done' } } })]);
  const text = await find({ from: '2027-03-26', to: '2027-03-29' });
  assert.deepEqual([...text.matchAll(/^- (\w+ \d+) Mar 2027, (\d\d:\d\d)/gm)].map((m) => `${m[1]} ${m[2]}`), ['Fri 26 18:30', 'Sun 28 18:30', 'Mon 29 18:30']);
  assert.match(await find({ from: '2027-03-27', include_resolved: true }), /Sat 27 Mar 2027, 18:30 · class \[event\] \(repeats daily\) \[done\]/);
});

test('a series that ended isn\'t shown on later days', async () => {
  set([], [node('nudge', '2027-01-04T21:00:00', { type: 'reminder', resolution: 'fired', updated_at: '2027-01-04T21:00:20', payload: { recurrence: { freq: 'daily' } } })]);
  assert.match(await find({ from: '2027-02-01', to: '2027-02-03', include_resolved: true }), /^Nothing on the schedule/);
  assert.match(await find({ from: '2027-01-04', to: '2027-01-06', include_resolved: true }), /, 1 on the schedule:\n- Mon 4 Jan 2027, 21:00 · nudge \[reminder\] \(repeated daily, series ended since\) \[fired\]/);
  // Called off on the 7th: the days before it happened, and weren't called off themselves.
  set([], [node('walk', '2027-01-04T09:00:00', { resolution: 'cancelled', updated_at: '2027-01-07T12:00:00', payload: { recurrence: { freq: 'daily' } } })]);
  const lines = (await find({ from: '2027-01-05', to: '2027-01-09', include_resolved: true })).split('\n').slice(1);
  assert.equal(lines.length, 3, 'the 5th, 6th and 7th');
  assert.ok(lines.every((l) => /series ended since/.test(l) && !/\[cancelled\]/.test(l)), lines.join('\n'));
});

test('when something can\'t be read, it says so and never claims an empty day', async () => {
  set([], [], { rec: true });
  assert.match(await find({ from: '2027-01-01' }), /Not complete: repeating items couldn't be read/);
  set([], [], { win: true });
  const text = await find({ from: '2027-01-01' });
  assert.ok(/couldn't read the schedule/.test(text) && !/Nothing/.test(text), text);
});

test('a long list says how many more there are', async () => {
  set(Array.from({ length: 75 }, (_, i) => node(`thing-${i}`, `2027-01-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00`)));
  assert.match(await find({ from: '2027-01-01', to: '2027-01-31' }), /75 on the schedule:[\s\S]*\(15 more after these/);
});

test('going through days is for my human\'s own room; a name search still needs a name', async () => {
  set([node('dentist', '2027-01-05T10:00:00')]);
  for (const ctx of [{ wardPrivate: false, discord: true }, {}, undefined]) {
    const text = await executeToolCall('schedule_find', JSON.stringify({ from: '2027-01-05' }), ctx);
    assert.ok(!/dentist/.test(text), text);
  }
  assert.match(await find({}), /part of the item's name, or the days/);
  assert.match(await find({ query: 'dent' }), /1 match\(es\)/);
});

test('a search by days is named as one in the butler\'s trail', () => {
  assert.equal(describeCall('schedule_find', { from: '2027-01-08', to: '2027-01-10' }), 'schedule_find from: "2027-01-08", to: "2027-01-10"');
  assert.equal(describeCall('schedule_find', { query: 'tea', from: '2027-01-08' }), 'schedule_find "tea", from: "2027-01-08"');
});

test('days that aren\'t days are refused, turned-round ones are read', () => {
  for (const bad of ['tomorrow', '2027-02-30', '2027-1-1']) assert.ok(readSpan({ from: bad }).error, bad);
  assert.ok(readSpan({ from: '2027-01-01', to: '2027-12-31' }).error);
  const s = readSpan({ from: '2027-01-03', to: '2027-01-01' });
  assert.equal(new Date(s.from).getDate(), 1);
});

test('log times are on my human\'s clock, summer and winter, and the saved labels still fit', () => {
  const log = { sessionId: 's', messages: [
    { role: 'user', content: 'late summer night', timestamp: '2026-07-01T22:30:00Z' },
    { role: 'assistant', content: 'winter', timestamp: '2026-12-01T22:30:00Z' },
    { role: 'user', content: 'old line', timestamp: '2026-12-01T23:59:00' }] };
  const local = fp.sessionParts(log, { timeZone: 'Europe/Berlin' });
  const text = local.parts.map((p) => p.text).join('\n');
  assert.match(text, /— 2026-07-02 —\n\[00:30\] my human: late summer night/);
  assert.match(text, /— 2026-12-01 —\n\[23:30\] me: winter/);
  assert.match(text, /\[23:59\] my human: old line/, 'a time without a zone stays as it is');
  assert.match(local.header, /times are local \(Europe\/Berlin\)/);
  assert.deepEqual(local.parts.map((p) => p.key), fp.sessionParts(log).parts.map((p) => p.key));
  assert.match(handoffTranscript(log, { timeZone: 'Europe/Berlin' }).parts[0].text, /\[00:30\]/);
});
