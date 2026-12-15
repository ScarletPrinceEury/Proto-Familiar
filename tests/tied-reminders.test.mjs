// A reminder I tie to an event (event_id) stands in for that event's automatic
// "Coming up" alert when it goes out in the 12 hours before the event, so my
// human gets my line instead of both. Pure selection, the tool checks, and a
// pipeline through the real executor and a REAL Unruh (throwaway store).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-tied-reminders-'));
mkdirSync(path.join(tmp, 'unruh'), { recursive: true });
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh', 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const {
  selectDueEventAlerts, leaveToTiedReminders, tiedReminderTimes, isTiedReminder, TIED_REMINDER_WINDOW_MS,
} = await import('../src/schedule/event-alerts.js');
const { localNaiveIso } = await import('../src/schedule/recurrence.js');
const thalamus = await import('../thalamus.js');
const { executeToolCall } = await import('../cerebellum.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const H = 60 * 60_000;
const START = new Date('2030-03-05T08:00:00').getTime();
const alert = { id: 'pottery-class-k2', label: 'Pottery class', whenMs: START, whenIso: '2030-03-05T08:00:00', occurrenceDate: null };
const reminder = (over = {}) => ({
  id: 'rem-1', type: 'reminder', label: 'Clay bag by the door', when: localNaiveIso(START - 11 * H),
  resolution: 'fired', payload: { event_id: 'pottery-class-k2' }, ...over,
});

// ── Pure selection ─────────────────────────────────────────────────────────

test('a tied reminder that went out the evening before stands in for the morning alert', () => {
  const { due, covered } = leaveToTiedReminders([alert], [reminder()]);
  assert.deepEqual(due, []);
  assert.equal(covered.length, 1);
  assert.equal(covered[0].reminder.reminderId, 'rem-1');
});

test('one still to go out counts too, so my later line is not beaten by the automatic one', () => {
  const { due } = leaveToTiedReminders([alert], [reminder({ when: localNaiveIso(START - 20 * 60_000), resolution: null })]);
  assert.deepEqual(due, []);
});

test('the alert goes out when the reminder is untied, cancelled, for another event, or outside the 12 hours', () => {
  const cases = {
    untied: reminder({ payload: {} }),
    cancelled: reminder({ resolution: 'cancelled' }),
    otherEvent: reminder({ payload: { event_id: 'dentist-x9' } }),
    tooEarly: reminder({ when: localNaiveIso(START - TIED_REMINDER_WINDOW_MS - 60_000) }),
    afterStart: reminder({ when: localNaiveIso(START + 5 * 60_000) }),
  };
  for (const [name, r] of Object.entries(cases)) {
    assert.deepEqual(leaveToTiedReminders([alert], [r]).due.map(a => a.id), ['pottery-class-k2'], name);
  }
});

test('a repeating tied reminder covers each date it sends on, not a date cancelled', () => {
  const weekly = reminder({
    when: localNaiveIso(START - 7 * 24 * H - 11 * H), resolution: null,
    payload: { event_id: 'pottery-class-k2', recurrence: { freq: 'weekly' }, resolutions: {} },
  });
  assert.deepEqual(leaveToTiedReminders([alert], [weekly]).due, []);
  const dayBefore = '2030-03-04';
  const skipped = { ...weekly, payload: { ...weekly.payload, resolutions: { [dayBefore]: 'cancelled' } } };
  assert.equal(leaveToTiedReminders([alert], [skipped]).due.length, 1);
  const fired = { ...weekly, payload: { ...weekly.payload, resolutions: { [dayBefore]: 'fired' } } };
  assert.deepEqual(leaveToTiedReminders([alert], [fired]).due, [], 'a fired date still counts');
});

test('only reminders with an event_id are tied; times outside the range are left out', () => {
  assert.equal(isTiedReminder(reminder()), true);
  assert.equal(isTiedReminder(reminder({ type: 'event' })), false);
  assert.equal(isTiedReminder(reminder({ payload: { event_id: ' ' } })), false);
  assert.equal(tiedReminderTimes([reminder()], START - H, START).size, 0);
});

// ── The tools (stubbed Unruh not needed: real one below) ───────────────────

async function unruhUp(t) {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return false; }
  return true;
}

test('pipeline: a tied reminder made with the real tools keeps the alert quiet; untying brings it back', async (t) => {
  if (!await unruhUp(t)) return;
  const ev = await thalamus.addScheduleNode({ type: 'event', label: 'Pottery class', when: '2030-03-05T08:00:00', end: '2030-03-05T10:00:00' });
  assert.ok(ev.ok);
  const task = await thalamus.addScheduleNode({ type: 'task', label: 'Buy glaze', when: '2030-03-04T12:00:00' });

  const wrongKind = await executeToolCall('schedule_add_reminder', JSON.stringify({ label: 'x', when: '2030-03-04T21:00:00', event_id: task.id }), { wardPrivate: true });
  assert.match(wrongKind, /is a task, not an event/);
  const missing = await executeToolCall('schedule_add_reminder', JSON.stringify({ label: 'x', when: '2030-03-04T21:00:00', event_id: 'nope-zz' }), { wardPrivate: true });
  assert.match(missing, /no schedule item with id nope-zz/);

  const made = await executeToolCall('schedule_add_reminder', JSON.stringify({
    label: 'Clay bag by the door', when: '2030-03-04T21:00:00', message: 'Clay bag by the door tonight.', event_id: ev.id,
  }), { wardPrivate: true });
  assert.match(made, /tied to "Pottery class"/);
  const remId = made.match(/Reminder set \(id: ([^)]+)\)/)[1];

  const nowMs = new Date('2030-03-05T07:05:00').getTime();
  const scan = async () => {
    const win = await thalamus.getScheduleWindow({ from_ts: '2030-03-04T19:00:00', to_ts: '2030-03-06T07:05:00', limit: 300 });
    const nodes = win.nodes ?? [];
    const selected = selectDueEventAlerts({ windowNodes: nodes, recurringNodes: [], nowMs, defaultLeadMs: H });
    return leaveToTiedReminders(selected, nodes.filter(isTiedReminder));
  };
  let { due, covered } = await scan();
  assert.deepEqual(due, [], 'the reminder covers it');
  assert.equal(covered[0].id, ev.id);

  const untie = await executeToolCall('schedule_edit', JSON.stringify({ id: remId, event_id: '' }), { wardPrivate: true });
  assert.match(untie, /No longer tied/);
  ({ due } = await scan());
  assert.deepEqual(due.map(a => a.id), [ev.id], 'untied: the alert is back');

  const retie = await executeToolCall('schedule_edit', JSON.stringify({ id: remId, event_id: ev.id }), { wardPrivate: true });
  assert.match(retie, /Tied to "Pottery class"/);
  const kept = await thalamus.getScheduleNode({ id: remId });
  assert.equal(kept.node.payload.message, 'Clay bag by the door tonight.', 'the rest of the payload survives the edit');
  ({ due } = await scan());
  assert.deepEqual(due, []);

  const notReminder = await executeToolCall('schedule_edit', JSON.stringify({ id: ev.id, event_id: ev.id }), { wardPrivate: true });
  assert.match(notReminder, /only goes on a reminder/);
});
