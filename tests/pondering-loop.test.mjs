import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOneTick, startPonderingLoop, stopPonderingLoop } from '../src/pondering/pondering-loop.js';

// Sequence-aware stubs: return queued results in order, fail loudly
// on unexpected extra calls.
function once(values) {
  const queue = [...values];
  return async () => {
    if (!queue.length) throw new Error('called more times than expected');
    return queue.shift();
  };
}

test('runOneTick: empty interests → no_interests, no ponder', async () => {
  let pondered = false;
  const r = await runOneTick({
    getInterests: async () => [],
    runPonder:    async () => { pondered = true; return null; },
    now:          () => 1000,
  });
  assert.deepEqual(r.acted,  false);
  assert.equal(r.reason,     'no_interests');
  assert.equal(pondered,     false);
});

test('runOneTick: undefined / non-array from getInterests → no_interests', async () => {
  const r = await runOneTick({
    getInterests: async () => undefined,
    runPonder:    async () => 'should not run',
    now:          () => 1000,
  });
  assert.equal(r.acted,  false);
  assert.equal(r.reason, 'no_interests');
});

test('runOneTick: cooldown not elapsed → too_soon with timing details', async () => {
  let pondered = false;
  const r = await runOneTick({
    getInterests:    async () => [{ label: 'x', weight: 5 }],
    runPonder:       async () => { pondered = true; return null; },
    computeInterval: () => 60_000,
    now:             () => 1000,
    lastPonderAt:    500,            // 500ms ago — much less than 60_000
  });
  assert.equal(r.acted,      false);
  assert.equal(r.reason,     'too_soon');
  assert.equal(r.sinceMs,    500);
  assert.equal(r.requiredMs, 60_000);
  assert.equal(r.topWeight,  5);
  assert.equal(pondered,     false);
});

test('runOneTick: cooldown elapsed → picks an interest and ponders', async () => {
  const calls = [];
  const r = await runOneTick({
    getInterests:    async () => [{ label: 'thinking about it', weight: 6, id: 'abc' }],
    runPonder:       async (topic, picked) => { calls.push({ topic, picked }); return { uid: 'pondered-uid' }; },
    computeInterval: () => 60_000,
    now:             () => 70_000,
    lastPonderAt:    1000,           // 69_000ms ago > 60_000ms required
  });
  assert.equal(r.acted,            true);
  assert.equal(r.picked.label,     'thinking about it');
  assert.equal(r.result.uid,       'pondered-uid');
  assert.equal(r.topWeight,        6);
  assert.equal(calls.length,       1);
  assert.equal(calls[0].topic,     'thinking about it');
  assert.equal(calls[0].picked.id, 'abc');
});

test('runOneTick: first ever tick (lastPonderAt=0, realistic clock) — allowed', async () => {
  // In production now() = Date.now() (trillions of ms). With sentinel
  // lastPonderAt=0, since is enormous and any sane required interval
  // is satisfied → first tick always fires.
  let pondered = false;
  const r = await runOneTick({
    getInterests:    async () => [{ label: 'first', weight: 3 }],
    runPonder:       async () => { pondered = true; return null; },
    computeInterval: () => 6 * 60 * 60_000,   // 6h required
    now:             () => Date.now(),
    lastPonderAt:    0,
  });
  assert.equal(r.acted,  true);
  assert.equal(pondered, true);
});

test('runOneTick: empty weights → no_eligible_pick (picker filters them out)', async () => {
  let pondered = false;
  const r = await runOneTick({
    getInterests:    async () => [{ label: 'zero', weight: 0 }, { label: 'neg', weight: -1 }],
    runPonder:       async () => { pondered = true; return null; },
    computeInterval: () => 0,           // not gated by cooldown
    now:             () => 1000,
    lastPonderAt:    0,
  });
  // The cadence formula based on topWeight=0 says Infinity → too_soon.
  // We're overriding computeInterval to 0 here so we land in the
  // picker-rejection branch directly.
  assert.equal(r.acted,  false);
  assert.equal(r.reason, 'no_eligible_pick');
  assert.equal(pondered, false);
});

test('runOneTick: weight-zero topWeight with default cadence → too_soon (Infinity required)', async () => {
  const r = await runOneTick({
    getInterests: async () => [{ label: 'zero', weight: 0 }],
    runPonder:    async () => 'unreached',
    now:          () => 1000,
    lastPonderAt: 0,
    // computeInterval not overridden → uses default tiered (returns Infinity for weight 0)
  });
  assert.equal(r.acted,      false);
  assert.equal(r.reason,     'too_soon');
  assert.equal(r.requiredMs, Infinity);
  assert.equal(r.topWeight,  0);
});

test('runOneTick: tiered cadence — high-weight tick fires sooner than low-weight', async () => {
  // High-weight ponder allowed at 60_000ms wait; low-weight needs 4hrs
  // for the same wait. Use real computeRequiredInterval, fake clock.
  const tickHigh = await runOneTick({
    getInterests: async () => [{ label: 'hot', weight: 9 }],
    runPonder:    async () => ({ uid: 'h' }),
    now:          () => 30 * 60_000 + 1,  // 30min + 1ms since last ponder
    lastPonderAt: 0,
  });
  assert.equal(tickHigh.acted, true, 'weight 9 should ponder after 30min');

  const tickLow = await runOneTick({
    getInterests: async () => [{ label: 'cold', weight: 1 }],
    runPonder:    async () => 'unreached',
    now:          () => 30 * 60_000 + 1,  // same wait
    lastPonderAt: 0,
  });
  assert.equal(tickLow.acted,  false, 'weight 1 should NOT ponder yet');
  assert.equal(tickLow.reason, 'too_soon');
});

test('runOneTick: runPonder error propagates (loop wrapper handles it via onError)', async () => {
  await assert.rejects(
    runOneTick({
      getInterests:    async () => [{ label: 'x', weight: 5 }],
      runPonder:       async () => { throw new Error('LLM 503'); },
      computeInterval: () => 0,
      now:             () => 1000,
      lastPonderAt:    0,
    }),
    /LLM 503/,
  );
});

test('runOneTick: getInterests error propagates', async () => {
  await assert.rejects(
    runOneTick({
      getInterests: async () => { throw new Error('unruh down'); },
      runPonder:    async () => null,
      now:          () => 1000,
    }),
    /unruh down/,
  );
});

test('runOneTick: missing getInterests / runPonder raises a clear error', async () => {
  await assert.rejects(runOneTick({ runPonder: async () => null }),  /getInterests is required/);
  await assert.rejects(runOneTick({ getInterests: async () => [] }), /runPonder is required/);
});

// ── Threat-aware cadence (step 4b) ──────────────────────────────

test('runOneTick: getThreat is passed to computeInterval', async () => {
  let observedThreat = null;
  const r = await runOneTick({
    getInterests:    async () => [{ label: 'x', weight: 5 }],
    runPonder:       async () => 'pondered',
    getThreat:       async () => 6,
    computeInterval: (w, threat) => { observedThreat = threat; return 0; },
    now:             () => 1000,
    lastPonderAt:    0,
  });
  assert.equal(observedThreat, 6);
  assert.equal(r.acted,        true);
});

test('runOneTick: result carries threatLevel for observability', async () => {
  const r = await runOneTick({
    getInterests:    async () => [{ label: 'x', weight: 5 }],
    runPonder:       async () => 'pondered',
    getThreat:       async () => 4.5,
    computeInterval: () => 0,
    now:             () => 1000,
    lastPonderAt:    0,
  });
  assert.equal(r.threatLevel, 4.5);
});

test('runOneTick: getThreat default = 0 (backward compat — old callers still work)', async () => {
  const r = await runOneTick({
    getInterests:    async () => [{ label: 'x', weight: 5 }],
    runPonder:       async () => 'pondered',
    computeInterval: (w, t) => { assert.equal(t, 0); return 0; },
    now:             () => 1000,
    lastPonderAt:    0,
  });
  assert.equal(r.acted,       true);
  assert.equal(r.threatLevel, 0);
});

// ── isEnabled gate (settings toggle / PROTO_FAMILIAR_PONDERING_DISABLED) ──

test('runOneTick: isEnabled=false short-circuits before any I/O', async () => {
  let calledInterests = false, calledPonder = false;
  const r = await runOneTick({
    getInterests: async () => { calledInterests = true; return [{ label: 'x', weight: 9 }]; },
    runPonder:    async () => { calledPonder = true; return null; },
    isEnabled:    async () => false,
    now:          () => 1000,
  });
  assert.equal(r.acted,        false);
  assert.equal(r.reason,       'disabled');
  assert.equal(calledInterests, false, 'disabled gate must skip getInterests');
  assert.equal(calledPonder,    false, 'disabled gate must skip runPonder');
});

test('runOneTick: isEnabled=true allows normal path (backward compat default)', async () => {
  const r = await runOneTick({
    getInterests: async () => [{ label: 'x', weight: 9 }],
    runPonder:    async () => ({ uid: 'ok' }),
    isEnabled:    async () => true,
    computeInterval: () => 0,
    now:          () => 1000,
  });
  assert.equal(r.acted, true);
});

// ── User interval scale ──

test('runOneTick: getIntervalScale is passed to computeInterval', async () => {
  let observedScale = null;
  const r = await runOneTick({
    getInterests:     async () => [{ label: 'x', weight: 5 }],
    runPonder:        async () => 'pondered',
    getIntervalScale: async () => 3,
    computeInterval:  (w, t, { scale } = {}) => { observedScale = scale; return 0; },
    now:              () => 1000,
  });
  assert.equal(observedScale, 3);
  assert.equal(r.acted,       true);
  assert.equal(r.scale,       3);
});

test('runOneTick: scale=2 doubles the required interval (and can flip too_soon)', async () => {
  // wait of 40 min, weight 5 (mid → 60 min base):
  //   scale=1 → 60 min req, 40 min wait → too_soon
  //   scale=2 → 120 min req, 40 min wait → still too_soon
  //   But with weight 10 (high → 30 min base):
  //     scale=1 → 30 min req, 40 min wait → fires
  //     scale=2 → 60 min req, 40 min wait → too_soon
  const fortyMin = 40 * 60_000;
  const fires = await runOneTick({
    getInterests:     async () => [{ label: 'x', weight: 10 }],
    runPonder:        async () => 'pondered',
    getIntervalScale: async () => 1,
    now:              () => fortyMin,
    lastPonderAt:     0,
  });
  assert.equal(fires.acted, true, 'high tier with scale=1 fires at 40min wait');
  const skipped = await runOneTick({
    getInterests:     async () => [{ label: 'x', weight: 10 }],
    runPonder:        async () => 'pondered',
    getIntervalScale: async () => 2,
    now:              () => fortyMin,
    lastPonderAt:     0,
  });
  assert.equal(skipped.acted, false, 'high tier with scale=2 skips at 40min wait');
  assert.equal(skipped.reason, 'too_soon');
});

test('runOneTick: high threat shortens cadence — same wait, low threat skips, high threat fires', async () => {
  // Wait of 5 minutes with weight 5:
  //   no threat   → mid tier (60 min) → too_soon
  //   severe (8)  → 60 min × 0.15 = 9 min → too_soon (still)
  //   severe + larger wait → fires
  // Use the real computeRequiredInterval.
  const fiveMin = 5 * 60_000;
  const tenMin  = 10 * 60_000;

  const tickCalm = await runOneTick({
    getInterests: async () => [{ label: 'x', weight: 5 }],
    runPonder:    async () => 'unreached',
    getThreat:    async () => 0,
    now:          () => tenMin,
    lastPonderAt: 0,  // wait = 10min
  });
  assert.equal(tickCalm.acted,  false, 'mid-weight + calm threat: 60 min required, 10 min wait → too_soon');

  const tickSevere = await runOneTick({
    getInterests: async () => [{ label: 'x', weight: 5 }],
    runPonder:    async () => 'pondered',
    getThreat:    async () => 8,
    now:          () => tenMin,
    lastPonderAt: 0,  // wait = 10min
  });
  assert.equal(tickSevere.acted, true, 'mid-weight + severe threat: 9 min required, 10 min wait → fires');
});

// ── Reflection-mode trigger (slice 2) ──────────────────────────────

test('runOneTick: shouldReflect=true → reflection mode, runPonder gets the reflection input', async () => {
  const calls = [];
  const r = await runOneTick({
    getInterests:  async () => [{ label: 'x', weight: 5 }],
    runPonder:     async (input, opts) => { calls.push({ input, opts }); return { mode: 'reflection', ok: true }; },
    shouldReflect: async () => true,
    getReflectionInput: async () => ({ mode: 'reflection', outcomes: [{ a: 1 }], existingNotes: 'prior' }),
    now:           () => 60 * 60_000,
    lastPonderAt:  0,
  });
  assert.equal(r.acted, true);
  assert.equal(r.mode, 'reflection');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.mode, 'reflection');
  assert.deepEqual(calls[0].input.outcomes, [{ a: 1 }]);
});

test('runOneTick: shouldReflect=false → falls through to interest pick', async () => {
  const r = await runOneTick({
    getInterests:  async () => [{ label: 'pondering-topic', weight: 5 }],
    runPonder:     async (label /* string */) => ({ pondered: label }),
    shouldReflect: async () => false,
    getReflectionInput: async () => { throw new Error('should not be called'); },
    now:           () => 60 * 60_000,
    lastPonderAt:  0,
  });
  assert.equal(r.acted, true);
  assert.equal(r.mode, 'pondering');
  assert.equal(r.picked.label, 'pondering-topic');
});

test('runOneTick: missing reflection callbacks → normal pondering (no error)', async () => {
  const r = await runOneTick({
    getInterests: async () => [{ label: 'x', weight: 5 }],
    runPonder:    async (label) => ({ pondered: label }),
    now:          () => 60 * 60_000,
    lastPonderAt: 0,
  });
  assert.equal(r.acted, true);
  assert.equal(r.mode, 'pondering');
});

// ── threads: a ponder can hop one related_to edge ──────────────────

function seq(values) { let i = 0; return () => values[Math.min(i++, values.length - 1)]; }

test('runOneTick hops to a related topic when the thread roll lands, and says where it came from', async () => {
  const calls = [];
  const r = await runOneTick({
    getInterests: async () => [{ id: 'tea', label: 'tea', weight: 5 }],
    getRelated:   async (id) => (id === 'tea' ? [{ id: 'kettles', label: 'Georgian kettles', weight: 2 }] : []),
    runPonder:    async (label, picked, opts) => { calls.push({ label, picked, opts }); return null; },
    computeInterval: () => 0,
    rng: seq([0.1, 0.1, 0.1]),   // pick tea → roll under threadChance → pick the hop
    now: () => 1_000_000,
  });
  assert.equal(r.acted, true);
  assert.equal(r.threadFrom, 'tea');
  assert.equal(calls[0].label, 'Georgian kettles');
  assert.deepEqual(calls[0].opts, { threadFrom: 'tea' });
});

test('runOneTick stays on the weighted pick when the roll misses or nothing is related', async () => {
  const calls = [];
  const cfg = {
    getInterests: async () => [{ id: 'tea', label: 'tea', weight: 5 }],
    runPonder:    async (label, picked, opts) => { calls.push({ label, opts }); return null; },
    computeInterval: () => 0,
    now: () => 1_000_000,
  };
  const miss = await runOneTick({ ...cfg, getRelated: async () => [{ id: 'k', label: 'kettles', weight: 2 }], rng: seq([0.1, 0.9]) });
  assert.equal(miss.threadFrom, null);
  const none = await runOneTick({ ...cfg, getRelated: async () => [], rng: seq([0.1, 0.1]) });
  assert.equal(none.threadFrom, null);
  assert.ok(calls.every(c => c.label === 'tea' && c.opts === undefined));
});

test('threadChance may be a dial: a function is awaited, and out-of-range values clamp', async () => {
  const { clampChance } = await import('../src/pondering/pondering-loop.js');
  assert.equal(clampChance(2), 1);
  assert.equal(clampChance(-1), 0);
  assert.equal(clampChance('nope'), 0.35);
  assert.equal(clampChance(undefined), 0.35);
  const calls = [];
  const r = await runOneTick({
    getInterests: async () => [{ id: 'tea', label: 'tea', weight: 5 }],
    getRelated:   async () => [{ id: 'k', label: 'kettles', weight: 2 }],
    threadChance: async () => 0,      // dial at zero → never hops
    runPonder:    async (label) => { calls.push(label); return null; },
    computeInterval: () => 0, rng: seq([0.1, 0.0, 0.1]), now: () => 1_000_000,
  });
  assert.equal(r.threadFrom, null);
  assert.deepEqual(calls, ['tea']);
});

// ── A failed try waits before the next one (0.14.190) ────────────
// The real loop, on a clock the test moves: a try that fails costs a whole
// answer, and it used to be repeated on every tick.

const MIN = 60_000;
const ticks = () => new Promise(r => setTimeout(r, 40));   // several ticks at tickMs 2: long enough for one too many to show
// For something that must happen: as long as a busy machine needs, then the ticks after it.
async function until(happened) {
  for (const end = Date.now() + 10_000; !happened() && Date.now() < end;) await new Promise(r => setTimeout(r, 2));
  await ticks();
}

async function withLoop(config, body) {
  const clock = { at: 10 * 3600_000 };
  const errors = [];
  startPonderingLoop({
    tickMs: 2, now: () => clock.at, getInterests: async () => [{ id: 'tea', label: 'Tea', weight: 3 }],
    computeInterval: () => 0, onError: e => errors.push(e), ...config,
  });
  try { await body({ clock, errors }); } finally { await stopPonderingLoop(); }
}

test('a ponder that fails is tried again after 5, 15, 30 and then every 60 minutes, not every tick', async () => {
  let calls = 0;
  await withLoop({ runPonder: async () => { calls++; throw new Error('no room left'); } }, async ({ clock, errors }) => {
    await until(() => errors.length === 1);
    assert.equal(calls, 1);
    for (const [i, wait] of [5, 15, 30, 60, 60].entries()) {
      clock.at += wait * MIN - 1; await ticks();
      assert.equal(calls, i + 1, `still waiting out ${wait} min`);
      clock.at += 1; await until(() => errors.length === i + 2);
      assert.equal(calls, i + 2, `tried again after ${wait} min`);
    }
    assert.equal(errors[0].retryInMs, 5 * MIN);
    assert.equal(errors[0].mode, undefined);
  });
});

test('one that works again starts the waits over', async () => {
  let fail = true, calls = 0;
  await withLoop({ computeInterval: () => MIN, runPonder: async () => { calls++; if (fail) throw new Error('down'); return {}; } }, async ({ clock, errors }) => {
    await until(() => errors.length === 1);
    clock.at += 5 * MIN; await until(() => errors.length === 2);
    assert.deepEqual(errors.map(e => e.retryInMs / MIN), [5, 15]);
    fail = false; clock.at += 15 * MIN; await until(() => calls === 3);
    assert.equal(calls, 3);
    fail = true; clock.at += MIN; await until(() => errors.length === 3);
    assert.deepEqual(errors.map(e => e.retryInMs / MIN), [5, 15, 5]);
  });
});

test('a reflection that fails waits on its own, and I go on pondering meanwhile', async () => {
  const seen = [];
  let fail = true;
  await withLoop({
    computeInterval: () => 2 * MIN,
    shouldReflect: async () => fail || seen.at(-1) !== 'reflection',
    getReflectionInput: async () => ({ mode: 'reflection', outcomes: [] }),
    runPonder: async (topic) => {
      const kind = topic?.mode === 'reflection' ? 'reflection' : 'ponder';
      seen.push(kind);
      if (kind === 'reflection' && fail) throw new Error('ran out');
      return {};
    },
  }, async ({ clock, errors }) => {
    await until(() => seen.length === 2);
    assert.deepEqual(seen, ['reflection', 'ponder']);
    assert.equal(errors[0].mode, 'reflection');
    assert.equal(errors[0].retryInMs, 5 * MIN);
    clock.at += 2 * MIN; await until(() => seen.length === 3);
    assert.deepEqual(seen, ['reflection', 'ponder', 'ponder']);
    fail = false; clock.at += 3 * MIN; await until(() => seen.length === 4);
    assert.equal(seen.at(-1), 'reflection', 'its wait is over, so it gets its turn');
    assert.equal(errors.length, 1);
  });
});

test('gathering what a reflection needs can fail too, and counts the same', async () => {
  let gathered = 0, pondered = 0;
  await withLoop({
    computeInterval: () => MIN, shouldReflect: async () => true,
    getReflectionInput: async () => { gathered++; throw new Error('schedule is down'); }, runPonder: async () => { pondered++; return {}; },
  }, async ({ clock, errors }) => {
    await until(() => pondered === 1); clock.at += 2 * MIN; await until(() => pondered === 2);
    assert.equal(gathered, 1);
    assert.equal(errors[0].mode, 'reflection');
  });
});
