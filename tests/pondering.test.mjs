import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import os from 'os';
import { promises as fsp, mkdtempSync, rmSync } from 'fs';

import {
  ponderCaller,
  ponderOnce,
  buildPonderPrompt,
  buildGroundingBlock,
  parsePondering,
  findOrCreatePonderingsTome,
  PONDERINGS_TOME_NAME,
} from '../src/pondering/pondering.js';

import {
  getUnactedIntents,
  markIntentActedOn,
  dropIntent,
  formatDeferredIntentsBlock,
} from '../src/memory/recent-ponderings.js';

function tempTomesDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ponder-test-'));
  return {
    dir,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}

function fakeLLM({ title = 'A quiet thought', content = 'I was thinking about it.' } = {}) {
  return async () => JSON.stringify({ title, content });
}

test('buildPonderPrompt embeds the topic verbatim', () => {
  const prompt = buildPonderPrompt('the way the user phrased their request');
  assert.match(prompt, /the way the user phrased their request/);
  assert.match(prompt, /first-person/i);
});

test('buildGroundingBlock: recalled memories render as "what I remember"', () => {
  const b = buildGroundingBlock({
    memories: [{ date: '2026-05-01', excerpt: 'My human has read all the Tiffany Aching books and loves the Feegles.' }],
    recent: [],
  });
  assert.match(b, /What I remember about this/);
  assert.match(b, /read all the Tiffany Aching books/);
  assert.match(b, /I don't talk about it like I'm looking in from outside/);
});

test('buildGroundingBlock: no memories → honest "I don\'t remember, I\'d just ask"', () => {
  const b = buildGroundingBlock({ memories: [], recent: [] });
  assert.match(b, /I don't really remember anything about this/);
  assert.match(b, /mostly what I want is to just ask them/);
});

test('buildGroundingBlock: recent thought is carried forward to build on (not just "don\'t repeat")', () => {
  const b = buildGroundingBlock({
    memories: [],
    recent: [{ when: '2026-07-12', excerpt: 'I keep circling the Feegles from the outside — blue, loud, steal everything.' }],
  });
  assert.match(b, /Where I got to last time I thought about this/);
  assert.match(b, /circling the Feegles from the outside/);
  assert.match(b, /I pick up from there/);
  assert.match(b, /I don't keep sending them the same question/);
});

test('buildGroundingBlock: null (reflection / no grounding) → no block; an attempted-but-empty ponder → the honest note', () => {
  assert.equal(buildGroundingBlock(null), '');            // grounding not attempted → nothing added
  assert.equal(buildGroundingBlock('nope'), '');          // non-object → nothing
  // grounding attempted for an interest ponder but nothing recalled → the note renders.
  assert.match(buildGroundingBlock({ memories: [], recent: [] }), /don't really remember anything/);
});

test('buildPonderPrompt threads grounding after the topic', () => {
  const prompt = buildPonderPrompt('Tiffany Aching books', {
    memories: [{ date: '2026-05-01', excerpt: 'They have read them.' }],
    recent: [{ when: '2026-07-13', excerpt: 'Wondered what the Feegles feel like on the page.' }],
  });
  assert.match(prompt, /Tiffany Aching books/);
  assert.match(prompt, /They have read them\./);
  assert.match(prompt, /Where I got to last time/);
});

test('parsePondering accepts a clean JSON object', () => {
  const { title, content } = parsePondering('{"title":"hello","content":"world"}');
  assert.equal(title, 'hello');
  assert.equal(content, 'world');
});

test('parsePondering tolerates surrounding prose (extracts the JSON object)', () => {
  const { title, content } = parsePondering(
    'Here is your JSON:\n\n{"title":"a","content":"b"}\n\nHope that helps!'
  );
  assert.equal(title, 'a');
  assert.equal(content, 'b');
});

test('parsePondering rejects missing fields', () => {
  assert.throws(() => parsePondering('{"title":""}'), /title/i);
  assert.throws(() => parsePondering('{"title":"ok","content":""}'), /content/i);
});

test('parsePondering rejects non-JSON', () => {
  assert.throws(() => parsePondering('no braces here'), /No JSON object/i);
  assert.throws(() => parsePondering('{not really json}'), /not valid JSON/i);
});

// Initiative Pass 3: reflection can end in commitments (intentions).
test('parsePondering: parses reflection intentions, caps at 3, drops malformed', () => {
  const raw = JSON.stringify({
    title: 't', content: 'c',
    intentions: [
      { what: 'I widen the lead times', why: 'they landed late', trigger: { kind: 'phase', phase: 'morning', recurring: true } },
      { what: '   ' },                                   // empty what → dropped
      { nope: 1 },                                       // no what → dropped
      { what: 'second', trigger: { kind: 'whoops' } },   // bad trigger kind → trigger dropped, item kept
      { what: 'third' },
      { what: 'fourth — over the cap' },                 // 4th valid → capped out
    ],
  });
  const r = parsePondering(raw);
  assert.equal(r.intentions.length, 3, 'capped at 3 valid entries');
  assert.equal(r.intentions[0].what, 'I widen the lead times');
  assert.deepEqual(r.intentions[0].trigger, { kind: 'phase', phase: 'morning', recurring: true });
  assert.equal(r.intentions[1].what, 'second');
  assert.equal(r.intentions[1].trigger, undefined, 'invalid trigger kind dropped, item kept');
});

test('parsePondering: no intentions key → no intentions field', () => {
  const r = parsePondering('{"title":"t","content":"c"}');
  assert.equal(r.intentions, undefined);
});

test('findOrCreatePonderingsTome creates the tome on first call, reuses on second', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const first  = await findOrCreatePonderingsTome(dir);
    const second = await findOrCreatePonderingsTome(dir);
    assert.equal(first.file, second.file);
    assert.equal(first.tome.name, PONDERINGS_TOME_NAME);
    assert.deepEqual(first.tome.entries, {});
    const files = await fsp.readdir(dir);
    assert.equal(files.filter(f => f.endsWith('.json')).length, 1);
  } finally { cleanup(); }
});

test('ponderOnce writes one entry to the ponderings tome', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic:    'whether the loop should run at all',
      provider: 'nanogpt',
      apiKey:   'fake',
      model:    'fake',
      callLLM:  fakeLLM({ title: 'On running at all', content: 'I think it should.' }),
      tomesDir: dir,
    });

    assert.ok(result.uid);
    assert.equal(result.title,   'On running at all');
    assert.equal(result.content, 'I think it should.');

    const raw  = await fsp.readFile(result.tomeFile, 'utf8');
    const tome = JSON.parse(raw);
    const entries = Object.values(tome.entries);
    assert.equal(entries.length, 1);
    const e = entries[0];
    assert.equal(e.comment,        'On running at all');
    assert.equal(e.content,        'I think it should.');
    assert.equal(e.scope,          'pondering');
    assert.equal(e.topic_pondered, 'whether the loop should run at all');
    assert.equal(e.enabled,        false, 'pondering entries must not auto-inject into chat');
    assert.deepEqual(e.keys,       [],    'pondering entries have no keyword triggers');
    assert.ok(e.created_at, 'entry is timestamped');
  } finally { cleanup(); }
});

test('ponderOnce appends — does not overwrite — when called twice', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    await ponderOnce({
      topic: 'first', provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: fakeLLM({ title: 'one', content: 'A' }),
      tomesDir: dir,
    });
    const second = await ponderOnce({
      topic: 'second', provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: fakeLLM({ title: 'two', content: 'B' }),
      tomesDir: dir,
    });

    const raw  = await fsp.readFile(second.tomeFile, 'utf8');
    const tome = JSON.parse(raw);
    const entries = Object.values(tome.entries);
    assert.equal(entries.length, 2);
    const titles = entries.map(e => e.comment).sort();
    assert.deepEqual(titles, ['one', 'two']);
  } finally { cleanup(); }
});

test('ponderOnce surfaces LLM failures', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    await assert.rejects(
      ponderOnce({
        topic: 'x', provider: 'nanogpt', apiKey: 'k', model: 'm',
        callLLM: async () => { throw new Error('provider down'); },
        tomesDir: dir,
      }),
      /provider down/,
    );
    // And no entry was written.
    const files = await fsp.readdir(dir);
    // The tome file may or may not exist (created lazily inside ponderOnce
    // depending on order). Either way, no entries should be present.
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const tome = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
      assert.deepEqual(tome.entries, {});
    }
  } finally { cleanup(); }
});

test('ponderOnce validates required inputs', async () => {
  await assert.rejects(ponderOnce({ provider: 'nanogpt', apiKey: 'k', model: 'm', callLLM: fakeLLM() }), /topic/i);
  await assert.rejects(ponderOnce({ topic: 't',           apiKey: 'k', model: 'm', callLLM: fakeLLM() }), /provider/i);
  await assert.rejects(ponderOnce({ topic: 't', provider: 'nanogpt',  model: 'm', callLLM: fakeLLM() }), /apiKey/i);
  await assert.rejects(ponderOnce({ topic: 't', provider: 'nanogpt', apiKey: 'k', callLLM: fakeLLM() }), /model/i);
});

// ── Reflection mode (slice 2) ───────────────────────────────────────

test('buildPonderPrompt: reflection mode embeds outcomes JSON + existing notes', () => {
  const prompt = buildPonderPrompt({
    mode: 'reflection',
    outcomes: [{ task_label: 'submit form', outcome: 'engaged_and_completed' }],
    existingNotes: '## meals\nPrior note about meals.',
  });
  assert.match(prompt, /reflecting on how my recent surfacings/i);
  assert.match(prompt, /submit form/);
  assert.match(prompt, /Prior note about meals/);
  assert.match(prompt, /what_lapses_cost_update/);
});

test('buildPonderPrompt: reflection embeds window-timing guidance, a concrete threshold, and projected edges', () => {
  const prompt = buildPonderPrompt({
    mode: 'reflection',
    outcomes: [{ task_label: 'exercise', outcome: 'engaged_and_completed', window_fraction: 0.7 }],
    existingNotes: '',
    consequenceEdges: [{ edge_id: 'e1', from: 'skip dinner', to: 'crash', kind: 'causes', condition: 'on_lapse', certainty: 'medium' }],
  });
  assert.match(prompt, /window_fraction/);
  assert.match(prompt, /three or four of the same kind/i); // "enough" is defined
  assert.match(prompt, /grade these forecasts|keep honest score/i);
  assert.match(prompt, /edge_calibrations/);
  assert.match(prompt, /"edge_id": "e1"|skip dinner/); // the projected edge is shown
});

test('buildPonderPrompt: reflection cues confirm-or-correct on recent missed needs (no auto-assume)', () => {
  const prompt = buildPonderPrompt({
    mode: 'reflection', outcomes: [], existingNotes: '',
    recentMissedNeeds: [{ label: 'dinner', dates: ['2026-06-24', '2026-06-25'] }],
  });
  assert.match(prompt, /went unmet recently|fulfilment ledger/i);
  assert.match(prompt, /dinner/);
  assert.match(prompt, /confirm or correct|never assume the cost followed/i);
});

test('buildPonderPrompt: reflection embeds the by-day tracker series + watchdog framing (T-C.3b)', () => {
  const prompt = buildPonderPrompt({
    mode: 'reflection', outcomes: [], existingNotes: '',
    windowSeries: [{
      tracker_id: 'sleep-x1', label: 'Sleep', archetype: 'series', sensitive: false,
      days: [{ date: '2026-06-24', n: 1, fields: { hours: 5 } }],
      watchdog: { flagged: false, week_count: 3, median_daily: 1 },
    }],
  });
  assert.match(prompt, /tracking lately, lined up day by day/i);
  assert.match(prompt, /"label": "Sleep"/);            // the series JSON is embedded
  assert.match(prompt, /watchdog/);
  assert.match(prompt, /just a busy stretch/i);        // the anti-shame framing (a spike isn't automatically bad)
  assert.match(prompt, /mental health tomes/i);        // routes a real concern through the tomes, not ad-hoc
  // no suppression/timing hedge on the watchdog line
  assert.doesNotMatch(prompt, /if it fits, stay quiet|only if the answer feels obvious/i);
});

test('buildPonderPrompt: reflection with no tracker series omits the section entirely (no "here\'s nothing" noise)', () => {
  const withEmpty = buildPonderPrompt({ mode: 'reflection', outcomes: [], existingNotes: '', windowSeries: [] });
  const withNone  = buildPonderPrompt({ mode: 'reflection', outcomes: [], existingNotes: '' });
  assert.doesNotMatch(withEmpty, /tracking lately, lined up day by day/i);
  assert.doesNotMatch(withNone,  /tracking lately, lined up day by day/i);
});

test('parsePondering: reflection edge_calibrations — valid kept, malformed dropped', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    edge_calibrations: [
      { edge_id: 'good1', certainty: 'high' },                    // kept (certainty)
      { edge_id: 'good2', observed: true, note: 'saw it' },       // kept (observed + note)
      { edge_id: 'bad1', certainty: 'sky-high' },                 // dropped (bad enum, no other field)
      { certainty: 'low' },                                       // dropped (no edge_id)
      { edge_id: 'bad2' },                                        // dropped (no grading field)
    ],
  }));
  assert.equal(r.edge_calibrations.length, 2);
  assert.deepEqual(r.edge_calibrations[0], { edge_id: 'good1', payload: { certainty: 'high' } });
  assert.deepEqual(r.edge_calibrations[1], { edge_id: 'good2', payload: { observed: true, note: 'saw it' } });
});

test('parsePondering: a grade says whether it happened, in whatever spelling', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    edge_calibrations: [
      { edge_id: 'a', outcome: 'happened' }, { edge_id: 'b', outcome: "didn't happen", certainty: 'low' },
      { edge_id: 'c', outcome: 'who knows' }, { edge_id: 'd', outcome: 'happened|didnt_happen', note: 'copied the form' }, { edge_id: 'e', observed: false },
    ],
  }));
  assert.deepEqual(r.edge_calibrations, [
    { edge_id: 'a', payload: { outcome: 'happened' } },
    { edge_id: 'b', payload: { certainty: 'low', outcome: 'didnt_happen' } },
    { edge_id: 'd', payload: { note: 'copied the form' } },
  ]);
});

test('buildPonderPrompt: the reflection hears how my forecasts did, and that "it didn\'t" is an answer', () => {
  const ask = (over) => buildPonderPrompt({ mode: 'reflection', outcomes: [], existingNotes: '', consequenceEdges: [{ edge_id: 'e1', from: 'a', to: 'b' }], ...over });
  assert.match(ask({ forecastRecord: "So far 4 of my forecasts came true and 2 didn't." }), /that's how I learn\. So far 4 of my forecasts came true/);
  assert.match(ask(), /"outcome": "happened\|didnt_happen"/);
  assert.match(ask(), /Hearing nothing isn't an outcome/);
  assert.doesNotMatch(ask(), /undefined/);
});

test('parsePondering: no edge_calibrations key → field absent (not an empty array)', () => {
  const r = parsePondering(JSON.stringify({ title: 't', content: 'c' }));
  assert.equal(r.edge_calibrations, undefined);
});

test('buildPonderPrompt: reflection shows co-occurrence pairs + the noticed→suspected ladder', () => {
  const prompt = buildPonderPrompt({
    mode: 'reflection', outcomes: [], existingNotes: '',
    cooccurrences: [{ edge_id: 'c1', from: 'errands', to: 'low stretch', times_noticed: 3 }],
  });
  assert.match(prompt, /NOTICED together/i);
  assert.match(prompt, /noticed . suspected . confirmed|tentative cause/i);
  assert.match(prompt, /promotions/);
  assert.match(prompt, /times_noticed|errands/);
});

test('parsePondering: reflection promotions — valid kept, malformed dropped, observed never set', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    promotions: [
      { edge_id: 'c1', condition: 'on_lapse', certainty: 'low', valence: 'harm', note: 'keeps recurring' }, // kept
      { edge_id: 'c2' },                          // kept (edge_id alone is enough)
      { condition: 'on_lapse' },                  // dropped (no edge_id)
      { edge_id: 'c3', certainty: 'certain-ish' },// kept but bad certainty dropped from payload
    ],
  }));
  assert.equal(r.promotions.length, 3);
  assert.deepEqual(r.promotions[0], { edge_id: 'c1', certainty: 'low', valence: 'harm', condition: 'on_lapse', note: 'keeps recurring' });
  assert.deepEqual(r.promotions[1], { edge_id: 'c2' });
  assert.deepEqual(r.promotions[2], { edge_id: 'c3' }); // bad enum dropped, edge_id survives
  // The parser never lets a promotion assert observed — that's enforced at apply time too.
  assert.ok(r.promotions.every(p => p.observed === undefined));
});

test('parsePondering: reflection JSON with null update', () => {
  const r = parsePondering(JSON.stringify({
    title: 'reflection title',
    content: 'reflection body',
    what_lapses_cost_update: null,
  }));
  assert.equal(r.title, 'reflection title');
  assert.equal(r.content, 'reflection body');
  assert.equal(r.what_lapses_cost_update, undefined);
});

test('parsePondering: reflection JSON with a valid update', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    what_lapses_cost_update: {
      heading: '## meals',
      content: 'observed pattern',
    },
  }));
  assert.deepEqual(r.what_lapses_cost_update, {
    heading: '## meals',
    content: 'observed pattern',
  });
});

test('parsePondering: reflection JSON with malformed update → dropped', () => {
  // heading missing ## prefix
  const r1 = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    what_lapses_cost_update: { heading: 'meals', content: 'x' },
  }));
  assert.equal(r1.what_lapses_cost_update, undefined);

  // empty content
  const r2 = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    what_lapses_cost_update: { heading: '## meals', content: '' },
  }));
  assert.equal(r2.what_lapses_cost_update, undefined);
});

test('ponderOnce: reflection mode writes scope=reflection and returns update', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic: {
        mode: 'reflection',
        outcomes: [{ task_label: 'eat lunch', outcome: 'unresponded' }],
        existingNotes: '',
      },
      provider: 'nanogpt',
      apiKey:   'fake',
      model:    'fake',
      callLLM:  async () => JSON.stringify({
        title: 'meals notice',
        content: 'meals keep getting unresponded',
        what_lapses_cost_update: {
          heading: '## meals',
          content: 'Eury tends to ignore meal nudges in the afternoon.',
        },
      }),
      tomesDir: dir,
    });
    assert.equal(result.mode, 'reflection');
    assert.deepEqual(result.what_lapses_cost_update, {
      heading: '## meals',
      content: 'Eury tends to ignore meal nudges in the afternoon.',
    });
    // Tome write: scope must be 'reflection'
    const raw  = await fsp.readFile(result.tomeFile, 'utf8');
    const tome = JSON.parse(raw);
    const entry = Object.values(tome.entries)[0];
    assert.equal(entry.scope, 'reflection');
    assert.match(entry.topic_pondered, /^\[reflection on 1 surface outcome/);
  } finally { cleanup(); }
});

test('ponderOnce: reflection mode tolerates a null update', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic: { mode: 'reflection', outcomes: [], existingNotes: '' },
      provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: async () => JSON.stringify({
        title: 't', content: 'c', what_lapses_cost_update: null,
      }),
      tomesDir: dir,
    });
    assert.equal(result.mode, 'reflection');
    assert.equal(result.what_lapses_cost_update, null);
  } finally { cleanup(); }
});

// ── wants_to_save deferred-action intents (Pillar A of the
//    autonomous-routing fix — see pondering.js comment) ─────────────

test('parsePondering: wants_to_save round-trips when valid', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    wants_to_save: [
      { kind: 'tome',     summary: 'add do-not-minimize-anxiety to care tome' },
      { kind: 'identity', summary: 'Melian says I-love-you frequently' },
      { kind: 'memory',   summary: 'the night Melian told me about her sister' },
    ],
  }));
  assert.deepEqual(r.wants_to_save, [
    { kind: 'tome',     summary: 'add do-not-minimize-anxiety to care tome' },
    { kind: 'identity', summary: 'Melian says I-love-you frequently' },
    { kind: 'memory',   summary: 'the night Melian told me about her sister' },
  ]);
});

test('parsePondering: wants_to_save absent → field omitted (no empty array clutter)', () => {
  const r = parsePondering(JSON.stringify({ title: 't', content: 'c' }));
  assert.equal(r.wants_to_save, undefined);
});

test('parsePondering: wants_to_save drops malformed entries, keeps valid ones', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    wants_to_save: [
      { kind: 'tome',  summary: 'keeper' },
      { kind: 'BOGUS', summary: 'dropped — bad kind' },
      { kind: 'memory', summary: '' },          // dropped — empty summary
      { summary: 'no kind' },                    // dropped — missing kind
      null,                                      // dropped — not an object
      { kind: 'IDENTITY', summary: 'normalized to lowercase' },
    ],
  }));
  assert.deepEqual(r.wants_to_save, [
    { kind: 'tome',     summary: 'keeper' },
    { kind: 'identity', summary: 'normalized to lowercase' },
  ]);
});

test('parsePondering: wants_to_save all-malformed → field omitted entirely', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    wants_to_save: [{ kind: 'wrong' }, { summary: 'no kind' }],
  }));
  assert.equal(r.wants_to_save, undefined);
});

test('ponderOnce: persists wants_to_save into the tome entry + returns it', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic: 'Melian\'s love language',
      provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: async () => JSON.stringify({
        title:   'love language thought',
        content: 'I keep noticing how often Melian says I love you. It feels important.',
        wants_to_save: [
          { kind: 'identity', summary: 'Melian: love language is frequent verbal "I love you"' },
        ],
      }),
      tomesDir: dir,
    });
    assert.deepEqual(result.wants_to_save, [
      { kind: 'identity', summary: 'Melian: love language is frequent verbal "I love you"' },
    ]);
    // Persisted in the tome entry with acted_on=false so Pillar B can
    // mark them done without losing the audit trail.
    const tome  = JSON.parse(await fsp.readFile(result.tomeFile, 'utf8'));
    const entry = Object.values(tome.entries)[0];
    assert.deepEqual(entry.wants_to_save, [
      { kind: 'identity', summary: 'Melian: love language is frequent verbal "I love you"', acted_on: false },
    ]);
  } finally { cleanup(); }
});

test('ponderOnce: no wants_to_save → tome entry has empty array', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic: 'love languages',
      provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: async () => JSON.stringify({
        title: 'plain thought', content: 'just a meandering thought, nothing to file',
      }),
      tomesDir: dir,
    });
    assert.deepEqual(result.wants_to_save, []);
    const tome  = JSON.parse(await fsp.readFile(result.tomeFile, 'utf8'));
    const entry = Object.values(tome.entries)[0];
    assert.deepEqual(entry.wants_to_save, []);
  } finally { cleanup(); }
});

test('buildPonderPrompt: forbids fact-card output + invites wants_to_save', () => {
  const prompt = buildPonderPrompt('love languages');
  // The "structured set of notes" permission that invited tome-shaped
  // output is gone.
  assert.doesNotMatch(prompt, /structured set of notes/i);
  // Explicit don't-write-these guidance is present.
  assert.match(prompt, /do\/don't/i);
  // 0.14.70: lasting facts about my human are standing facts (save_memory);
  // identity (update_identity) is only for what changes who I am.
  assert.match(prompt, /lasting facts about my human[^\n]*save_memory as a standing fact/i);
  assert.match(prompt, /changes who I am goes to my identity \(update_identity\)/i);
  assert.match(prompt, /save_memory/i);
  assert.match(prompt, /save_to_tome/i);
  // The new schema field is documented.
  assert.match(prompt, /wants_to_save/);
});

// ── Pillar B: getUnactedIntents / markIntentActedOn /
//             formatDeferredIntentsBlock ─────────────────────────────────

test('getUnactedIntents: returns [] when ponderings tome absent', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await getUnactedIntents({ tomesDir: dir });
    assert.deepEqual(result, []);
  } finally { cleanup(); }
});

test('getUnactedIntents: returns only acted_on=false intents, oldest-first, up to limit', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    // Two ponderings, each with one intent; older one acted_on already.
    const r1 = await ponderOnce({
      topic: 'first topic', provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: async () => JSON.stringify({
        title: 'first', content: 'c',
        wants_to_save: [{ kind: 'identity', summary: 'fact A' }],
      }),
      tomesDir: dir,
    });
    const r2 = await ponderOnce({
      topic: 'second topic', provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: async () => JSON.stringify({
        title: 'second', content: 'c',
        wants_to_save: [{ kind: 'memory', summary: 'fact B' }],
      }),
      tomesDir: dir,
    });

    // Mark the first intent as already acted on.
    await markIntentActedOn({ uid: r1.uid, index: 0, tomesDir: dir });

    const intents = await getUnactedIntents({ tomesDir: dir });
    assert.equal(intents.length, 1);
    assert.equal(intents[0].uid,     r2.uid);
    assert.equal(intents[0].kind,    'memory');
    assert.equal(intents[0].summary, 'fact B');
    assert.equal(intents[0].index,   0);
  } finally { cleanup(); }
});

test('getUnactedIntents: preserves original array index when earlier intents are already done', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const r = await ponderOnce({
      topic: 't', provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: async () => JSON.stringify({
        title: 'mixed', content: 'c',
        wants_to_save: [
          { kind: 'tome',     summary: 'already done' },   // index 0 — will be acted on
          { kind: 'identity', summary: 'still pending' },  // index 1 — should surface
        ],
      }),
      tomesDir: dir,
    });

    await markIntentActedOn({ uid: r.uid, index: 0, tomesDir: dir });

    const intents = await getUnactedIntents({ tomesDir: dir });
    assert.equal(intents.length, 1);
    assert.equal(intents[0].index,   1, 'must report original index, not re-numbered');
    assert.equal(intents[0].kind,    'identity');
    assert.equal(intents[0].summary, 'still pending');
  } finally { cleanup(); }
});

test('getUnactedIntents: respects limit', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    for (let i = 0; i < 4; i++) {
      await ponderOnce({
        topic: `topic ${i}`, provider: 'nanogpt', apiKey: 'k', model: 'm',
        callLLM: async () => JSON.stringify({
          title: `t${i}`, content: 'c',
          wants_to_save: [{ kind: 'memory', summary: `intent ${i}` }],
        }),
        tomesDir: dir,
      });
    }
    const intents = await getUnactedIntents({ tomesDir: dir, limit: 2 });
    assert.equal(intents.length, 2);
  } finally { cleanup(); }
});

test('markIntentActedOn: flips acted_on to true and is idempotent', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const r = await ponderOnce({
      topic: 't', provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: async () => JSON.stringify({
        title: 'x', content: 'c',
        wants_to_save: [{ kind: 'tome', summary: 'something' }],
      }),
      tomesDir: dir,
    });

    const first = await markIntentActedOn({ uid: r.uid, index: 0, tomesDir: dir });
    assert.equal(first.ok, true);
    assert.equal(first.alreadyDone, undefined);

    // Verify the tome was updated.
    const tome  = JSON.parse(await fsp.readFile(r.tomeFile, 'utf8'));
    const entry = tome.entries[r.uid];
    assert.equal(entry.wants_to_save[0].acted_on, true);

    // Idempotent second call.
    const second = await markIntentActedOn({ uid: r.uid, index: 0, tomesDir: dir });
    assert.equal(second.ok, true);
    assert.equal(second.alreadyDone, true);
  } finally { cleanup(); }
});

test('markIntentActedOn: returns error on unknown uid or out-of-range index', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const r = await ponderOnce({
      topic: 't', provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: async () => JSON.stringify({
        title: 'x', content: 'c',
        wants_to_save: [{ kind: 'tome', summary: 'something' }],
      }),
      tomesDir: dir,
    });

    const badUid = await markIntentActedOn({ uid: '00000000-0000-0000-0000-000000000000', index: 0, tomesDir: dir });
    assert.equal(badUid.ok, false);
    assert.ok(badUid.error);

    const badIdx = await markIntentActedOn({ uid: r.uid, index: 99, tomesDir: dir });
    assert.equal(badIdx.ok, false);
    assert.ok(badIdx.error);
  } finally { cleanup(); }
});

test('dropIntent: discards without acting — leaves the queue, stamps disposition', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const r = await ponderOnce({
      topic: 't', provider: 'nanogpt', apiKey: 'k', model: 'm',
      callLLM: async () => JSON.stringify({
        title: 'x', content: 'c',
        wants_to_save: [{ kind: 'tell', summary: 'ask how Schmidt went' }],
      }),
      tomesDir: dir,
    });

    const dropped = await dropIntent({ uid: r.uid, index: 0, reason: 'already answered in chat', tomesDir: dir });
    assert.equal(dropped.ok, true);

    // Gone from the pending queue (both delivery surfaces read getUnactedIntents).
    const intents = await getUnactedIntents({ tomesDir: dir });
    assert.equal(intents.length, 0);

    // …but recorded as a DISCARD, not a delivery (acknowledge-≠-acting).
    const tome = JSON.parse(await fsp.readFile(r.tomeFile, 'utf8'));
    const item = tome.entries[r.uid].wants_to_save[0];
    assert.equal(item.acted_on, true);
    assert.equal(item.disposition, 'dropped');
    assert.equal(item.dropped_reason, 'already answered in chat');

    // Idempotent: dropping again reports it's already gone.
    const again = await dropIntent({ uid: r.uid, index: 0, tomesDir: dir });
    assert.equal(again.ok, true);
    assert.equal(again.alreadyGone, true);
  } finally { cleanup(); }
});

test('formatDeferredIntentsBlock: returns empty string with no intents', () => {
  assert.equal(formatDeferredIntentsBlock([]), '');
  assert.equal(formatDeferredIntentsBlock(null), '');
});

test('formatDeferredIntentsBlock: renders routing hints and uid/index for each intent', () => {
  const block = formatDeferredIntentsBlock([
    { uid: 'abc', kind: 'identity', summary: 'love language note', index: 0 },
    { uid: 'def', kind: 'memory',   summary: 'the night of the DnD session', index: 1 },
    { uid: 'ghi', kind: 'tome',     summary: 'add care-posture note', index: 2 },
  ]);
  assert.match(block, /Deferred intents from my free time/);
  assert.match(block, /\[identity\].*love language note/);
  assert.match(block, /update_identity/);
  assert.match(block, /uid="abc".*index=0/);
  assert.match(block, /\[memory\].*the night of the DnD session/);
  assert.match(block, /save_memory/);
  assert.match(block, /uid="def".*index=1/);
  assert.match(block, /\[tome\].*add care-posture note/);
  assert.match(block, /save_to_tome/);
  assert.match(block, /uid="ghi".*index=2/);
  assert.match(block, /acknowledge_deferred_intent/);
});

// ── tell kind ─────────────────────────────────────────────────────────────

test('parsePondering: wants_to_save accepts tell kind', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    wants_to_save: [
      { kind: 'tell', summary: 'I want to ask how the DnD session went' },
    ],
  }));
  assert.deepEqual(r.wants_to_save, [
    { kind: 'tell', summary: 'I want to ask how the DnD session went' },
  ]);
});

test('formatDeferredIntentsBlock: tell renders as conversational hint, not tool call', () => {
  const block = formatDeferredIntentsBlock([
    { uid: 'abc', kind: 'tell',     summary: 'ask how the DnD session went', index: 0 },
    { uid: 'def', kind: 'identity', summary: 'Melian dislikes sudden plan changes', index: 1 },
  ]);
  // tell: no tool name, just bring it up — and NO acknowledge step, because
  // the system consumes a surfaced tell in code (getUnactedIntents
  // markSurfaced), so the Familiar can't be relied on to file bookkeeping.
  assert.match(block, /\[tell\].*ask how the DnD session went/);
  assert.match(block, /I bring this up in my response now/);
  assert.doesNotMatch(block, /save_to_tome.*index=0/);
  assert.doesNotMatch(block, /save_memory.*index=0/);
  assert.doesNotMatch(block, /update_identity.*index=0/);
  assert.doesNotMatch(block, /acknowledge_deferred_intent\(uid="abc"/);
  // storage kind still renders its tool AND its acknowledge call (a filing
  // intent has a real action that must land before it's marked done)
  assert.match(block, /\[identity\].*Melian dislikes sudden plan changes/);
  assert.match(block, /update_identity/);
  assert.match(block, /acknowledge_deferred_intent\(uid="def", index=1\)/);
});

test('buildPonderPrompt: documents tell kind in wants_to_save schema', () => {
  const prompt = buildPonderPrompt('checking in on my human');
  assert.match(prompt, /"tell"/);
  assert.match(prompt, /conversational intent/i);
});

// ── routine_review field (stewardship Pass 3) ──────────────────────

test('parsePondering: routine_review absent → field omitted', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
  }));
  assert.equal(r.routine_review, undefined);
});

test('parsePondering: routine_review with valid string → preserved (trimmed)', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    routine_review: '  dishes are slipping — shrink it?  ',
  }));
  assert.equal(r.routine_review, 'dishes are slipping — shrink it?');
});

test('parsePondering: routine_review null → field omitted', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    routine_review: null,
  }));
  assert.equal(r.routine_review, undefined);
});

test('parsePondering: routine_review empty string → field omitted', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    routine_review: '   ',
  }));
  assert.equal(r.routine_review, undefined);
});

test('parsePondering: routine_review caps at 500 chars', () => {
  const longText = 'x'.repeat(600);
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    routine_review: longText,
  }));
  assert.equal(r.routine_review.length, 500);
});

test('ponderOnce: reflection mode with routine_review section returns the field', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic: {
        mode: 'reflection',
        outcomes: [],
        existingNotes: '',
        routineReviewSection: 'I notice the dishes are piling up…',
      },
      provider: 'nanogpt',
      apiKey:   'fake',
      model:    'fake',
      callLLM:  async () => JSON.stringify({
        title: 'routine review reflection',
        content: 'I see the pattern',
        routine_review: 'The dishes routine is slipping this week. Let me shrink it to just the mugs.',
      }),
      tomesDir: dir,
    });
    assert.equal(result.routine_review, 'The dishes routine is slipping this week. Let me shrink it to just the mugs.');
  } finally { cleanup(); }
});

test('ponderOnce: routine_review field returned in result (reflection mode)', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic: {
        mode: 'reflection',
        outcomes: [],
        existingNotes: '',
        routineReviewSection: 'section',
      },
      provider: 'nanogpt',
      apiKey:   'fake',
      model:    'fake',
      callLLM:  async () => JSON.stringify({
        title: 't',
        content: 'c',
        routine_review: 'Dishes keep slipping — let me shrink it.',
      }),
      tomesDir: dir,
    });
    assert.equal(result.routine_review, 'Dishes keep slipping — let me shrink it.');
  } finally { cleanup(); }
});

// ── drawn_to: my own curiosities, recorded by code ──────────────────

test('parsePondering: drawn_to keeps short tag-like labels, dedupes, caps at 3', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    drawn_to: ['tide pools', '  Tide Pools ', 'a whole sentence that is far too long to be a label at all', '', 'moth wings', 'brass', 'fourth'],
  }));
  assert.deepEqual(r.drawn_to, ['tide pools', 'moth wings', 'brass']);
});

test('parsePondering: drawn_to absent or empty → field omitted', () => {
  assert.equal(parsePondering(JSON.stringify({ title: 't', content: 'c' })).drawn_to, undefined);
  assert.equal(parsePondering(JSON.stringify({ title: 't', content: 'c', drawn_to: [] })).drawn_to, undefined);
});

test('ponder prompt invites drawn_to alongside wants_to_save', () => {
  const p = buildPonderPrompt('tea');
  assert.match(p, /"drawn_to"/);
  assert.match(p, /my own curiosities take root/);
});

test('grounding says where a threaded ponder came from', () => {
  const b = buildGroundingBlock({ threadFrom: 'tea', memories: [], recent: [] });
  assert.match(b, /I got here from thinking about tea/);
});

// ── Stage 3 creation path #2: villager-directed tells from pondering ──────────

test('buildGroundingBlock: renders the villager roster (with ids) when present', () => {
  const b = buildGroundingBlock({
    memories: [], recent: [],
    villagers: [
      { id: 'v-rowan', name: 'Rowan', note: 'into telescopes' },
      { id: 'v-kim',  name: 'Kim',  note: null },
    ],
  });
  assert.match(b, /People I know/);
  assert.match(b, /Rowan \(id: v-rowan\) — into telescopes/);
  assert.match(b, /Kim \(id: v-kim\)/);
});

test('buildGroundingBlock: no villagers → no roster block', () => {
  const b = buildGroundingBlock({ memories: [], recent: [] });
  assert.doesNotMatch(b, /People I know/);
});

test('parsePondering: a tell carries recipient + topic; non-tells never do', () => {
  const r = parsePondering(JSON.stringify({
    title: 't', content: 'c',
    wants_to_save: [
      { kind: 'tell', summary: 'ask Rowan about the telescope', recipient: 'v-rowan', topic: 'hobbies' },
      { kind: 'tell', summary: 'ask my human how they slept' },
      { kind: 'memory', summary: 'x', recipient: 'v-rowan' },   // recipient ignored on a non-tell
    ],
  }));
  assert.deepEqual(r.wants_to_save[0], { kind: 'tell', summary: 'ask Rowan about the telescope', recipient: 'v-rowan', topic: 'hobbies' });
  assert.deepEqual(r.wants_to_save[1], { kind: 'tell', summary: 'ask my human how they slept' });
  assert.deepEqual(r.wants_to_save[2], { kind: 'memory', summary: 'x' });
});

// callLLM that emits a full pondering with the given wants_to_save.
function ponderLLM(wants) {
  return async () => JSON.stringify({ title: 'thinking', content: 'thoughts', wants_to_save: wants });
}

async function readWants(tomeFile) {
  const tome = JSON.parse(await fsp.readFile(tomeFile, 'utf8'));
  return Object.values(tome.entries)[0].wants_to_save;
}

test('ponderOnce: a tell for a roster villager routes OUT of the ward surface', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic: 'telescopes', provider: 'nanogpt', apiKey: 'k', model: 'm', tomesDir: dir,
      grounding: { villagers: [{ id: 'v-rowan', name: 'Rowan' }] },
      callLLM: ponderLLM([
        { kind: 'tell', summary: 'ask Rowan how the star party went', recipient: 'v-rowan' },
        { kind: 'tell', summary: 'ask my human how they slept' },
      ]),
    });
    // The villager tell is returned for the caller to route, NOT persisted to the ward surface.
    assert.deepEqual(result.villager_tells, [
      { kind: 'tell', summary: 'ask Rowan how the star party went', recipient: 'v-rowan' },
    ]);
    const persisted = await readWants(result.tomeFile);
    assert.deepEqual(persisted, [{ kind: 'tell', summary: 'ask my human how they slept', acted_on: false }]);
  } finally { cleanup(); }
});

test('ponderOnce: a tell naming an id NOT in the roster is downgraded to a ward tell (not dropped, not routed)', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic: 'telescopes', provider: 'nanogpt', apiKey: 'k', model: 'm', tomesDir: dir,
      grounding: { villagers: [{ id: 'v-rowan', name: 'Rowan' }] },
      callLLM: ponderLLM([
        { kind: 'tell', summary: 'ask them about the thing', recipient: 'v-ghost', topic: 'family' },
      ]),
    });
    assert.deepEqual(result.villager_tells, [], 'a made-up id is never honoured as a villager tell');
    const persisted = await readWants(result.tomeFile);
    // Kept as a ward tell: summary + topic survive, the bad recipient is stripped.
    assert.deepEqual(persisted, [{ kind: 'tell', summary: 'ask them about the thing', topic: 'family', acted_on: false }]);
  } finally { cleanup(); }
});

test('ponderOnce: with no roster, a recipient-bearing tell degrades to a ward tell', async () => {
  const { dir, cleanup } = tempTomesDir();
  try {
    const result = await ponderOnce({
      topic: 'telescopes', provider: 'nanogpt', apiKey: 'k', model: 'm', tomesDir: dir,
      callLLM: ponderLLM([{ kind: 'tell', summary: 'ask Rowan something', recipient: 'v-rowan' }]),
    });
    assert.deepEqual(result.villager_tells, []);
    const persisted = await readWants(result.tomeFile);
    assert.deepEqual(persisted, [{ kind: 'tell', summary: 'ask Rowan something', acted_on: false }]);
  } finally { cleanup(); }
});

// ── Room to think (0.14.190, more since 0.14.191) ────────────────
async function roomAsked(t, answer) {
  const { dir, cleanup } = tempTomesDir();
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { max_tokens } = JSON.parse(body); asked.push(max_tokens);
    const no = answer(max_tokens);
    return no ? new Response(JSON.stringify({ error: { message: no[1] } }), { status: no[0] })
      : new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: 'T', content: 'I noticed something.' }) } }] }), { status: 200 });
  });
  try {
    const r = await ponderOnce({ topic: { mode: 'reflection', outcomes: [] }, provider: 'nanogpt', apiKey: 'k', model: 'm', tomesDir: dir, callLLM: ponderCaller({ provider: 'nanogpt' }) }).then((x) => x.title, (err) => err.message);
    return { asked, r };
  } finally { cleanup(); }
}
test('a model that takes less gets asked for less', async (t) => {
  assert.deepEqual(await roomAsked(t, () => null), { asked: [16000], r: 'T' });
  assert.deepEqual(await roomAsked(t, (n) => n > 8192 && [400, 'max_tokens must be in [1, 8192]']), { asked: [16000, 8000], r: 'T' });
  assert.deepEqual(await roomAsked(t, (n) => n > 4096 && [422, 'parameter out of range']), { asked: [16000, 8000, 4000], r: 'T' });
  assert.deepEqual(await roomAsked(t, (n) => n > 5000 && [402, 'You requested up to 16000 tokens, but can only afford 5000.']), { asked: [16000, 8000, 4000], r: 'T' });
});
test('any other failure is not asked again', async (t) => {
  for (const no of [[429, 'weekly token limit reached'], [401, 'bad key'], [500, 'oops'], [402, 'no balance left']]) {
    const { asked, r } = await roomAsked(t, () => no);
    assert.deepEqual(asked, [16000], no[1]); assert.match(r, new RegExp(no[0]));
  }
  const { asked, r } = await roomAsked(t, () => [400, 'nope']);
  assert.deepEqual(asked, [16000, 8000, 4000], 'three refusals, then it gives up'); assert.match(r, /nope/);
});
// A thinking model that needs 6,000 tokens before it writes: at 4,000 every
// reflection came back empty. Through the real call, with the provider stubbed.
test('a reflection gets room to finish, at the thinking level set on the connection', async (t) => {
  const { dir, cleanup } = tempTomesDir();
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const b = JSON.parse(body); sent.push(b);
    const done = b.max_tokens >= 6000;
    return new Response(JSON.stringify({ choices: [{
      finish_reason: done ? 'stop' : 'length',
      message: { content: done ? JSON.stringify({ title: 'What stuck', content: 'I noticed something.' }) : '', reasoning_content: 'hmm, let me think' },
    }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  try {
    const run = (conn) => ponderOnce({ topic: { mode: 'reflection', outcomes: [] }, ...conn, apiKey: 'k', model: 'm', tomesDir: dir, callLLM: ponderCaller(conn) });
    assert.equal((await run({ provider: 'nanogpt', reasoningEffort: 'high' })).title, 'What stuck');
    await run({ provider: 'nanogpt' });
    await run({ provider: 'zai-coding' });
    assert.deepEqual(sent.map(b => b.reasoning_effort), ['high', undefined, 'low']);
  } finally { cleanup(); }
});
