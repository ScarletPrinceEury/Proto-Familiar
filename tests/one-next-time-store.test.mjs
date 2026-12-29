// One store for "next time" (D2 step 2, docs/known-issues-fix-plans.md).
//
// Pondering's tells to my human used to live in the Ponderings tome, beside my
// Unruh next-contact intentions: two lists for one job. Now a tell is kept as a
// 'said' next-contact intention, unsaid tells in the tome move over once, and
// warm reach-out and noticing read the same items. These tests run the real
// ponderOnce and the real move with only the Unruh write stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ponderOnce, storeTellAsIntention } from '../src/pondering/pondering.js';
import { moveTellsToIntentions, getUnactedIntents } from '../src/memory/recent-ponderings.js';
import { pendingTellsFrom, BACKGROUND_SOURCES } from '../src/schedule/next-contact.js';

const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-next-time-'));
  return { dir, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
};
const llm = (wants) => async () => JSON.stringify({ title: 't', content: 'c', wants_to_save: wants });

// ── A tell is kept as a 'said' next-contact intention ────────────────

test('a tell from pondering goes to Unruh as a said next-contact intention, not the tome', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const sets = [];
    const set = async (args) => { sets.push(args); return { ok: true, id: `tell-${sets.length}` }; };
    const r = await ponderOnce({
      topic: 'how the interview prep went', provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      callLLM: llm([
        { kind: 'tell', summary: 'ask how the interview went' },
        { kind: 'memory', summary: 'they prep best the night before' },
      ]),
      storeTell: (a) => storeTellAsIntention({ ...a, set }),
    });
    assert.equal(sets.length, 1);
    assert.deepEqual(sets[0], {
      what: 'ask how the interview went',
      why: 'it came up while I was thinking about how the interview prep went',
      // The thread it came from, so a later tell on it joins this one (0.14.164).
      refs: ['thread:how the interview prep went'],
      trigger: { kind: 'on_next_contact' },
      closes: 'said',
      source: 'pondering',
    });
    assert.deepEqual(r.tells_kept.map(t => t.intentionId), ['tell-1']);
    // The tome keeps only the filing intent; the tell isn't in two places.
    assert.deepEqual(r.wants_to_save.map(w => w.kind), ['memory']);
    assert.deepEqual((await getUnactedIntents({ tomesDir: dir })).map(i => i.kind), ['memory']);
  } finally { cleanup(); }
});

test('if Unruh can\'t take a tell, it stays in the tome instead of being lost', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const r = await ponderOnce({
      topic: 't', provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      callLLM: llm([{ kind: 'tell', summary: 'ask how the interview went' }]),
      storeTell: async () => ({ ok: false, error: 'unruh not connected' }),
    });
    assert.deepEqual(r.tells_kept, []);
    const pending = await getUnactedIntents({ tomesDir: dir });
    assert.deepEqual(pending.map(i => [i.kind, i.summary]), [['tell', 'ask how the interview went']]);
  } finally { cleanup(); }
});

test('without a store (scripts, tests) tells stay in the tome as before', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const r = await ponderOnce({
      topic: 't', provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      callLLM: llm([{ kind: 'tell', summary: 'ask how the interview went' }]),
    });
    assert.deepEqual(r.wants_to_save.map(w => w.kind), ['tell']);
  } finally { cleanup(); }
});

// ── Unsaid tells in the tome move over once ──────────────────────────

test('unsaid ward tells move to Unruh once; spent and villager ones stay; a second run moves nothing', async () => {
  const { dir, cleanup } = tempDir();
  try {
    // Seed the tome the old way (no store): one ward tell, one filing intent.
    const seeded = await ponderOnce({
      topic: 'the trip', provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      callLLM: llm([
        { kind: 'tell', summary: 'ask how the trip went' },
        { kind: 'tell', summary: 'say the photos made me smile' },
        { kind: 'tome', summary: 'file the packing list' },
      ]),
    });
    // Make the second tell spent (already shown once), and add a villager tell.
    const tome = JSON.parse(await fsp.readFile(seeded.tomeFile, 'utf8'));
    const wants = tome.entries[seeded.uid].wants_to_save;
    wants[1].surfaced_at = new Date().toISOString();
    wants.push({ kind: 'tell', summary: 'ask Sam about the band', recipient: 'v-sam', acted_on: false });
    await fsp.writeFile(seeded.tomeFile, JSON.stringify(tome), 'utf8');

    const stored = [];
    const storeTell = async (a) => { stored.push(a); return { ok: true, id: 'ask-trip-x1' }; };
    const first = await moveTellsToIntentions({ tomesDir: dir, storeTell, listIntentions: async () => ({ intentions: [] }) });
    assert.deepEqual(first, { ok: true, moved: 1, failed: 0 });
    assert.deepEqual(stored, [{ summary: 'ask how the trip went', about: 'the trip' }]);

    const after = JSON.parse(await fsp.readFile(seeded.tomeFile, 'utf8')).entries[seeded.uid].wants_to_save;
    assert.equal(after[0].acted_on, true);
    assert.equal(after[0].disposition, 'moved-to-intentions');
    assert.equal(after[0].moved_to, 'ask-trip-x1');
    assert.equal(after[1].acted_on, false, 'a spent tell is not moved');
    assert.equal(after[2].acted_on, false, 'the filing intent stays');
    assert.equal(after[3].acted_on, false, 'a villager tell stays in its own lane');

    const second = await moveTellsToIntentions({ tomesDir: dir, storeTell, listIntentions: async () => ({ intentions: [] }) });
    assert.deepEqual(second, { ok: true, moved: 0, failed: 0 });
    assert.equal(stored.length, 1);
  } finally { cleanup(); }
});

test('a tell already held as an intention (a crash between storing and marking) is only marked', async () => {
  const { dir, cleanup } = tempDir();
  try {
    await ponderOnce({
      topic: 't', provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      callLLM: llm([{ kind: 'tell', summary: 'Ask how the  trip went' }]),
    });
    let stores = 0;
    const r = await moveTellsToIntentions({
      tomesDir: dir,
      storeTell: async () => { stores += 1; return { ok: true, id: 'x' }; },
      listIntentions: async () => ({ intentions: [{ id: 'ask-trip-x1', what: 'ask how the trip went', source: 'pondering', trigger: { kind: 'on_next_contact' } }] }),
    });
    assert.equal(stores, 0);
    assert.deepEqual(r, { ok: true, moved: 1, failed: 0 });
  } finally { cleanup(); }
});

test('a tell Unruh can\'t take stays put and is counted as failed', async () => {
  const { dir, cleanup } = tempDir();
  try {
    await ponderOnce({
      topic: 't', provider: 'p', apiKey: 'k', model: 'm', tomesDir: dir,
      callLLM: llm([{ kind: 'tell', summary: 'ask how the trip went' }]),
    });
    const r = await moveTellsToIntentions({ tomesDir: dir, storeTell: async () => ({ ok: false }), listIntentions: async () => ({ intentions: [] }) });
    assert.deepEqual(r, { ok: true, moved: 0, failed: 1 });
    assert.equal((await getUnactedIntents({ tomesDir: dir })).length, 1);
  } finally { cleanup(); }
});

// ── Everyone reads the same pending tells ────────────────────────────

test('pendingTellsFrom: unsaid quiet-moment said ones only, oldest first', () => {
  const base = { status: 'active', trigger: { kind: 'on_next_contact' }, closes: 'said', source: 'pondering' };
  const list = [
    { ...base, id: 'b', what: 'second', created_at: '2026-12-05T10:00:00' },
    { ...base, id: 'a', what: 'first', created_at: '2026-12-04T10:00:00' },
    { ...base, id: 'shown', what: 'came up, not said', created_at: '2026-12-05T11:00:00', surfaced_at: '2026-12-05T11:00:00' },
    { ...base, id: 'chat', what: 'x', source: 'chat' },
    { ...base, id: 'work', what: 'x', closes: 'done' },
    { ...base, id: 'timed', what: 'x', trigger: { kind: 'at' } },
    { ...base, id: 'done', what: 'x', status: 'done' },
    { ...base, id: 'fired', what: 'x', last_fired_date: '2026-12-05' },
  ];
  assert.deepEqual(pendingTellsFrom(list).map(t => t.id), ['a', 'b', 'shown'], 'shown is not said (0.14.170)');
  assert.deepEqual(BACKGROUND_SOURCES, ['pondering', 'reflection', 'noticing']);
});
