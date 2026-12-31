// Did I bring it up? (0.14.187) What I had in view on a turn is scored by the
// reply it got: src/schedule/said-check.js asks, src/pondering/surface-events.js
// keeps the answer.
import { test, beforeEach, afterEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';
const { settleSaidAfterTurn, broughtUpByWords } = await import('../src/schedule/said-check.js');
const { recordSurfaceOffers, tagRaised, tagOutcomes, loadSurfaceEvents, noteStillInView, getRecentOfferInfo, getNewOutcomesSinceLastReflection, OUTCOMES } = await import('../src/pondering/surface-events.js');
const { ringsByItself } = await import('../src/pondering/surface-context.js');
const { buildPonderPrompt } = await import('../src/pondering/pondering.js');

let DIR;
beforeEach(() => { DIR = mkdtempSync(path.join(os.tmpdir(), 'brought-up-')); });
afterEach(() => { try { rmSync(DIR, { recursive: true, force: true }); } catch { /* best-effort */ } });
const H = 3600_000;
const T0 = Date.now() - 60_000;
const offer = (id, label, type = 'task') => ({ id, label, type, stakesTier: 'personal_wellbeing', confidence: 'low', offerId: `offer-${id}` });
const TICKETS = { id: 'tickets-a1', label: 'Zugtickets für die Küste buchen', type: 'task', offerId: 'o1' };
const FAIR = { id: 'fair-b2', label: 'Spring fair', type: 'event', offerId: 'o2' };
const HERON = { id: 'heron-a1', what: 'Tell my human about the grey heron on the canal wall at dusk', closes: 'said' };

function harness(answer) {
  const got = { closed: [], rested: [], asked: [], logs: [], raised: [] };
  return { got, deps: {
    readSettings: () => ({ userName: 'Robin' }),
    askModel: async (prompt) => { got.asked.push(prompt); if (answer instanceof Error) throw answer; return answer; },
    complete: async (a) => { got.closed.push(a.id); return { ok: true }; },
    markSurfaced: async (a) => { got.rested.push(...a.ids); return { ok: true }; },
    tagRaised: async (v) => { got.raised.push(...v); return { tagged: v.length }; },
    log: async (e) => { got.logs.push(e); },
  } };
}

describe('the question after the reply', () => {
  test('words alone only settle a title said whole, or a reply with next to nothing in it', () => {
    assert.equal(broughtUpByWords('Spring fair', 'Up for the spring fair later?'), 'yes');
    assert.equal(broughtUpByWords('Spring fair', 'Night!'), 'no');
    assert.equal(broughtUpByWords('Fair', "That's fair, you had a long day at the market."), 'maybe', 'one plain word proves nothing');
    assert.equal(broughtUpByWords(TICKETS.label, 'Have you booked the train to the coast yet?'), 'maybe', 'said in the other language');
    assert.equal(broughtUpByWords('?', 'Up for the spring fair later?'), 'maybe');
  });
  test('one question covers both lists, and each answer goes where it belongs', async () => {
    const h = harness('{"said": [], "brought_up": ["tickets-a1", "made-up"]}');
    const r = await settleSaidAfterTurn({ reply: 'Have you booked the train to the coast yet? The heron by the canal says hi.', shown: [HERON], offered: [TICKETS, FAIR], deps: h.deps });
    assert.equal(h.got.asked.length, 1);
    assert.match(h.got.asked[0], /\(heron-a1\)[^]*\(tickets-a1\) Zugtickets[^]*\(fair-b2\) Spring fair/);
    assert.deepEqual(h.got.raised, [{ offerId: 'o1', raised: true }, { offerId: 'o2', raised: false }]);
    assert.deepEqual([h.got.closed, r.left], [[], ['heron-a1']]);
    assert.deepEqual([h.got.logs[0].brought_up, h.got.logs[0].not_brought_up], [['tickets-a1'], ['fair-b2']]);
  });
  test('a title said whole needs no question', async () => {
    const h = harness('{}');
    await settleSaidAfterTurn({ reply: 'Up for the spring fair later?', offered: [FAIR], deps: h.deps });
    assert.deepEqual([h.got.asked.length, h.got.raised], [0, [{ offerId: 'o2', raised: true }]]);
  });
  test('no answer means the app doesn\'t know, not that I kept quiet', async () => {
    for (const a of [new Error('down'), null, 'I think so?', '{"said": []}']) {
      const h = harness(a);
      await settleSaidAfterTurn({ reply: 'Have you booked the train to the coast yet?', offered: [TICKETS], deps: h.deps });
      assert.deepEqual(h.got.raised, [{ offerId: 'o1', raised: null }], String(a));
      assert.deepEqual(h.got.logs[0].unclear, ['tickets-a1']);
    }
  });
  test('trouble on this side never costs the said check, and the other way round', async () => {
    const h = harness('{"said": ["heron-a1"]}');
    const r = await settleSaidAfterTurn({ reply: 'Saw that heron by the canal again tonight.', shown: [HERON], offered: [TICKETS], deps: { ...h.deps, tagRaised: async () => { throw new Error('store'); } } });
    assert.deepEqual([h.got.closed, r.said], [['heron-a1'], ['heron-a1']]);
    const b = harness('{"said": ["heron-a1"], "brought_up": ["tickets-a1"]}');
    await settleSaidAfterTurn({ reply: 'Saw that heron by the canal again tonight. Train booked?', shown: [HERON], offered: [TICKETS], deps: { ...b.deps, complete: async () => { throw new Error('gone'); } } });
    assert.deepEqual(b.got.raised, [{ offerId: 'o1', raised: true }]);
  });
  test('nothing in view, or no reply: nothing asked, nothing written', async () => {
    const h = harness('{}');
    await settleSaidAfterTurn({ reply: '', offered: [TICKETS], deps: h.deps });
    await settleSaidAfterTurn({ reply: 'Hello you.', offered: [], shown: [], deps: h.deps });
    assert.deepEqual([h.got.asked, h.got.raised, h.got.logs], [[], [], []]);
  });
});

describe('what the store makes of it', () => {
  const outcomeOf = async (type, raised) => {
    await recordSurfaceOffers([offer('x1', 'Spring fair', type)], {}, T0, DIR);
    if (raised !== undefined) await tagRaised([{ offerId: 'offer-x1', raised }], { tomesDir: DIR });
    await tagOutcomes({ windowItems: [], now: T0 + 25 * H, tomesDir: DIR });
    return (await loadSurfaceEvents(DIR)).events[0].outcome;
  };
  test('a task I raised and nothing came of it', async () => assert.equal(await outcomeOf('task', true), OUTCOMES.UNRESPONDED));
  test('an event I raised: nobody ticks those off', async () => assert.equal(await outcomeOf('event', true), OUTCOMES.BROUGHT_UP));
  test('a reminder I raised: same', async () => assert.equal(await outcomeOf('reminder', true), OUTCOMES.BROUGHT_UP));
  test('one I didn\'t raise', async () => assert.equal(await outcomeOf('task', false), OUTCOMES.NOT_RAISED));
  test('one nobody could tell about', async () => assert.equal(await outcomeOf('task', null), OUTCOMES.COULDNT_TELL));
  test('one that was never looked at', async () => assert.equal(await outcomeOf('task'), OUTCOMES.COULDNT_TELL));

  test('each time is scored by its own reply', async () => {
    await recordSurfaceOffers([{ ...offer('t1', 'Water the fern'), offerId: 'first' }], {}, T0, DIR);
    await recordSurfaceOffers([{ ...offer('t1', 'Water the fern'), offerId: 'second' }], {}, T0 + 5000, DIR);
    await tagRaised([{ offerId: 'first', raised: true }], { tomesDir: DIR });
    await tagRaised([{ offerId: 'second', raised: false }, { offerId: 'gone', raised: true }], { tomesDir: DIR });
    await tagRaised([{ offerId: 'first', raised: false }], { tomesDir: DIR });
    assert.deepEqual((await loadSurfaceEvents(DIR)).events.map((e) => [e.id, e.raised]), [['first', true], ['second', false]], 'the first answer stands');
  });
  test('old ones the app never scored don\'t read as me keeping quiet', async () => {
    await recordSurfaceOffers([offer('t1', 'Water the fern'), offer('t2', 'Post the parcel')], {}, T0, DIR);
    const f = path.join(DIR, '.surface-events.json');
    const s = JSON.parse(readFileSync(f, 'utf8'));
    s.events.forEach((e, i) => { e.outcome = 'not_raised'; e.outcome_at = T0 + 1; e.raised = i ? false : null; });
    writeFileSync(f, JSON.stringify(s));
    assert.deepEqual((await getNewOutcomesSinceLastReflection(DIR)).map((e) => e.outcome), [OUTCOMES.COULDNT_TELL, OUTCOMES.NOT_RAISED]);
  });
  test('a reminder left off the list still rests like one that was on it', async () => {
    await noteStillInView(['r1'], T0, DIR);
    await recordSurfaceOffers([offer('t1', 'Water the fern')], {}, T0, DIR);
    const info = await getRecentOfferInfo(DIR);
    assert.deepEqual([info.r1.at, info.t1.at], [T0, T0]);
    assert.equal((await loadSurfaceEvents(DIR)).events.length, 1, 'and it is not counted as an offer');
    await noteStillInView(['r2'], T0 + 26 * H, DIR);
    assert.deepEqual(Object.keys((await loadSurfaceEvents(DIR)).in_view), ['r2'], 'old ones are dropped');
  });
});

describe('reminders that ring by themselves', () => {
  const r = (when, extra = {}) => ({ id: 'r', type: 'reminder', when, ...extra });
  const soon = new Date(Date.now() + H).toISOString();
  const past = new Date(Date.now() - H).toISOString();
  test('only one that is still to come, and only while reminders are on', () => {
    assert.equal(ringsByItself(r(soon), Date.now(), {}), true);
    assert.equal(ringsByItself(r(past), Date.now(), {}), false, 'its time went by: mine to mention');
    assert.equal(ringsByItself(r(null), Date.now(), {}), false, 'no time, so nothing will ring');
    assert.equal(ringsByItself({ ...r(soon), type: 'event' }, Date.now(), {}), false);
    assert.equal(ringsByItself(r(soon), Date.now(), { PROTO_FAMILIAR_REMINDERS_DISABLED: '1' }), false);
  });
});

test('the reflection is told what each one means', () => {
  const p = buildPonderPrompt({ mode: 'reflection', outcomes: [] });
  for (const o of ['unresponded', 'brought_up', 'not_raised', 'couldnt_tell']) assert.match(p, new RegExp(`^- ${o}: `, 'm'), o);
  assert.doesNotMatch(p, /false or null/);
});
