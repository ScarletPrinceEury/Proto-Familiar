// Moving a reminder used to leave its message as written, so a message that
// named the hour told my human the wrong time. Now (0.14.164): {time} in a
// message is filled with the real fire time by code; schedule_edit can reword
// the message, and says so when a moved reminder's message still names the old
// hour; schedule_find shows what a reminder will say, in my human's room.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-reminder-msg-'));
mkdirSync(path.join(tmp, 'unruh'), { recursive: true });
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh', 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const { fillReminderTime, staleTimeIn } = await import('../src/schedule/reminder-text.js');
const { runOneReminderTick } = await import('../src/schedule/reminders-loop.js');
const thalamus = await import('../thalamus.js');
const { executeToolCall } = await import('../cerebellum.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('{time} is the fire time; no time known leaves it as written', () => {
  assert.equal(fillReminderTime('Teeth, it is {time}.', '2030-03-05T09:30:00'), 'Teeth, it is 09:30.');
  assert.equal(fillReminderTime('{TIME} and {time}', '2030-03-05T21:05:00'), '21:05 and 21:05');
  assert.equal(fillReminderTime('no time here', '2030-03-05T09:30:00'), 'no time here');
  assert.equal(fillReminderTime('it is {time}', null), 'it is {time}');
});

test('the old hour still in the message is caught, in its usual spellings', () => {
  assert.equal(staleTimeIn('Teeth before 11:45, then out.', '2030-03-05T11:45:00', '2030-03-05T09:30:00'), '11:45');
  assert.equal(staleTimeIn('Door at 9.00 sharp', '2030-03-05T09:00:00', '2030-03-05T08:30:00'), '09:00');
  assert.equal(staleTimeIn('leave by 12h10', '2030-03-05T12:10:00', '2030-03-05T09:50:00'), '12:10');
  assert.equal(staleTimeIn('Teeth, it is {time}', '2030-03-05T11:45:00', '2030-03-05T09:30:00'), null, '{time} is fine');
  assert.equal(staleTimeIn('Teeth at 11:45', '2030-03-05T11:45:00', '2030-03-06T11:45:00'), null, 'same hour, other day: still true');
  assert.equal(staleTimeIn('room 211:45b', '2030-03-05T11:45:00', '2030-03-05T09:30:00'), null, 'not a clock time');
});

test('the reminders tick sends the filled-in text', async () => {
  const sent = [];
  await runOneReminderTick({
    getDueReminders: async () => [{ id: 'teeth-x1', label: 'Teeth line', when: '2030-03-05T09:30:00', payload: { message: 'Teeth now, it is {time}.' } }],
    fireReminder: async () => ({ ok: true }),
    enqueueOutboxFn: async (item) => { sent.push(item); return { id: 'o1' }; },
    now: () => Date.parse('2030-03-05T09:30:05'),
  });
  assert.equal(sent[0].body, 'Teeth now, it is 09:30.');
});

test('pipeline: moving a reminder says when its message names the old hour, a reword fixes it, find shows it', async (t) => {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return; }
  const made = await thalamus.addScheduleNode({ type: 'reminder', label: 'Teeth line', when: '2030-03-05T11:45:00', payload: { message: 'Teeth before 11:45, then out.' } });
  const ctx = { wardPrivate: true };
  const moved = await executeToolCall('schedule_edit', JSON.stringify({ id: made.id, when: '2030-03-05T09:30:00' }), ctx);
  assert.match(moved, /Its message still says 11:45/);
  const reworded = await executeToolCall('schedule_edit', JSON.stringify({ id: made.id, message: 'Teeth now, it is {time}.' }), ctx);
  assert.match(reworded, /updated message/);
  const node = (await thalamus.getScheduleNode({ id: made.id })).node;
  assert.equal(node.payload.message, 'Teeth now, it is {time}.');
  assert.equal(node.when.slice(11, 16), '09:30');
  const found = await executeToolCall('schedule_find', JSON.stringify({ query: 'Teeth' }), ctx);
  assert.match(found, /message: "Teeth now, it is \{time\}\."/);
  const shared = await executeToolCall('schedule_find', JSON.stringify({ query: 'Teeth' }), { wardPrivate: false });
  assert.doesNotMatch(shared, /message:/, 'not in a shared room');
  const ev = await thalamus.addScheduleNode({ type: 'event', label: 'Class', when: '2030-03-05T10:00:00' });
  assert.match(await executeToolCall('schedule_edit', JSON.stringify({ id: ev.id, message: 'x' }), ctx), /message only goes on a reminder/);
});
