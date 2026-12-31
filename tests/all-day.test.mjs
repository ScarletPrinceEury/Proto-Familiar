// All-day entries, in words (src/schedule/all-day.js) and where they're shown.
// An all-day entry on its own day read "early this morning at midnight", so it
// looked over; the day after, it sat under "Coming days" until noon.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { allDayWhen } from '../src/schedule/all-day.js';
import { formatTemporalContext } from '../src/schedule/temporal-format.js';
import { buildCueBlock, gatherProjectionCandidates } from '../src/gcal/gcal-projection.js';
import { buildAvailabilityBlock } from '../src/schedule/schedule-availability.js';
import { selectSurfaceCandidates, formatSurfaceCandidatesBlock } from '../src/pondering/surface-context.js';

const p2 = (n) => String(n).padStart(2, '0');
const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
const entry = (label, from, to = from + 1, extra = {}) => ({ id: `e-${label}`, type: 'event', label, when: `${day(from)}T00:00:00`, end: `${day(to)}T00:00:00`, payload: { all_day: true, ...extra } });
const at = (iso) => new Date(iso).getTime();

describe('allDayWhen', () => {
  const e = { when: '2026-03-10T00:00:00', end: '2026-03-11T00:00:00', payload: { all_day: true } };
  test('is on from the first minute of its day to the last, and not a minute longer', () => {
    for (const t of ['2026-03-10T00:00:00', '2026-03-10T00:40:00', '2026-03-10T12:30:00', '2026-03-10T23:59:59']) {
      assert.deepEqual(allDayWhen(e, at(t)), { state: 'on', day: 'today, all day', text: 'today, all day' }, t);
    }
    assert.deepEqual(allDayWhen(e, at('2026-03-09T23:59:00')), { state: 'coming', day: 'tomorrow, all day', text: 'tomorrow, all day' });
    assert.deepEqual(allDayWhen(e, at('2026-03-11T00:00:00')), { state: 'over', day: 'yesterday, all day', text: 'yesterday, all day, over now' });
  });
  test('a longer one is on for each of its days', () => {
    const trip = { when: '2026-03-10T00:00:00', end: '2026-03-13T00:00:00', payload: { all_day: true } };
    assert.equal(allDayWhen(trip, at('2026-03-10T09:00:00')).text, 'today, all day, until this Thursday (in 2 days)');
    assert.equal(allDayWhen(trip, at('2026-03-11T09:00:00')).text, 'today, all day, until tomorrow');
    assert.equal(allDayWhen(trip, at('2026-03-12T09:00:00')).text, 'today, all day');
    assert.equal(allDayWhen(trip, at('2026-03-13T09:00:00')).state, 'over');
  });
  test('an end at 23:59 or no end at all still means the same day', () => {
    assert.equal(allDayWhen({ ...e, end: '2026-03-10T23:59:59' }, at('2026-03-10T20:00:00')).state, 'on');
    assert.equal(allDayWhen({ ...e, end: null }, at('2026-03-10T20:00:00')).state, 'on');
    assert.equal(allDayWhen({ ...e, end: null }, at('2026-03-11T01:00:00')).state, 'over');
  });
  test('a repeat of a series comes in as a UTC time and still lands on its own local day', () => {
    const occ = { ...e, when: new Date(2026, 2, 10).toISOString(), end: new Date(2026, 2, 11).toISOString() };
    assert.equal(allDayWhen(occ, at('2026-03-10T08:00:00')).state, 'on');
    assert.equal(allDayWhen(occ, at('2026-03-09T08:00:00')).state, 'coming');
  });
  test('a plain date works too, and anything not marked all-day is left alone', () => {
    assert.equal(allDayWhen({ when: '2026-03-10', payload: { all_day: true } }, at('2026-03-10T08:00:00')).state, 'on');
    assert.equal(allDayWhen({ when: '2026-03-10T00:00:00', payload: {} }, at('2026-03-10T08:00:00')), null);
    assert.equal(allDayWhen({ when: 'soon', payload: { all_day: true } }, Date.now()), null);
  });
});

describe('where they show', () => {
  const block = (out, head) => (out.split(`${head}\n`)[1] ?? '').split('\n').filter((l, i, a) => a.slice(0, i + 1).every((x) => x.startsWith('  '))).join('\n');
  test('the overview: today, coming and over each in their own place', () => {
    const out = formatTemporalContext({ schedule: { window: [entry('Fair', 0), entry('Holiday', 1), entry('Market', -1), entry('Trip', -1, 2)] } });
    assert.match(block(out, 'All day today:'), /today, all day — \[event\] Fair/);
    assert.match(block(out, 'All day today:'), /today, all day, until tomorrow — \[event\] Trip/);
    assert.match(block(out, 'Coming days:'), /tomorrow, all day — \[event\] Holiday/);
    assert.match(block(out, 'Over already:'), /yesterday, all day, over now — \[event\] Market/);
    assert.doesNotMatch(block(out, 'Coming days:'), /Market|Trip/);
    assert.doesNotMatch(out, /midnight/);
  });
  test('no empty headings when there is nothing all-day, and timed ones read as before', () => {
    const soon = new Date(Date.now() + 26 * 3600e3).toISOString();
    const out = formatTemporalContext({ schedule: { window: [{ id: 'x', type: 'event', label: 'Dentist', when: soon }] } });
    assert.doesNotMatch(out, /All day today|Over already/);
    assert.match(out, /tomorrow at .* — \[event\] Dentist/);
  });
  test('one that came and went without a word keeps its own group', () => {
    const out = formatTemporalContext({ schedule: { window: [entry('Fair', -2, -1, { elapsed_at: `${day(-1)}T01:00:00` })] } });
    assert.match(block(out, 'Past events with no word on how they went — still open, not forgotten:'), /all day — Fair/);
    assert.doesNotMatch(out, /Over already/);
  });
  test('"how did it go" waits until the day is over', () => {
    const edges = (id) => [{ id: 'k1', src: id, dst: 's1', kind: 'causes', payload: { valence: 'harm', certainty: 'low' } }];
    const linked = [{ id: 's1', type: 'state', label: 'tired' }];
    const on = formatTemporalContext({ schedule: { window: [entry('Fair', 0)], edges: edges('e-Fair'), linked } });
    assert.doesNotMatch(on, /Did that follow\?/);
    const over = formatTemporalContext({ schedule: { window: [entry('Fair', -1)], edges: edges('e-Fair'), linked } });
    assert.match(over, /Fair was yesterday, all day — I projected/);
  });
  test('what hangs off a trip stays in view until its last day is over', () => {
    const out = (from, to) => formatTemporalContext({ schedule: { window: [entry('Trip', from, to)], linked: [{ id: 's1', type: 'state', label: 'tired' }],
      edges: [{ id: 'k1', src: 'e-Trip', dst: 's1', kind: 'causes', payload: { valence: 'harm' } }] } });
    assert.match(out(-3, 2), /Trip → .* → tired/);
    assert.doesNotMatch(out(-5, -2), /Trip → .* → tired/);
  });
  test('the "nothing hanging off it yet" cue', () => {
    const cands = gatherProjectionCandidates({ window: [entry('Fair', 2)], gcalFlagged: [{ id: 'g1', label: 'Holiday', when: `${day(1)}T00:00:00`, end: `${day(2)}T00:00:00`, all_day: true }] });
    const out = buildCueBlock(cands);
    assert.match(out, /Holiday, tomorrow, all day/);
    assert.match(out, /Fair, .*, all day/);
    assert.doesNotMatch(out, /midnight/);
  });
  test('what someone with full access to the schedule hears', () => {
    const out = buildAvailabilityBlock([entry('Fair', 1)], { grant: 'full' });
    assert.match(out, /tomorrow, all day — Fair/);
  });
  test('the bring-up list', async () => {
    const c = await selectSurfaceCandidates({ openTasks: [entry('Fair', 0)], threat: { tier: 'calm' }, surfacingHistory: {}, now: Date.now() });
    assert.match(formatSurfaceCandidatesBlock(c), /When: today, all day/);
  });
});
