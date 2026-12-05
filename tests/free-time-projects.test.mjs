// Own projects get free time (D2 step 5, docs/known-issues-fix-plans.md;
// the noticing aging rule is ward-signed 2026-12-05).
//
// A plan of my own used to have no way back: due at no time, at no contact.
// Now a free_time intention joins pondering's pick (at most once a day), a
// sitting on it is a project ponder that can say it's finished, and noticing
// counts it as aging only when pondering hasn't picked it up in five days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runOneTick, FREE_TIME_PROJECT_WEIGHT } from '../src/pondering/pondering-loop.js';
import { ponderOnce } from '../src/pondering/pondering.js';
import { freeTimeProjectsFrom, planIntentionFrom } from '../src/pondering/interest-plans.js';
import { agingUntriggered, AGING_INTENT_MS } from '../src/safety/noticing.js';
import { describeIntentionTrigger } from '../cerebellum.js';

const project = { id: 'sketch-the-gear-train-k4', what: 'I sketch the gear train', why: 'to see if it fits', trigger: { kind: 'free_time' } };
const tickBase = (over = {}) => ({
  runPonder: async () => ({ ok: true }),
  computeInterval: () => 0,   // no cooldown in these tests
  ...over,
});

// ── The pick ────────────────────────────────────────────────────────

test('a project of mine can win the pick: a sitting on it, then it is marked', async () => {
  const calls = [];
  const marked = [];
  const r = await runOneTick(tickBase({
    getInterests: async () => [{ id: 'i1', label: 'tea rituals', weight: 0.5 }],
    getProjects: async () => [project],
    rng: () => 0.99,   // lands on the last pool entry: the project
    runPonder: async (...args) => { calls.push(args); return { project_done: false }; },
    onProjectPondered: async (a) => { marked.push(a); },
  }));
  assert.equal(r.acted, true);
  assert.equal(r.mode, 'project');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'I sketch the gear train');
  assert.deepEqual(calls[0][2], { project });
  assert.equal(calls[0][1].weight, FREE_TIME_PROJECT_WEIGHT);
  assert.deepEqual(marked, [{ project, result: { project_done: false } }]);
});

test('with no interests but a project waiting, pondering still has something to do', async () => {
  const r = await runOneTick(tickBase({ getInterests: async () => [], getProjects: async () => [project] }));
  assert.equal(r.acted, true);
  assert.equal(r.mode, 'project');
});

test('an interest can still win, and then nothing is marked', async () => {
  let marked = 0;
  const r = await runOneTick(tickBase({
    getInterests: async () => [{ id: 'i1', label: 'tea rituals', weight: 5 }],
    getProjects: async () => [project],
    rng: () => 0.01,
    onProjectPondered: async () => { marked += 1; },
  }));
  assert.equal(r.mode, 'pondering');
  assert.equal(marked, 0);
});

test('unwired, the loop behaves as before', async () => {
  const r = await runOneTick(tickBase({ getInterests: async () => [] }));
  assert.deepEqual([r.acted, r.reason], [false, 'no_interests']);
});

test('freeTimeProjectsFrom: active free_time intentions not pondered today', () => {
  const list = [
    project,
    { ...project, id: 'today', last_fired_date: '2026-12-05' },
    { ...project, id: 'yesterday', last_fired_date: '2026-12-04' },
    { ...project, id: 'done', status: 'done' },
    { ...project, id: 'other', trigger: { kind: 'none' } },
  ];
  assert.deepEqual(freeTimeProjectsFrom(list, '2026-12-05').map(p => p.id), ['sketch-the-gear-train-k4', 'yesterday']);
});

// ── The sitting ─────────────────────────────────────────────────────

test('a project ponder knows it is a project and can say it is finished', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-project-'));
  try {
    let prompt = '';
    const r = await ponderOnce({
      topic: project.what, provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      grounding: { memories: [], recent: [], project: { what: project.what, why: project.why } },
      callLLM: async ({ prompt: p }) => { prompt = p; return JSON.stringify({ title: 't', content: 'c', project_done: true }); },
    });
    assert.match(prompt, /This is one of my own projects, something I set out to do for myself — to see if it fits\./);
    assert.match(prompt, /"project_done": false/);
    assert.equal(r.project_done, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only a literal true finishes a project', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-project-'));
  try {
    const r = await ponderOnce({
      topic: project.what, provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      grounding: { memories: [], recent: [], project: { what: project.what } },
      callLLM: async () => JSON.stringify({ title: 't', content: 'c', project_done: 'yes' }),
    });
    assert.equal(r.project_done, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a plan from a thread that keeps coming back now defaults to free time', () => {
  const plan = planIntentionFrom({ what: 'I sketch the gear train' }, { id: 'copper-sundial-k2', label: 'copper sundial project' });
  assert.deepEqual(plan.trigger, { kind: 'free_time' });
  assert.equal(describeIntentionTrigger({ kind: 'free_time' }), 'in my free time');
});

// ── Noticing's aging input ──────────────────────────────────────────

test('aging: none and next-contact as before; a project only when pondering has not picked it up', () => {
  const now = Date.parse('2026-12-20T12:00:00');
  const old = '2026-12-01T09:00:00';
  const list = [
    { id: 'none-old', trigger: { kind: 'none' }, created_at: old },
    { id: 'none-new', trigger: { kind: 'none' }, created_at: '2026-12-19T09:00:00' },
    { id: 'next-old', trigger: { kind: 'on_next_contact' }, created_at: old },
    { id: 'proj-pondered', trigger: { kind: 'free_time' }, created_at: old, last_fired_date: '2026-12-18' },
    { id: 'proj-left', trigger: { kind: 'free_time' }, created_at: old, last_fired_date: '2026-12-10' },
    { id: 'proj-never', trigger: { kind: 'free_time' }, created_at: old },
    { id: 'timed', trigger: { kind: 'at' }, created_at: old },
  ];
  assert.deepEqual(agingUntriggered(list, now).map(i => i.id), ['none-old', 'next-old', 'proj-left', 'proj-never']);
  assert.equal(AGING_INTENT_MS, 5 * 24 * 60 * 60_000);
});
