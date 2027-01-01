// What I expected to follow from something, and whether it did (0.14.199).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPrediction, neverCameUp, momentOf, answerableAt, timeHasCome, isOpenPrediction,
  readOutcome, outcomeFields, gradeFields, trackRecord,
} from '../src/schedule/predictions.js';

const H = 3600_000;
const at = (s) => Date.parse(s);
const task = (extra = {}) => ({ id: 't', type: 'task', label: 'dinner', when: '2027-03-04T19:00:00', payload: {}, resolution: null, ...extra });
const event = (extra = {}) => ({ ...task(), id: 'e', type: 'event', label: 'the talk', ...extra });
const lapse = { valence: 'harm', condition: 'on_lapse', certainty: 'medium' };
const resolve = { valence: 'help', condition: 'on_resolve' };

test('a plain "needs first" link is no forecast', () => {
  assert.equal(isPrediction({}), false);
  assert.equal(isPrediction(null), false);
  assert.equal(isPrediction({ observed: true }), false);
  assert.equal(isPrediction(lapse), true);
  assert.equal(isPrediction({ certainty: 'low' }), true);
});

test('a forecast whose case never came up is over', () => {
  assert.equal(neverCameUp(lapse, task({ resolution: 'done' })), true, 'dinner got eaten');
  assert.equal(neverCameUp(resolve, task({ resolution: 'missed' })), true, 'it never got done');
  assert.equal(neverCameUp(resolve, task({ resolution: 'cancelled' })), true);
  for (const [p, src] of [
    [lapse, task()], [lapse, task({ resolution: 'missed' })], [resolve, task({ resolution: 'done' })],
    [lapse, task({ resolution: 'cancelled' })], [resolve, undefined],
    // It rang. Whether it got done, nobody knows.
    [lapse, { ...task(), type: 'reminder', resolution: 'fired' }],
    // One date of something that repeats says nothing about the next.
    [lapse, task({ resolution: 'done', payload: { recurrence: { freq: 'daily' } } })],
  ]) assert.equal(neverCameUp(p, src), false, JSON.stringify([p, src]));
});

test('when it happened: a thing with a time has that time, a task when it got done', () => {
  assert.equal(momentOf(resolve, event()), at('2027-03-04T19:00:00'));
  assert.equal(momentOf(resolve, task({ resolution: 'done', payload: { acted_at: '2027-03-05T08:00:00' } })), at('2027-03-05T08:00:00'));
  assert.equal(momentOf(resolve, task({ resolution: 'done' })), at('2027-03-04T19:00:00'), 'no record of when: its own time');
  assert.equal(momentOf(resolve, task()), null, 'still to be done');
  assert.equal(momentOf(lapse, task()), at('2027-03-05T07:00:00'), 'ten minutes late is not skipped');
  assert.equal(momentOf(lapse, task({ when: null })), null);
  assert.equal(momentOf(lapse, undefined), null);
});

test('I can only know once the time I gave it is over', () => {
  const node = event();
  assert.equal(answerableAt({ ...resolve, horizon_hours: 48 }, node), at('2027-03-06T19:00:00'));
  assert.equal(answerableAt({ ...resolve, horizon_hours: -5 }, node), at(node.when));
  assert.equal(answerableAt({ ...resolve, horizon_hours: 99999 }, node), at(node.when) + 14 * 24 * H);
  assert.equal(timeHasCome({ ...resolve, horizon_hours: 48 }, node, at('2027-03-05T19:00:00')), false);
  assert.equal(timeHasCome({ ...resolve, horizon_hours: 48 }, node, at('2027-03-06T19:00:00')), true);
  assert.equal(timeHasCome(resolve, task(), at('2028-01-01T00:00:00')), false, 'never done, so nothing to see yet');
  assert.equal(timeHasCome(resolve, { id: 's', type: 'state' }), undefined);
  assert.equal(timeHasCome(resolve, task({ when: null, resolution: 'done' })), undefined);
});

test('"it didn\'t" closes the question, until the thing comes round again', () => {
  const no = { ...lapse, ...outcomeFields('didnt_happen', '2027-03-05T10:00:00') };
  assert.equal(isOpenPrediction(lapse, event()), true);
  assert.equal(isOpenPrediction({ ...lapse, observed: false }, event()), true, 'false only ever meant not seen yet');
  assert.equal(isOpenPrediction({ ...lapse, observed: true }, event()), false);
  assert.equal(isOpenPrediction(lapse, task({ resolution: 'done' })), false);
  assert.equal(isOpenPrediction(no, event()), false);
  assert.equal(isOpenPrediction(no, event({ when: '2027-03-11T19:00:00' })), true, 'moved, or next week\'s');
});

test('an outcome is read however it gets written, and observed:false is none', () => {
  for (const o of ['didnt_happen', "didn't happen", 'didn’t-happen', 'did not happen']) assert.equal(readOutcome({ outcome: o }), 'didnt_happen', o);
  assert.equal(readOutcome({ outcome: 'Happened' }), 'happened');
  assert.equal(readOutcome({ observed: true }), 'happened');
  for (const c of [{ observed: false }, { outcome: 'maybe' }, {}, undefined]) assert.equal(readOutcome(c), null);
  assert.deepEqual(outcomeFields(null, 'x'), {});
});

test('a grade that says "it didn\'t" before its time keeps the rest of itself', () => {
  const g = { outcome: 'didnt_happen', certainty: 'low', note: 'quiet day' };
  assert.deepEqual(gradeFields(g, { timeHasCome: false, checkedAt: 'T' }), { certainty: 'low', note: 'quiet day' });
  assert.equal(gradeFields({ outcome: 'didnt_happen' }, { timeHasCome: false }), null);
  for (const timeHasCome of [true, undefined]) {
    assert.deepEqual(gradeFields(g, { timeHasCome, checkedAt: 'T' }), { outcome: 'didnt_happen', observed: false, checked_at: 'T', certainty: 'low', note: 'quiet day' });
  }
  assert.deepEqual(gradeFields({ observed: true }, { timeHasCome: false, checkedAt: 'T' }), { outcome: 'happened', observed: true, checked_at: 'T' });
});

test('the tally counts forecasts, not things I noted down as facts', () => {
  const e = (payload) => ({ payload });
  assert.equal(trackRecord([e(lapse), e({ valence: 'harm', observed: true }), e({})]), '');
  assert.equal(trackRecord(undefined), '');
  assert.equal(
    trackRecord([e({ ...lapse, observed: true }), e({ ...resolve, outcome: 'happened', observed: true }), e({ ...lapse, outcome: 'didnt_happen', observed: false }), e({ valence: 'harm', observed: true })]),
    "So far 2 of my forecasts came true and 1 didn't.");
});
