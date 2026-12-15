// The stewardship block's day-start suggestion ("my human's mornings start
// near X; the day-start I open on is Y"): daytime only, from the most recent
// mornings, and quiet after a day-start is picked until enough new mornings
// disagree. Before, it could show after midnight, with a time averaged from
// weeks-old samples, and came back the day after a time had been picked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { buildStewardshipBlock, restartRhythmWatch } = await import('../src/schedule/stewardship.js');

const SUGGESTION = /first writes to me around (\d\d:\d\d); the day-start I open on is (\d\d:\d\d)/;

function store(state) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-day-start-'));
  writeFileSync(path.join(dir, '.stewardship-state.json'), JSON.stringify(state));
  return dir;
}
const readBack = (dir) => JSON.parse(readFileSync(path.join(dir, '.stewardship-state.json'), 'utf8'));

// Ward-local wall clock: with no ward zone set, the server's own zone is the frame.
const at = (hhmm) => new Date(`2030-03-05T${hhmm}:00`).getTime();
const block = (dir, hhmm, settings = { dayStartAnchor: '09:00' }, liveTurn = false) => buildStewardshipBlock({
  liveTurn, settings, scheduleItems: [], scheduleEdges: [], lastUserMessageAt: new Date(at(hhmm) - 60_000).toISOString(),
  nowMs: at(hhmm), tomesDir: dir,
});

const oldThenRecent = [...Array(20).fill('15:20'), '09:30', '09:20', '09:40', '09:25', '09:35'];
const lateMornings = [...Array(10).fill('09:10'), ...Array(5).fill('12:00')];

test('the suggestion uses the last five mornings, not a month of old ones', async () => {
  const dir = store({ firstContactSamples: lateMornings, samplesAnchor: '09:00', briefFiredOn: '2030-03-05' });
  try {
    const out = await block(dir, '13:00');
    assert.equal(out.match(SUGGESTION)?.[1], '12:00');
    const settled = store({ firstContactSamples: oldThenRecent, samplesAnchor: '09:00', briefFiredOn: '2030-03-05' });
    assert.doesNotMatch(await block(settled, '13:00'), SUGGESTION, 'the recent mornings match the day-start: nothing to suggest');
    rmSync(settled, { recursive: true, force: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('not at night: before my human\'s day-start the suggestion stays out', async () => {
  const dir = store({ firstContactSamples: lateMornings, samplesAnchor: '09:00' });
  try {
    assert.doesNotMatch(await block(dir, '01:30'), SUGGESTION);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a picked day-start restarts the watching: no suggestion until enough new mornings', async () => {
  const dir = store({ firstContactSamples: lateMornings, samplesAnchor: '09:00', briefFiredOn: '2030-03-05' });
  try {
    assert.match(await block(dir, '13:00'), SUGGESTION);
    const r = await restartRhythmWatch('09:00', dir);
    assert.equal(r.ok, true);
    assert.deepEqual(readBack(dir).firstContactSamples, []);
    assert.doesNotMatch(await block(dir, '13:00'), SUGGESTION);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a day-start changed in Settings drops the samples taken against the old one (on a live turn)', async () => {
  const dir = store({ firstContactSamples: lateMornings, samplesAnchor: '09:00', briefFiredOn: '2030-03-05' });
  try {
    const out = await block(dir, '13:00', { dayStartAnchor: '10:30' }, true);
    assert.doesNotMatch(out, SUGGESTION);
    const saved = readBack(dir);
    assert.equal(saved.samplesAnchor, '10:30');
    assert.ok(saved.firstContactSamples.length <= 1, 'old samples gone (at most today\'s new one)');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a state from before keeps its samples and adopts the current day-start', async () => {
  const dir = store({ firstContactSamples: lateMornings, briefFiredOn: '2030-03-05' });
  try {
    assert.match(await block(dir, '13:00', { dayStartAnchor: '09:00' }, true), SUGGESTION);
    assert.equal(readBack(dir).samplesAnchor, '09:00');
    assert.equal(readBack(dir).firstContactSamples.length, lateMornings.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
