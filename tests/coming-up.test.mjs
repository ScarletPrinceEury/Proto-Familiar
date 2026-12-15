// My quiet-moment look shows the next three days at a glance: label, time and
// id, series included (ward-signed 0.14.163). Before, "is there anything on
// Friday?" took a dozen schedule_find guesses.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-coming-up-'));
mkdirSync(path.join(tmp, 'unruh'), { recursive: true });
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh', 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const { nodesInSpan, isComingUp, formatComingUp } = await import('../src/schedule/schedule-span.js');
const { buildNoticingPrompt } = await import('../src/safety/noticing.js');
const thalamus = await import('../thalamus.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const NOW = new Date(2030, 2, 4, 20, 0).getTime();   // Monday 4 March 2030, 20:00

test('coming-up lines: soonest first, code-made day and time, only open things with a time', () => {
  const lines = formatComingUp([
    { id: 'pottery-k2', type: 'event', label: 'Pottery class', when: '2030-03-05T10:00:00' },
    { id: 'teeth-x1', type: 'reminder', label: 'Teeth line', when: '2030-03-05T09:15:00' },
    { id: 'market-q3', type: 'event', label: 'Market', when: '2030-03-06', payload: { all_day: true } },
    { id: 'morning-p1', type: 'phase', label: 'Morning', when: '2030-03-05T08:00:00' },
    { id: 'done-z9', type: 'task', label: 'Old thing', when: '2030-03-05T12:00:00', resolution: 'done' },
    { id: 'past-y8', type: 'event', label: 'Earlier', when: '2030-03-04T09:00:00' },
  ], { nowMs: NOW });
  assert.deepEqual(lines, [
    '- Tue 5 Mar, 09:15 · Teeth line [reminder] (id teeth-x1)',
    '- Tue 5 Mar, 10:00 · Pottery class [event] (id pottery-k2)',
    '- Wed 6 Mar, all day · Market [event] (id market-q3)',
  ]);
  const many = formatComingUp(Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, type: 'task', label: `T${i}`, when: `2030-03-05T1${i}:00:00` })), { nowMs: NOW, max: 3 });
  assert.equal(many.at(-1), '- …and 2 more (schedule_find or my briefing shows them).');
});

test('the brief carries the section; empty says so; unread leaves it out', () => {
  assert.match(buildNoticingPrompt({ comingUp: ['- Tue 5 Mar, 10:00 · Pottery class [event] (id pottery-k2)'] }),
    /Coming up in the next three days:\n- Tue 5 Mar, 10:00 · Pottery class \[event\] \(id pottery-k2\)/);
  assert.match(buildNoticingPrompt({ comingUp: [] }), /Coming up in the next three days: nothing on the schedule\./);
  assert.doesNotMatch(buildNoticingPrompt({}), /Coming up in the next three days/, 'a failed read never claims an empty schedule');
});

test('pipeline: the span read through a real Unruh includes a one-off and a weekly series', async (t) => {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return; }
  const pad = (n) => String(n).padStart(2, '0');
  const at = (days, hh) => { const d = new Date(); const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, hh); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}T${pad(hh)}:00:00`; };
  await thalamus.addScheduleNode({ type: 'event', label: 'Pottery class', when: at(2, 10), end: at(2, 12) });
  await thalamus.addScheduleNode({ type: 'reminder', label: 'Bins out', when: at(-6, 19), payload: { recurrence: { freq: 'weekly' } } });
  await thalamus.addScheduleNode({ type: 'event', label: 'Far off', when: at(9, 10) });
  const nowMs = Date.now();
  const r = await nodesInSpan({ fromMs: nowMs, toMs: nowMs + 72 * 3600_000, getWindow: thalamus.getScheduleWindow, listRecurring: thalamus.listRecurring, keep: isComingUp });
  assert.equal(r.ok, true);
  const text = formatComingUp(r.nodes, { nowMs }).join('\n');
  assert.match(text, /Pottery class \[event\]/);
  assert.match(text, /Bins out \[reminder\]/, 'the weekly series lands on its day');
  assert.doesNotMatch(text, /Far off/, 'past three days is left out');
});
