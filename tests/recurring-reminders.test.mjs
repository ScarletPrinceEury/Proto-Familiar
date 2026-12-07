// Repeating reminders fire on every date of their series (0.14.146).
//
// All times are local-naive strings, parsed the way the app parses stored
// times (as local), so these hold in any timezone.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { expandOccurrences, untilMsOf, localNaiveIso } from '../src/schedule/recurrence.js';
import {
  selectDueRecurringReminders, dueReminders, reminderSource, lookbackMs,
} from '../src/schedule/recurring-reminders.js';

const ms = (naive) => new Date(naive).getTime();

function reminder(over = {}) {
  return {
    id: 'stretch-a1', type: 'reminder', label: 'evening stretch',
    when: '2026-12-07T01:00:00', created_at: '2026-12-06T23:10:00',
    payload: { recurrence: { freq: 'daily', until: '2026-12-09' } },
    ...over,
  };
}

const fireOn = (node, date) => ({ ...node, payload: { ...node.payload, resolutions: { ...(node.payload.resolutions || {}), [date]: 'fired' } } });

// ── until: the last day counts whole ───────────────────────────────────────

test('a bare until date runs to the end of that day', () => {
  assert.equal(untilMsOf('2026-12-09'), ms('2026-12-09T23:59:59.999'));
  assert.equal(untilMsOf('2026-12-09T08:30:00'), ms('2026-12-09T08:30:00'));
  assert.equal(untilMsOf(null), Infinity);
  assert.equal(untilMsOf(''), Infinity);
  assert.equal(untilMsOf('next tuesday'), Infinity, 'an unreadable until never mutes the series');
});

test("a series' last day keeps its later occurrences", () => {
  const node = { when: '2026-12-07T10:00:00', payload: { recurrence: { freq: 'daily', until: '2026-12-09' } } };
  const occs = expandOccurrences(node, ms('2026-12-07T00:00:00'), ms('2026-12-12T00:00:00'));
  assert.deepEqual(occs.map(localNaiveIso), ['2026-12-07T10:00:00', '2026-12-08T10:00:00', '2026-12-09T10:00:00']);
});

test('includeResolved keeps dates that already have a resolution', () => {
  const node = { when: '2026-12-07T10:00:00', payload: { recurrence: { freq: 'daily' }, resolutions: { '2026-12-08': 'done' } } };
  const from = ms('2026-12-07T00:00:00'); const to = ms('2026-12-09T23:00:00');
  assert.equal(expandOccurrences(node, from, to).length, 2);
  assert.equal(expandOccurrences(node, from, to, { includeResolved: true }).length, 3);
});

// ── Which date fires ───────────────────────────────────────────────────────

test('a daily reminder fires on each of its dates and stops after until', () => {
  let node = reminder();
  const at = (now) => selectDueRecurringReminders({ recurringNodes: [node], nowMs: ms(now) });

  assert.deepEqual(at('2026-12-07T00:59:00'), [], 'not yet');
  let due = at('2026-12-07T01:00:30');
  assert.equal(due.length, 1);
  assert.equal(due[0].occurrenceDate, '2026-12-07');
  assert.equal(due[0].when, '2026-12-07T01:00:00');
  assert.equal(due[0].__occurrence_of, 'stretch-a1');
  node = fireOn(node, '2026-12-07');

  assert.deepEqual(at('2026-12-07T10:00:00'), [], 'fired today already');
  due = at('2026-12-08T01:00:10');
  assert.deepEqual(due.map((d) => d.occurrenceDate), ['2026-12-08']);
  node = fireOn(node, '2026-12-08');
  due = at('2026-12-09T01:00:10');
  assert.deepEqual(due.map((d) => d.occurrenceDate), ['2026-12-09'], 'the until day fires');
  node = fireOn(node, '2026-12-09');
  assert.deepEqual(at('2026-12-10T01:00:10'), [], 'the series is over');
});

test('after downtime only the most recent date fires, and never an older one later', () => {
  let node = reminder({ when: '2026-12-01T08:00:00', created_at: '2026-12-01T07:00:00', payload: { recurrence: { freq: 'daily' } } });
  const due = selectDueRecurringReminders({ recurringNodes: [node], nowMs: ms('2026-12-07T12:00:00') });
  assert.deepEqual(due.map((d) => d.occurrenceDate), ['2026-12-07']);
  node = fireOn(node, '2026-12-07');
  assert.deepEqual(selectDueRecurringReminders({ recurringNodes: [node], nowMs: ms('2026-12-07T12:00:30') }), []);
});

test('a date from before the reminder existed never fires; its own first date does', () => {
  // Made at 10:00 on the 7th with a start date the week before: the 7th's
  // 08:00 predates it, so the first message is the 8th's.
  const late = reminder({ when: '2026-12-01T08:00:00', created_at: '2026-12-07T10:00:00', payload: { recurrence: { freq: 'daily' } } });
  assert.deepEqual(selectDueRecurringReminders({ recurringNodes: [late], nowMs: ms('2026-12-07T12:00:00') }), []);
  assert.deepEqual(
    selectDueRecurringReminders({ recurringNodes: [late], nowMs: ms('2026-12-08T08:00:30') }).map((d) => d.occurrenceDate),
    ['2026-12-08'],
  );
  // Made a few seconds after its own first time: that first date still fires.
  const now = reminder({ when: '2026-12-07T08:00:00', created_at: '2026-12-07T08:00:40', payload: { recurrence: { freq: 'daily' } } });
  assert.deepEqual(
    selectDueRecurringReminders({ recurringNodes: [now], nowMs: ms('2026-12-07T08:01:00') }).map((d) => d.occurrenceDate),
    ['2026-12-07'],
  );
});

test('a date marked done or skipped ahead of time stays quiet', () => {
  const node = reminder({ payload: { recurrence: { freq: 'daily' }, resolutions: { '2026-12-08': 'cancelled' } } });
  assert.deepEqual(selectDueRecurringReminders({ recurringNodes: [node], nowMs: ms('2026-12-08T01:00:10') }), []);
});

test('only running repeating reminders count', () => {
  const nowMs = ms('2026-12-08T01:00:10');
  assert.deepEqual(selectDueRecurringReminders({ recurringNodes: [reminder({ resolution: 'cancelled' })], nowMs }), [], 'series ended');
  assert.deepEqual(selectDueRecurringReminders({ recurringNodes: [reminder({ type: 'event' })], nowMs }), [], 'events alert elsewhere');
  assert.deepEqual(selectDueRecurringReminders({ recurringNodes: [reminder({ when: '2026-12-20T01:00:00' })], nowMs }), [], 'not started');
  assert.deepEqual(selectDueRecurringReminders({ recurringNodes: [reminder({ payload: { recurrence: { freq: 'hourly' } } })], nowMs }), [], 'unknown rule');
});

test('weekly and monthly rules find their latest date', () => {
  const biweekly = reminder({ when: '2026-11-02T09:00:00', created_at: '2026-11-01T00:00:00', payload: { recurrence: { freq: 'weekly', interval: 2 } } });
  assert.deepEqual(
    selectDueRecurringReminders({ recurringNodes: [biweekly], nowMs: ms('2026-12-01T12:00:00') }).map((d) => d.when),
    ['2026-11-30T09:00:00'],
  );
  // First Monday of the month: Nov 2 → Dec 7 is a 35-day gap.
  const firstMonday = reminder({ when: '2026-11-02T09:00:00', created_at: '2026-11-01T00:00:00', payload: { recurrence: { freq: 'monthly', bysetpos: 1, byweekday: 1 } } });
  assert.deepEqual(
    selectDueRecurringReminders({ recurringNodes: [firstMonday], nowMs: ms('2026-12-07T09:30:00') }).map((d) => d.when),
    ['2026-12-07T09:00:00'],
  );
  assert.ok(lookbackMs({ freq: 'monthly' }) >= 35 * 86_400_000);
});

test('dueReminders never lets a repeating node through the one-time list', () => {
  const out = dueReminders({
    oneTime: [{ id: 'once-a', type: 'reminder', payload: {} }, reminder({ id: 'stray-series' })],
    recurringNodes: [reminder()],
    nowMs: ms('2026-12-07T01:00:30'),
  });
  assert.deepEqual(out.map((r) => [r.id, r.occurrenceDate ?? null]), [['once-a', null], ['stretch-a1', '2026-12-07']]);
});

// ── The source the loop runs on ────────────────────────────────────────────

function fakeUnruh({ recurringFails = false } = {}) {
  const calls = [];
  return {
    calls,
    getDueOneTime: async (args) => { calls.push(['due', args]); return { ok: true, reminders: [{ id: 'once-a', type: 'reminder', label: 'one-off', payload: {} }] }; },
    listRecurring: async () => (recurringFails ? { ok: false, error: 'unruh not connected', nodes: [] } : { ok: true, nodes: [reminder()] }),
    resolveNode: async (args) => { calls.push(['resolve', args]); return { ok: true }; },
    resolveOccurrence: async (args) => { calls.push(['occurrence', args]); return { ok: true }; },
    nowIso: () => '2026-12-07T01:00:30',
  };
}

test('reminderSource marks a repeating date on its own, and a one-time reminder without the series opt-in', async () => {
  const u = fakeUnruh();
  const src = reminderSource(u);
  const due = await src.getDueReminders();
  assert.deepEqual(due.map((r) => r.id), ['once-a', 'stretch-a1']);
  assert.deepEqual(u.calls[0], ['due', { now: '2026-12-07T01:00:30', limit: 50 }]);
  await src.fireReminder({ id: 'stretch-a1', occurrenceDate: '2026-12-07' });
  await src.fireReminder({ id: 'once-a', occurrenceDate: null });
  assert.deepEqual(u.calls.slice(1), [
    ['occurrence', { id: 'stretch-a1', occurrence_date: '2026-12-07', resolution: 'fired' }],
    ['resolve', { id: 'once-a', resolution: 'fired', series: false }],
  ]);
});

test('reminderSource: a failed resolve throws so the loop retries next tick', async () => {
  const src = reminderSource({ ...fakeUnruh(), resolveOccurrence: async () => ({ ok: false, error: 'locked' }) });
  await assert.rejects(src.fireReminder({ id: 'stretch-a1', occurrenceDate: '2026-12-07' }), /locked/);
});

test("reminderSource: repeating reminders failing to load doesn't stop one-time ones", async () => {
  const warn = console.warn; const lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    const src = reminderSource(fakeUnruh({ recurringFails: true }));
    assert.deepEqual((await src.getDueReminders()).map((r) => r.id), ['once-a']);
    await src.getDueReminders();
  } finally { console.warn = warn; }
  assert.equal(lines.filter((l) => /repeating reminders/.test(l)).length, 1, 'said once, not every tick');
  // Recovering resets it for next time.
  const log = console.log; console.log = () => {};
  try { await reminderSource(fakeUnruh()).getDueReminders(); } finally { console.log = log; }
});
