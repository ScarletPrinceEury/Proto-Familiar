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
const { settleSaidAfterTurn, settleOwnMessage, broughtUpByWords } = await import('../src/schedule/said-check.js');
const { recordSurfaceOffers, getOpenOffers, tagRaised, tagOutcomes, loadSurfaceEvents, noteStillInView, getRecentOfferInfo, getNewOutcomesSinceLastReflection, OUTCOMES } = await import('../src/pondering/surface-events.js');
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

// An item is in view for one turn and then rests. I often get to it later.
describe('what I had in view earlier (0.14.191)', () => {
  const say = async (reply, over = {}, answer = '{"brought_up": ["tickets-a1"]}') => {
    const h = harness(answer);
    await settleSaidAfterTurn({ reply, earlier: [TICKETS, FAIR], deps: h.deps, ...over });
    return h.got;
  };
  test('one I name later is asked about and kept, the others are left alone', async () => {
    const got = await say('Did you get the zugtickets yet?');
    assert.equal(got.asked.length, 1);
    assert.doesNotMatch(got.asked[0], /Spring fair/);
    assert.deepEqual(got.raised, [{ offerId: 'o1', raised: true }]);
    assert.deepEqual(got.logs, [{ surface: 'web', sessionId: null, brought_up_later: ['tickets-a1'], asked: 1 }]);
  });
  test('a reply about something else costs nothing', async () => {
    const got = await say('Come here, you did a lot today and the soup is on.');
    assert.deepEqual([got.asked, got.raised, got.logs], [[], [], []]);
  });
  test('not saying it again, or no answer, is no news', async () => {
    for (const a of ['{"brought_up": []}', null, new Error('down')]) assert.deepEqual((await say('Those zugtickets, ha.', {}, a)).raised, [], String(a));
  });
  test('one that is in view right now too is counted once', async () => {
    const got = await say('Did you get the zugtickets yet?', { offered: [{ ...TICKETS, offerId: 'now' }] });
    assert.deepEqual(got.raised, [{ offerId: 'now', raised: true }]);
  });
  test('it rides the same question as everything else', async () => {
    const got = await say('Zugtickets? And that heron by the canal says hi.', { shown: [HERON], offered: [FAIR] }, '{"said": ["heron-a1"], "brought_up": ["tickets-a1"]}');
    assert.equal(got.asked.length, 1);
    assert.deepEqual([got.closed, got.raised], [['heron-a1'], [{ offerId: 'o2', raised: false }, { offerId: 'o1', raised: true }]]);
  });
  test('a long day of things in view stays one short question', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `fern-${i}`, label: `Fern ${i + 100}`, type: 'task', offerId: `f${i}` }));
    assert.equal((await say('The fern!', { earlier: many })).asked[0].match(/^- \(fern-/gm).length, 8);
  });
  test('a message of my own gets the same look, and trouble there never throws', async () => {
    const h = harness('{"brought_up": ["tickets-a1"]}');
    await settleOwnMessage({ text: 'Zugtickets, you. Tonight?', surface: 'noticing', deps: { ...h.deps, openOffers: async () => [TICKETS, FAIR] } });
    assert.deepEqual([h.got.raised, h.got.logs[0].surface], [[{ offerId: 'o1', raised: true }], 'noticing']);
    const r = await settleOwnMessage({ text: 'Zugtickets?', surface: 'noticing', deps: { ...h.deps, openOffers: async () => { throw new Error('store'); } } });
    assert.equal(r.error, 'store');
  });

  const put = (offerId, id, hoursAgo) => recordSurfaceOffers([{ ...offer(id, `Thing ${id}`), offerId }], {}, T0 - hoursAgo * H, DIR);
  const stored = async () => Object.fromEntries((await loadSurfaceEvents(DIR)).events.map((e) => [e.id, [e.raised ?? null, e.outcome ?? null]]));
  test('what is still open: the newest time of each, from the last day, not brought up yet', async () => {
    await put('old', 'a', 30); await put('a1', 'a', 5); await put('a2', 'a', 2);
    await put('b1', 'b', 5); await put('b2', 'b', 2);
    await put('c1', 'c', 30);
    await put('d1', 'd', 3);
    await tagRaised([{ offerId: 'a2', raised: false }, { offerId: 'b2', raised: true }], { now: T0, tomesDir: DIR });
    await tagOutcomes({ windowItems: [{ id: 'd', resolution: 'done' }], now: T0 - 10 * H, tomesDir: DIR });
    assert.deepEqual(await getOpenOffers({ now: T0, tomesDir: DIR }), [{ id: 'a', label: 'Thing a', type: 'task', offerId: 'a2' }]);
  });
  test('a no turns into a yes, never the other way round, and never once it is closed', async () => {
    await put('a1', 'a', 5); await put('b1', 'b', 30);
    await tagRaised([{ offerId: 'a1', raised: false }, { offerId: 'b1', raised: false }], { tomesDir: DIR });
    await tagOutcomes({ windowItems: [], now: T0, tomesDir: DIR });
    await tagRaised([{ offerId: 'a1', raised: true }, { offerId: 'b1', raised: true }], { tomesDir: DIR });
    await tagRaised([{ offerId: 'a1', raised: false }], { tomesDir: DIR });
    assert.deepEqual(await stored(), { a1: [true, null], b1: [false, OUTCOMES.NOT_RAISED] });
  });
  test('said once counts once: the times before it are settled and stay out of the reflection', async () => {
    await put('a1', 'a', 6); await put('a2', 'a', 3); await put('b1', 'b', 6);
    await tagRaised([{ offerId: 'a1', raised: false }, { offerId: 'a2', raised: false }, { offerId: 'b1', raised: false }], { now: T0 - 2 * H, tomesDir: DIR });
    await tagRaised([{ offerId: 'a2', raised: true }], { now: T0, tomesDir: DIR });
    assert.deepEqual(await stored(), { a1: [false, OUTCOMES.RAISED_LATER], a2: [true, null], b1: [false, null] });
    assert.deepEqual(await getNewOutcomesSinceLastReflection(DIR), []);
    await tagOutcomes({ windowItems: [], now: T0 + 22 * H, tomesDir: DIR });
    assert.deepEqual((await getNewOutcomesSinceLastReflection(DIR)).map((e) => [e.id, e.outcome]), [['b1', OUTCOMES.NOT_RAISED]], 'my human has a whole day from when I said it');
    await tagOutcomes({ windowItems: [], now: T0 + 25 * H, tomesDir: DIR });
    assert.equal((await stored()).a2[1], OUTCOMES.UNRESPONDED);
  });
  test('a time I had already said it, and one that came after, keep their own answer', async () => {
    await put('a1', 'a', 9); await put('a2', 'a', 6); await put('a3', 'a', 3);
    await tagRaised([{ offerId: 'a1', raised: true }], { tomesDir: DIR });
    await tagRaised([{ offerId: 'a2', raised: true }], { tomesDir: DIR });
    assert.deepEqual(await stored(), { a1: [true, null], a2: [true, null], a3: [null, null] });
  });
  test('done is still done, whenever I said it', async () => {
    await put('a1', 'a', 6); await put('a2', 'a', 3);
    await tagRaised([{ offerId: 'a2', raised: true }], { now: T0, tomesDir: DIR });
    await tagOutcomes({ windowItems: [{ id: 'a', resolution: 'done' }], now: T0 + H, tomesDir: DIR });
    assert.equal((await stored()).a2[1], OUTCOMES.ENGAGED_AND_COMPLETED);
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
