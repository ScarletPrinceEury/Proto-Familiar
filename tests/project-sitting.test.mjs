// I get time to work on my own projects, with my tools (0.14.171). A project
// could only ever be pondered before, which has no tools, so none of them got
// finished.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  sittingsPerDay, sittingDue, gapMs, sortProjects, buildSittingPrompt, runSitting, noteSitting, readSittingState, takeWorkedOnBlock,
} from '../src/pondering/project-sitting.js';
import { runOneTick } from '../src/pondering/pondering-loop.js';
import { planNoticingTools, composeNoticingTools, NOTICING_ONLY_TOOLS } from '../cerebellum.js';
import { SITTING_RESULT_TOOL } from '../src/pondering/project-sitting.js';

const NOW = Date.parse('2030-06-10T12:00:00');
const TODAY = '2030-06-10';
const p = (id, extra = {}) => ({ id, what: `I make ${id}`, status: 'active', trigger: { kind: 'free_time' }, created_at: '2030-06-01T09:00:00', ...extra });

test('how many a day is my human\'s to set; 0 or the switch turns it off', () => {
  assert.equal(sittingsPerDay({}), 2);
  assert.equal(sittingsPerDay({ projectSittingsPerDay: 0 }), 0);
  assert.equal(sittingsPerDay({ projectSittingsPerDay: 99 }), 8);
  assert.equal(sittingsPerDay({ projectSittingsPerDay: 'lots' }), 2);
  assert.equal(sittingsPerDay({}, { PROTO_FAMILIAR_PROJECT_SITTINGS_DISABLED: '1' }), 0);
});

test('one is due with a project, room in the day and a gap behind it, and never at high concern', () => {
  const due = (o) => sittingDue({ state: {}, perDay: 2, today: TODAY, nowMs: NOW, projects: [p('a')], ...o });
  assert.equal(due({}), true);
  assert.equal(due({ projects: [] }), false);
  assert.equal(due({ perDay: 0 }), false);
  assert.equal(due({ state: { day: TODAY, count: 2, lastAt: 0 } }), false, 'used up today');
  assert.equal(due({ state: { day: '2030-06-09', count: 2, lastAt: 0 } }), true, 'a new day');
  assert.equal(due({ state: { day: TODAY, count: 1, lastAt: NOW - gapMs(2) + 1000 } }), false, 'too soon after the last');
  assert.equal(due({ state: { day: TODAY, count: 1, lastAt: NOW - gapMs(2) } }), true);
  assert.deepEqual(['moderate', 'high', 'severe'].map((tier) => due({ tier })), [true, false, false]);
});

test('the one left partway goes first, then the longest waiting; a stuck one waits aside', () => {
  const list = [
    p('new', { created_at: '2030-06-09T09:00:00' }), p('old'), p('started', { worked_at: '2030-06-08T09:00:00', note: 'half' }),
    p('stuck', { worked_at: '2030-06-01T09:00:00', blocked_on: 'the parcel' }), p('done', { status: 'done' }), { ...p('tell'), trigger: { kind: 'on_next_contact' } },
  ];
  const s = sortProjects(list, NOW);
  assert.deepEqual(s.open.map((x) => x.id), ['started', 'old', 'new']);
  assert.deepEqual([s.waiting.map((x) => x.id), s.stale.map((x) => x.id)], [['stuck'], ['stuck']]);
  assert.deepEqual(sortProjects(list, NOW, { id: 'started', n: 3 }).open.map((x) => x.id), ['old', 'new', 'started'], 'three in a row, then another goes first');
  assert.deepEqual(sortProjects(list, NOW, { id: 'started', n: 2 }).open[0].id, 'started');
});

test('the brief shows my projects, where I got to, what waits, and how to end', () => {
  const text = buildSittingPrompt({ projects: sortProjects([p('map', { worked_at: '2030-06-08T09:00:00', note: 'drew the river' }), p('kite', { blocked_on: 'wind' })], NOW) });
  assert.match(text, /- \(map\) I make map[\s\S]*where I got to on 2030-06-08: drew the river/);
  assert.match(text, /- \(kite\) I make kite — waiting for wind/);
  assert.match(text, /I'd start with \(map\), the one I left partway/);
  assert.match(text, /sitting_result/);
});

// ── a sitting ──────────────────────────────────────────────────────────────

/** Runs a sitting whose "model" makes the given calls in order. */
async function sit(calls, { intentions = [p('map'), p('kite')], text = 'That is it for now.', loopExtra = {}, record } = {}) {
  const kept = [], said = [], ran = [];
  const out = await runSitting({
    intentions, nowBlock: '', nowMs: NOW,
    runTool: async (name) => { ran.push(name); return `ok: ${name}`; },
    record: record ?? (async (r) => { kept.push(r); return { ok: true, updated: 1 }; }),
    loop: async ({ executeTool }) => {
      for (const [name, args] of calls) said.push(await executeTool(name, JSON.stringify(args ?? {}), {}));
      return { timedOut: false, calls: [], text, ...loopExtra };
    },
  });
  return { out, kept, said, ran };
}

test('work, then the result: it is kept with its note', async () => {
  const s = await sit([['create_tome', {}], ['sitting_result', { id: 'map', outcome: 'done', note: 'The map is in the tome.' }]]);
  assert.deepEqual(s.kept, [{ id: 'map', outcome: 'done', note: 'The map is in the tome.', blocked_on: undefined }]);
  assert.deepEqual(s.ran, ['create_tome'], 'the result itself is not a tool of the app');
  assert.equal(s.out.results[0].what, 'I make map');
});

test('"done" with nothing done isn\'t taken', async () => {
  const s = await sit([['intention_list', {}], ['sitting_result', { id: 'map', outcome: 'done', note: 'Finished!' }]], { text: 'All done.' });
  assert.deepEqual(s.kept, []);
  assert.match(s.said[1], /Not marked done: nothing ran/);
  assert.deepEqual(s.out.results, [], 'bookkeeping alone leaves no result behind');
});

test('a wrong id, no note, a made-up outcome, or a refusing store writes nothing and says so', async () => {
  const s = await sit([['read_tome', {}],
    ['sitting_result', { id: 'nope', outcome: 'progress', note: 'x' }], ['sitting_result', { id: 'map', outcome: 'progress' }],
    ['sitting_result', { id: 'map', outcome: 'nearly', note: 'x' }]], { text: '' });
  assert.match(s.said[1], /no project with id "nope"\. Mine are map, kite/);
  assert.match(s.said[2], /needs a note/);
  assert.match(s.said[3], /done, progress or blocked/);
  const bad = await sit([['read_tome', {}], ['sitting_result', { id: 'map', outcome: 'blocked', note: 'x' }]], { record: async () => ({ ok: false, error: 'blocked needs what it\'s waiting for' }) });
  assert.match(bad.said[1], /blocked needs what/);
});

test('two projects in one sitting each keep their own ending', async () => {
  const s = await sit([['save_to_tome', {}], ['sitting_result', { id: 'map', outcome: 'done', note: 'a' }], ['sitting_result', { id: 'kite', outcome: 'blocked', note: 'b', waiting_for: 'wind' }]]);
  assert.deepEqual(s.kept.map((k) => [k.id, k.outcome, k.blocked_on]), [['map', 'done', undefined], ['kite', 'blocked', 'wind']]);
});

test('cut off, or no result written: what I did is kept in my own closing words', async () => {
  const cut = await sit([['save_to_tome', {}]], { text: 'I got two streets into (kite) before the time ran out.', loopExtra: { timedOut: true } });
  assert.deepEqual([cut.kept[0].id, cut.kept[0].outcome], ['kite', 'progress']);
  assert.match(cut.kept[0].note, /two streets/);
  const silent = await sit([['save_to_tome', {}], ['web_search', {}]], { text: '' });
  assert.match(silent.kept[0].note, /I used: save_to_tome, web_search/);
  assert.equal(silent.kept[0].id, 'map');
});

// ── counting, and telling my human ─────────────────────────────────────────

let dir; const file = () => path.join(dir, 's.json');
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'pf-sit-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('each sitting counts for its day, a run on one project is counted, and what came of it is told once', async () => {
  const r = (id, outcome) => [{ id, what: `I make ${id}`, outcome, note: `note ${id}` }];
  await noteSitting({ today: TODAY, nowMs: NOW, results: r('map', 'progress') }, file());
  await noteSitting({ today: TODAY, nowMs: NOW + 1, results: r('map', 'progress') }, file());
  let s = await readSittingState(file());
  assert.deepEqual([s.day, s.count, s.lastAt, s.streak], [TODAY, 2, NOW + 1, { id: 'map', n: 2 }]);
  await noteSitting({ today: '2030-06-11', nowMs: NOW + 2, results: r('map', 'done') }, file());
  s = await readSittingState(file());
  assert.deepEqual([s.count, s.streak], [1, null]);
  const told = await takeWorkedOnBlock(file());
  assert.match(told, /got further with: I make map — note map/);
  assert.match(told, /finished: I make map/);
  assert.equal(await takeWorkedOnBlock(file()), '', 'once');
  assert.equal((await readSittingState(file())).count, 1, 'telling it keeps the count');
});

// ── its place in pondering ─────────────────────────────────────────────────

const tick = (over) => runOneTick({
  getInterests: async () => [{ id: 'i', label: 'bridges', weight: 2 }], runPonder: async (topic) => ({ topic }),
  getProjects: async () => [p('map')], now: () => NOW, ...over,
});

test('a sitting takes the place of a pondering; when it isn\'t time, I ponder an interest, never the project', async () => {
  const a = await tick({ takeSitting: async () => ({ results: [] }) });
  assert.deepEqual([a.acted, a.mode], [true, 'sitting']);
  for (let i = 0; i < 20; i++) {
    const b = await tick({ takeSitting: async () => null, rng: () => i / 20 });
    assert.equal(b.picked.label, 'bridges');
  }
  const off = new Set();
  for (let i = 0; i < 20; i++) off.add((await tick({ takeSitting: async () => null, sittingsOn: async () => false, rng: () => i / 20 })).mode);
  assert.ok(off.has('project'), 'switched off, projects are pondered as before');
});

test('a sitting carries its own closing tool, and not the ones for knocking or pacing', () => {
  const names = (plan) => plan.tools.map((t) => t.function.name);
  for (const settings of [{}, { toolsAtDepth: false }]) {
    const sitting = names(planNoticingTools(settings, { extras: [SITTING_RESULT_TOOL] }));
    assert.ok(sitting.includes('sitting_result'));
    for (const t of NOTICING_ONLY_TOOLS) assert.ok(!sitting.includes(t.function.name), t.function.name);
    const noticing = names(planNoticingTools(settings));
    assert.ok(!noticing.includes('sitting_result') && noticing.includes('reach_out_to_ward'), 'a noticing turn is unchanged');
  }
  assert.ok(composeNoticingTools({}).some((t) => t.function.name === 'set_next_check'));
});
