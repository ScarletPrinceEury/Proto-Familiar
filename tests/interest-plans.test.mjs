// Interests build up, and can become plans (D2 step 4, docs/known-issues-fix-plans.md).
//
// 460 of 503 of my curiosities were named exactly once (the same pull came back
// in new words, and Unruh matches an interest by its exact label), and none of
// my intentions ever referred to an interest. These tests pin the matcher (with
// pairs shaped like real history, including two that must NOT merge), the plan offer,
// and — through the real ponderOnce — the prompt sections and the return of the
// intentions a ponder writes (missing since 0.8.65, so no reflection
// commitment was ever stored).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  contentWords, matchInterestLabel, closestPulls, isOwnInterest, planOfferFor, planIntentionFrom,
  KEEPS_COMING_BACK_WEIGHT,
} from '../src/pondering/interest-plans.js';
import { ponderOnce } from '../src/pondering/pondering.js';

const own = (label, weight = 1, id = `int-${label.replace(/\W+/g, '-')}`) =>
  ({ id, label, weight, payload: { source: 'pondering' } });

// ── The matcher ─────────────────────────────────────────────────────

test('contentWords drops filler and plural -s, keeps -ss words whole', () => {
  assert.deepEqual([...contentWords('Lanterns vs. the maps')].sort(), ['lantern', 'map']);
  assert.deepEqual([...contentWords('winter cracking in glass')].sort(), ['cracking', 'glass', 'winter']);
});

test('a rewording of an existing thread lands on that thread', () => {
  const existing = ['lanterns imitating maps', 'river clocks', 'copper tide dial'];
  assert.equal(matchInterestLabel('lantern vs map', existing), 'lanterns imitating maps');
  assert.equal(matchInterestLabel('river clocks as patience', existing), 'river clocks');
  assert.equal(matchInterestLabel('tide dial', existing), 'copper tide dial');
  assert.equal(matchInterestLabel('River Clocks', existing), 'river clocks', 'same words, any case');
});

test('two different ideas that share a word or two stay separate', () => {
  // Shaped like the two that merged at a 50% share when replaying real history.
  assert.equal(matchInterestLabel('tea as ritual, not habit', ['tea as habit, not taste']), null);
  assert.equal(matchInterestLabel('sound without echo', ['sound without source']), null);
  assert.equal(matchInterestLabel('lantern and promise', ['lanterns imitating maps']), null);
  assert.equal(matchInterestLabel('copper', ['copper tide dial']), null, 'one shared word is never enough');
});

test('the best match wins; a tie goes to the heavier thread', () => {
  assert.equal(
    matchInterestLabel('river clocks', [{ label: 'river clocks waiting', weight: 5 }, { label: 'clocks, river', weight: 0.1 }]),
    'clocks, river', 'the same words (any order) beat a near match, even a heavier one',
  );
  assert.equal(
    matchInterestLabel('folded paper waiting', [{ label: 'folded paper', weight: 0.3 }, { label: 'paper folded', weight: 1.2 }]),
    'paper folded',
  );
});

// ── Close threads and the plan offer ────────────────────────────────

test('closestPulls: my own threads that share a word with the topic, most shared first', () => {
  const interests = [
    own('copper tide dial', 0.4), own('copper sundial project', 1.2), own('tea rituals', 2),
    { id: 'theirs', label: 'copper band night', weight: 3, payload: { source: 'chat' } },
    own('copper sundial', 0.1),
  ];
  assert.deepEqual(closestPulls('copper sundial', interests), ['copper sundial project', 'copper tide dial']);
});

test('isOwnInterest: pondering and my own tool count; my human\'s chat topics don\'t', () => {
  assert.equal(isOwnInterest({ payload: { source: 'pondering' } }), true);
  assert.equal(isOwnInterest({ payload: { source: 'familiar_tool' } }), true);
  assert.equal(isOwnInterest({ payload: { source: 'chat' } }), false);
  assert.equal(isOwnInterest({}), false);
});

test('planOfferFor: my own pull that keeps coming back, with no plan linked yet', () => {
  const pull = own('copper sundial project', KEEPS_COMING_BACK_WEIGHT, 'copper-sundial-k2');
  assert.deepEqual(planOfferFor(pull, []), { id: 'copper-sundial-k2', label: 'copper sundial project' });
  assert.equal(planOfferFor({ ...pull, weight: 1.0 }, []), null, 'named once lately is not coming back');
  assert.equal(planOfferFor({ ...pull, payload: { source: 'chat' } }, []), null, 'my human\'s topic, not my pull');
  assert.equal(planOfferFor(pull, [{ status: 'active', refs: ['copper-sundial-k2'] }]), null, 'one plan at a time');
  assert.deepEqual(planOfferFor(pull, [{ status: 'done', refs: ['copper-sundial-k2'] }]), { id: 'copper-sundial-k2', label: 'copper sundial project' }, 'a finished plan leaves room for the next');
});

test('planIntentionFrom: linked to the interest by id in code, my words kept', () => {
  const offer = { id: 'copper-sundial-k2', label: 'copper sundial project' };
  assert.deepEqual(planIntentionFrom({ what: 'I sketch the gear train', refs: ['copper-sundial-k2', 'm-1'] }, offer), {
    what: 'I sketch the gear train',
    why: 'it keeps coming back to me (copper sundial project)',
    refs: ['copper-sundial-k2', 'm-1'],
    trigger: { kind: 'free_time' },
    source: 'pondering',
  });
  assert.equal(planIntentionFrom({ what: '  ' }, offer), null);
  assert.equal(planIntentionFrom(undefined, offer), null);
});

// ── Through the real ponderOnce ─────────────────────────────────────

const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-plans-'));
  return { dir, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
};

test('a ponder offered a plan says so, lists close threads, and returns the plan it wrote', async () => {
  const { dir, cleanup } = tempDir();
  try {
    let prompt = '';
    const r = await ponderOnce({
      topic: 'copper sundial project', provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      grounding: {
        memories: [], recent: [],
        knownPulls: ['copper tide dial', 'running-in of copper gears'],
        planOffer: { id: 'copper-sundial-k2', label: 'copper sundial project' },
      },
      callLLM: async ({ prompt: p }) => {
        prompt = p;
        return JSON.stringify({ title: 't', content: 'c', intentions: [{ what: 'I sketch the gear train', why: 'to see if it fits' }] });
      },
    });
    assert.match(prompt, /Threads of my own I'm already following that sound close to this:\n  - copper tide dial\n  - running-in of copper gears/);
    assert.match(prompt, /This one keeps coming back to me/);
    assert.match(prompt, /"intentions": \[\{ "what"/);
    assert.deepEqual(r.intentions, [{ what: 'I sketch the gear train', why: 'to see if it fits' }]);
  } finally { cleanup(); }
});

test('an ordinary ponder has no plan offer and no intentions in its shape', async () => {
  const { dir, cleanup } = tempDir();
  try {
    let prompt = '';
    await ponderOnce({
      topic: 'tea', provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      grounding: { memories: [], recent: [] },
      callLLM: async ({ prompt: p }) => { prompt = p; return JSON.stringify({ title: 't', content: 'c' }); },
    });
    assert.doesNotMatch(prompt, /keeps coming back/);
    assert.doesNotMatch(prompt, /"intentions"/);
  } finally { cleanup(); }
});

test('a reflection\'s commitments come back out of ponderOnce (stored by the server since 0.14.132)', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const r = await ponderOnce({
      topic: { mode: 'reflection', outcomes: [], existingNotes: '' }, provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      callLLM: async () => JSON.stringify({
        title: 't', content: 'c',
        intentions: [{ what: 'every morning I widen the lead times', trigger: { kind: 'phase', phase: 'morning', recurring: true } }],
      }),
    });
    assert.equal(r.mode, 'reflection');
    assert.deepEqual(r.intentions.map(i => i.what), ['every morning I widen the lead times']);
  } finally { cleanup(); }
});
