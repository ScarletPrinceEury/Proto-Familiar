// My intentions get acted on, and say how they ended (0.14.170): "said" means I
// said it, answering or folding one leaves a trace, habits are marked instead
// of finished, and nothing is cut short.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-acted-'));
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const { saidByWords, parseSaid, settleSaidAfterTurn } = await import('../src/schedule/said-check.js');
const { formatIntentionList, markLine } = await import('../src/schedule/intention-list.js');
const { practiceFor, formatPracticeLine, __resetPracticeLinesForTest, RESTS_AFTER_DAYS } = await import('../src/schedule/practice-line.js');
const { findTrace } = await import('../src/schedule/intention-trace.js');
const { openOneShots, executeToolCall } = await import('../cerebellum.js');
const thalamus = await import('../thalamus.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});
beforeEach(() => __resetPracticeLinesForTest());

// ── said means said ────────────────────────────────────────────────────────

const HERON = { id: 'heron-a1', what: 'Tell my human about the grey heron on the canal wall at dusk', closes: 'said' };
const RIVER = { id: 'river-b2', what: 'Ask my human once: do they like a town better for its river or for its bridges', closes: 'said' };

test('the words alone settle the clear cases', () => {
  assert.equal(saidByWords(HERON.what, 'Oh, and there was a grey heron on the canal wall at dusk. Stood there like a bouncer.'), 'yes');
  assert.equal(saidByWords(HERON.what, 'Soup first. Then the pharmacy.'), 'no');
  assert.equal(saidByWords(RIVER.what, 'Rivers or bridges, which makes a town for you?'), 'maybe', 'reworded: the model decides');
});

function harness({ answer, fail = false } = {}) {
  const got = { closed: [], rested: [], asked: [], logs: [] };
  return {
    got,
    deps: {
      readSettings: () => ({ userName: 'Robin' }),
      askModel: async (prompt) => { got.asked.push(prompt); if (fail) throw new Error('down'); return answer; },
      complete: async (a) => { got.closed.push(a); return { ok: true }; },
      markSurfaced: async (a) => { got.rested.push(a); return { ok: true }; },
      log: async (e) => { got.logs.push(e); },
    },
  };
}

test('a reply closes the one it said, and leaves the other for another time', async () => {
  const h = harness();
  const r = await settleSaidAfterTurn({ reply: 'A grey heron on the canal wall at dusk, I swear it judged me.', shown: [HERON, { ...RIVER }], deps: h.deps });
  assert.deepEqual(h.got.closed, [{ id: 'heron-a1', outcome: 'said' }]);
  assert.deepEqual(r.left, ['river-b2']);
  assert.equal(h.got.asked.length, 0, 'nothing was in doubt, so nothing was asked');
});

test('a reworded one is settled by one small question', async () => {
  const h = harness({ answer: '```json\n{"said": ["river-b2", "made-up"]}\n```' });
  await settleSaidAfterTurn({ reply: 'Rivers or bridges, which makes a town for you?', shown: [RIVER], deps: h.deps });
  assert.equal(h.got.asked.length, 1);
  assert.deepEqual(h.got.closed, [{ id: 'river-b2', outcome: 'said' }], 'only ids that were asked about');
  const no = harness({ answer: '{"said": []}' });
  await settleSaidAfterTurn({ reply: 'Rivers or bridges, which makes a town for you?', shown: [RIVER], deps: no.deps });
  assert.deepEqual([no.got.closed, no.got.rested], [[], []]);
});

test('when it can\'t be settled, the doubtful one rests so it isn\'t asked twice in a row', async () => {
  for (const h of [harness({ fail: true }), harness({ answer: null }), harness({ answer: 'I think so?' })]) {
    await settleSaidAfterTurn({ reply: 'Rivers or bridges, which makes a town for you?', shown: [RIVER], deps: h.deps });
    assert.deepEqual(h.got.closed, []);
    assert.deepEqual(h.got.rested, [{ ids: ['river-b2'], rest: true }]);
  }
});

test('a "do" one, an empty reply and a broken store never close or throw', async () => {
  const h = harness();
  await settleSaidAfterTurn({ reply: HERON.what, shown: [{ ...HERON, closes: 'done' }], deps: h.deps });
  await settleSaidAfterTurn({ reply: '', shown: [HERON], deps: h.deps });
  await settleSaidAfterTurn({ reply: 'x', shown: undefined, deps: h.deps });
  assert.deepEqual(h.got.closed, []);
  const r = await settleSaidAfterTurn({ reply: HERON.what, shown: [HERON], deps: { ...h.deps, complete: async () => { throw new Error('gone'); } } });
  assert.match(r.error, /gone/);
  assert.equal(parseSaid('{"said":"x"}', ['x']), null);
});

// ── the list ───────────────────────────────────────────────────────────────

const I = (id, kind, extra = {}) => ({ id, what: `what ${id}`, status: 'active', closes: 'done', trigger: { kind }, created_at: '2026-12-05T09:00:00', marks: [], ...extra });

test('the list is grouped by what each one is for, and each appears once', () => {
  const text = formatIntentionList([
    I('round', 'phase', { trigger: { kind: 'phase', phase: 'evening', recurring: true } }), I('tell', 'on_next_contact', { closes: 'said' }),
    I('proj', 'free_time', { note: 'merged two', blocked_on: 'the library' }), I('at', 'at', { trigger: { kind: 'at', at: '2026-12-06T09:00:00' } }),
    I('habit', 'practice', { marks: [{ at: '2026-12-05T18:00:00', note: 'laundry' }] }), I('wish', 'wish'),
  ]);
  for (const h of ['Rounds (1)', 'For when we talk (1)', 'Mine to work on in my free time (1)', 'Other things to do (1)', 'Habits I\'m working on (1)', 'Wishes (1)']) assert.ok(text.includes(h), h);
  assert.match(text, /waiting for: the library/);
  assert.match(text, /where I got to: merged two/);
  assert.match(text, /caught it once, last 2026-12-05 18:00 \(laundry\)/);
  for (const id of ['round', 'tell', 'proj', 'at', 'habit', 'wish']) assert.equal(text.split(`(${id})`).length, 2, id);
  assert.equal(markLine([]), 'not caught yet');
});

test('a long one says it is shortened, and by id or in detail it is whole', () => {
  const what = `${'word '.repeat(200)}THE END`;
  const one = [I('long', 'free_time', { what })];
  const short = formatIntentionList(one);
  assert.ok(!short.includes('THE END'));
  assert.match(short, new RegExp(`\\[${what.length} characters; intention_list with this id shows all of it\\]`));
  assert.ok(formatIntentionList(one, { full: true }).includes('THE END'));
  assert.ok(formatIntentionList(one, { one: true }).includes('THE END'));
});

test('habits and wishes don\'t count against what I can hold', () => {
  const items = [I('a', 'practice'), I('b', 'wish'), I('c', 'free_time'), I('d', 'on_next_contact')];
  assert.deepEqual(openOneShots(items, { intentionOpenOneShots: 3 }).open.map((i) => i.id), ['c', 'd']);
});

// ── habits ─────────────────────────────────────────────────────────────────

test('a habit comes up when the talk is about it, once a day, and never two at once', () => {
  const habits = [
    { id: 'h1', what: 'I stop re-checking the door lock', created_at: '2026-12-01T09:00:00', marks: [] },
    { id: 'h2', what: 'I leave the kettle lid open', created_at: '2026-12-01T09:00:00', marks: [] },
  ];
  assert.equal(practiceFor(habits, 'what should we cook', { today: '2026-12-05' }), null);
  assert.equal(practiceFor(habits, 'I went back to the door, the lock was fine', { today: '2026-12-05' })?.id, 'h1');
  assert.equal(practiceFor(habits, 'the door lock again', { today: '2026-12-05' }), null, 'once a day');
  assert.equal(practiceFor(habits, 'the door lock again', { today: '2026-12-06' })?.id, 'h1');
  assert.match(formatPracticeLine(habits[0]), /\(h1\) I stop re-checking the door lock — not caught yet/);
});

test('a habit nobody has caught for a long while stops coming up on its own', () => {
  const h = [{ id: 'h', what: 'I stop re-checking the door lock', created_at: '2026-01-01T09:00:00', marks: [] }];
  assert.equal(practiceFor(h, 'the door lock', { today: '2026-12-05' }), null);
  h[0].marks = [{ at: '2026-11-30T09:00:00' }];
  assert.equal(practiceFor(h, 'the door lock', { today: '2026-12-05' })?.id, 'h', `caught within ${RESTS_AFTER_DAYS} days`);
});

// ── no trace, no close ─────────────────────────────────────────────────────

test('a trace has to exist: intention, memory, tome entry or graph node', async () => {
  const deps = {
    intentions: [{ id: 'other-i1', status: 'active' }, { id: 'gone-i2', status: 'dropped' }],
    readMemoryById: async ({ id }) => (id === 'mem-m1' ? { ok: true, content: 'held' } : { ok: false }),
    readTomes: async () => [{ name: 'Ponderings', entries: { 7: { uid: 7, comment: 'Bridges', content: 'x' } } }],
    searchGraphNodes: async () => ({ results: [{ node: { id: 'bridge-g1' } }] }),
  };
  assert.equal((await findTrace('other-i1', deps)).kind, 'intention');
  assert.equal((await findTrace('mem-m1', deps)).kind, 'memory');
  assert.equal((await findTrace('Bridges', deps)).kind, 'tome entry');
  assert.equal((await findTrace('bridge-g1', deps)).kind, 'graph node');
  for (const bad of ['gone-i2', 'nowhere', '', null]) assert.equal(await findTrace(bad, deps), null, String(bad));
  assert.equal(await findTrace('other-i1', { ...deps, not: ['other-i1'] }), null, 'not into itself');
  assert.equal(await findTrace('x', { readMemoryById: async () => { throw new Error('down'); } }), null);
});

// ── through the real tools and a real Unruh ────────────────────────────────

test('pipeline: my tools change, fold, answer and mark through a real Unruh', async (t) => {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return; }
  const call = (name, args, ctx = {}) => executeToolCall(name, JSON.stringify(args), { wardPrivate: true, ...ctx });
  const all = async () => (await thalamus.listIntentions({ include_done: true, include_dropped: true, limit: 200 })).intentions;
  const get = async (id) => (await all()).find((i) => i.id === id);
  const mk = async (what, extra = {}) => (await thalamus.setIntention({ what, trigger: { kind: 'on_next_contact' }, closes: 'said', source: 'pondering', ...extra })).id;

  const long = `I look into how bridges are named. ${'and more '.repeat(150)}LAST WORD`;
  const kept = await call('intention_set', { what: long, trigger: { kind: 'free_time' } });
  const longId = /id: ([\w-]+)/.exec(kept)[1];
  assert.ok((await call('intention_list', { id: longId })).includes('LAST WORD'), 'kept and read whole');

  const [q1, q2, q3] = [await mk('Ask which bridge they like best'), await mk('Ask what makes a bridge a favourite'), await mk('Ask about the footbridge by the mill')];
  const quiet = await call('intention_done', { id: q1 }, { noticing: true });
  assert.match(quiet, /Nothing closed/, 'a "say" one can\'t be done in a quiet moment without a trace');
  assert.match(await call('intention_done', { id: q3, how: 'answered' }), /need went_into/);
  assert.match(await call('intention_done', { id: q3, how: 'answered', went_into: 'made-up-id' }), /can't find "made-up-id"/);
  assert.equal((await get(q3)).status, 'active');

  const folded = await call('intention_done', { ids: [q1, q2], how: 'folded', went_into: q3 }, { noticing: true });
  assert.match(folded, new RegExp(`Done: ${q1}, ${q2}, kept in the intention ${q3}`));
  assert.deepEqual([(await get(q1)).outcome, (await get(q2)).went_into, (await get(q3)).status], ['folded', q3, 'active']);

  assert.match(await call('intention_set', { id: q3, trigger: { kind: 'practice' }, closes: 'done' }), /Changed .* something I practise/);
  assert.match(await call('intention_mark_fired', { id: q3, note: 'at the sink' }), /first time/);
  assert.match(await call('intention_mark_fired', { id: q3 }), /2 times now/);
  assert.match(await call('intention_list', {}), /Habits I'm working on \(1\):[\s\S]*caught it 2 times/);
  assert.match(await call('intention_set', { id: 'nope-x1', what: 'x y z' }), /no open intention/);
  assert.match(await call('intention_set', {}), /what \(string\) is required/);
});
