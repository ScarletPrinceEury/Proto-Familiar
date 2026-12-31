/**
 * Autonomous pondering loop — step 4a of the caring spine.
 *
 * The Familiar wakes on its own cadence (governed by current interest
 * weights), picks one interest with weight-proportional sampling, and
 * ponders it. No human invocation required. The result is a real,
 * timestamped tome entry — same honesty rule as steps 1-3 ́.
 *
 * Architecture:
 *
 *   runOneTick({...})            ← pure, fully injectable: takes
 *                                    getInterests + runPonder + clock
 *                                    + rng + cadence formula and
 *                                    returns {acted, reason, ...}.
 *                                    The whole behavioural surface.
 *                                    All tests target this directly.
 *
 *   startPonderingLoop({...})    ← thin singleton wrapper: setInterval
 *   stopPonderingLoop()            on top of runOneTick, mirrors
 *                                    memorization.js's lifecycle so
 *                                    server.js can boot/shutdown it
 *                                    the same way.
 *
 * Safety:
 *   - Reentrancy guard: one tick at a time. Slow LLM calls don't pile up.
 *   - stopPonderingLoop() awaits any in-flight tick, so demos / shutdown
 *     don't strand a running ponder.
 *   - Errors in the tick don't kill the loop; they go to onError, and the
 *     next try waits (RETRY_WAITS_MS). A failed reflection waits on its own,
 *     so ordinary pondering goes on meanwhile.
 *   - No eligible interests → quietly sleeps. Never invents a topic.
 */

import { pickInterest }            from './interest-picker.js';
import { isCallActiveFromFile }    from '../voice/call-engine.js';
import { computeRequiredInterval } from './pondering-cadence.js';
import { createTickGuard }         from '../util/tick-guard.js';

const DEFAULT_TICK_MS = 60_000; // poll once per minute by default

// How long after a failed try the next one waits; the last one repeats. A
// thinking model can use up its whole answer on thinking and leave nothing, and
// trying again every tick paid for that same failure once a minute (0.14.190).
export const RETRY_WAITS_MS = Object.freeze([5, 15, 30, 60].map(m => m * 60_000));

/** Counts failures in a row and says whether it's still too early to try again. */
export function createRetryWait({ waits = RETRY_WAITS_MS, now = Date.now } = {}) {
  let inARow = 0;
  let until  = 0;
  return {
    waiting: () => now() < until,
    failed() {
      const ms = waits[Math.min(inARow, waits.length - 1)];
      inARow += 1;
      until = now() + ms;
      return ms;
    },
    worked() { inARow = 0; until = 0; },
  };
}

// D2 step 5: a project of my own (a free_time intention) joins the weighted
// pick at the weight of a thread that keeps coming back (interest-plans.js
// KEEPS_COMING_BACK_WEIGHT): a real contender, not a takeover. The server only
// offers projects not yet pondered today, so each gets at most one sitting a day.
export const FREE_TIME_PROJECT_WEIGHT = 1.5;
// How often a ponder hops one related_to edge instead of staying on the weighted pick.
const DEFAULT_THREAD_CHANCE = 0.35;
/** A thread chance from settings: finite and within [0,1], else the default. */
export function clampChance(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : DEFAULT_THREAD_CHANCE;
}

/**
 * Run a single tick. Pure-ish — all I/O comes through injected callbacks
 * so tests can drive every branch deterministically.
 *
 * Return shape: { acted: boolean, ... }
 *   acted:false carries `reason`:
 *     - 'no_interests'     — interest layer empty
 *     - 'no_eligible_pick' — entries present but none eligible (zero weight, etc.)
 *     - 'too_soon'         — cooldown not yet elapsed
 *   acted:true carries:
 *     - picked  — the interest object that won the weighted draw
 *     - result  — whatever runPonder() returned (typically ponderOnce's result)
 */
export async function runOneTick({
  getInterests,
  runPonder,
  getThreat        = async () => 0,
  isEnabled        = async () => true,
  getIntervalScale = async () => 1,
  computeInterval  = computeRequiredInterval,
  rng              = Math.random,
  now              = Date.now,
  lastPonderAt     = 0,
  // Slice 2: reflection-mode hooks. Optional — when both are
  // provided, the loop checks shouldReflectNow() right before the
  // interest pick; on true, it dispatches runPonder() with the
  // reflection payload instead of the weighted interest pick.
  // Same LLM call, different question being asked.
  shouldReflect    = null,    // async () => boolean
  getReflectionInput = null,  // async () => { mode:'reflection', outcomes, existingNotes }
  // Threads: after the weighted pick, sometimes hop one related_to edge and
  // ponder the neighbour instead — a curiosity leads to the next one. Off
  // when no getRelated is wired.
  getRelated       = null,    // async (id) => [{ id, label, weight }]
  threadChance     = DEFAULT_THREAD_CHANCE,   // number, or async () => number (a ward-set dial)
  // D2 step 5: my own projects (free_time intentions not pondered today) join
  // the pick; after a sitting on one, onProjectPondered marks it (and closes it
  // if the ponder said it's finished). Both optional — unwired, nothing changes.
  getProjects       = null,   // async () => [{ id, what, why, ... }]
  // A sitting on one of my projects, with my tools, instead of this pondering
  // (0.14.171, project-sitting.js). Resolves null when it isn't time for one.
  // Wired, projects are worked on and leave the pondering pick.
  takeSitting       = null,   // async ({ projects }) => result | null
  sittingsOn        = async () => typeof takeSitting === 'function',   // my human's setting can switch them off
  onProjectPondered = null,   // async ({ project, result }) => void
}) {
  if (typeof getInterests !== 'function') throw new Error('getInterests is required');
  if (typeof runPonder    !== 'function') throw new Error('runPonder is required');

  // Short-circuit if user has toggled the loop off or the system isn't
  // configured to ponder (no primary connection, no key, etc.). Cheap
  // — the gate is checked before any other I/O — so a disabled loop
  // costs almost nothing per tick.
  if (!(await isEnabled())) {
    return { acted: false, reason: 'disabled', at: now() };
  }

  // Fetch interests + threat + scale in parallel — all cheap, all feed
  // the cadence decision, and we want one consistent moment-in-time
  // view for this tick.
  const [interests, threatLevel, scale] = await Promise.all([
    getInterests(),
    getThreat(),
    getIntervalScale(),
  ]);

  const projects = typeof getProjects === 'function'
    ? (await Promise.resolve(getProjects()).catch(() => [])).filter(p => p?.id && typeof p.what === 'string' && p.what.trim())
    : [];
  const hasInterests = Array.isArray(interests) && interests.length > 0;
  if (!hasInterests && projects.length === 0) {
    return { acted: false, reason: 'no_interests', threatLevel, scale, at: now() };
  }

  // Cadence follows my interests as before; with none, a waiting project sets it.
  const topWeight = hasInterests
    ? Math.max(0, ...interests.map(i => Number(i?.weight) || 0))
    : FREE_TIME_PROJECT_WEIGHT;
  const required  = computeInterval(topWeight, Number(threatLevel) || 0, { scale: Number(scale) || 1 });
  const since     = now() - lastPonderAt;
  if (since < required) {
    return { acted: false, reason: 'too_soon', sinceMs: since, requiredMs: required, topWeight, threatLevel, scale, at: now() };
  }

  // Reflection mode check — runs before the weighted interest pick.
  // If enough tagged surface outcomes have accumulated since the
  // last reflection, this tick reflects instead of pondering an
  // interest. Same LLM call, different topic shape.
  if (typeof shouldReflect === 'function' && typeof getReflectionInput === 'function') {
    let reflect = false;
    try { reflect = !!(await shouldReflect()); }
    catch (err) { /* if the check fails, just fall through to interest pondering */ }
    if (reflect) {
      let result;
      try {
        const input = await getReflectionInput();
        result = await runPonder(input, { mode: 'reflection' });
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { mode: 'reflection' });
      }
      return { acted: true, mode: 'reflection', result, at: now(), threatLevel, scale, requiredMs: required };
    }
  }

  const working = typeof takeSitting === 'function' && projects.length > 0 && (await sittingsOn());
  if (working) {
    const result = await takeSitting({ projects });
    if (result) return { acted: true, mode: 'sitting', result, at: now(), topWeight, threatLevel, scale, requiredMs: required };
  }

  const pool = [
    ...(hasInterests ? interests : []),
    ...(working ? [] : projects).map(p => ({ id: p.id, label: p.what.trim(), weight: FREE_TIME_PROJECT_WEIGHT, project: p })),
  ];
  let picked = pickInterest(pool, { rng });
  if (!picked) {
    return { acted: false, reason: 'no_eligible_pick', threatLevel, scale, at: now() };
  }

  // A project of my own: a sitting on it, no side roads (D2 step 5).
  if (picked.project) {
    const project = picked.project;
    const result = await runPonder(picked.label, picked, { project });
    if (typeof onProjectPondered === 'function') {
      await Promise.resolve(onProjectPondered({ project, result }))
        .catch(err => console.error('[pondering] marking the project pondered failed:', err?.message ?? err));
    }
    return { acted: true, mode: 'project', picked, result, at: now(), topWeight, threatLevel, scale, requiredMs: required };
  }

  let threadFrom = null;
  const chance = clampChance(typeof threadChance === 'function' ? await threadChance() : threadChance);
  if (typeof getRelated === 'function' && picked.id && rng() < chance) {
    const related = await Promise.resolve(getRelated(picked.id)).catch(() => []);
    const hop = pickInterest(related, { rng });
    if (hop && hop.id !== picked.id) { threadFrom = picked.label; picked = hop; }
  }

  const result = await runPonder(picked.label, picked, threadFrom ? { threadFrom } : undefined);
  return { acted: true, mode: 'pondering', picked, threadFrom, result, at: now(), topWeight, threatLevel, scale, requiredMs: required };
}

// ── Singleton lifecycle ───────────────────────────────────────────

let _started     = false;
let _interval    = null;
let _guard       = null;
let _lastPonderAt = 0;
// A ponder can do bounded web research and a few provider calls (each ≤300s),
// so this loop gets the roomiest watchdog: releasing a slow-but-healthy ponder
// would let a second one overlap it.
const WATCHDOG_MS = 30 * 60_000;

/**
 * Start the loop. Wraps runOneTick with a setInterval at `tickMs`
 * cadence (default 60 s). The actual ponder cadence is set by
 * `computeInterval(topWeight)` — the tick is just how often we
 * ask "is it time yet?"
 *
 * Required: getInterests, runPonder.
 * Optional callbacks: onTick(result), onError(err). An error from a failed try
 * carries `retryInMs`, and `mode: 'reflection'` when it was a reflection.
 *
 * Returns { stop: stopPonderingLoop } for ergonomic teardown.
 */
export function startPonderingLoop({
  tickMs   = DEFAULT_TICK_MS,
  onTick   = () => {},
  onError  = () => {},
  immediate = true,    // run one tick on start so demos don't wait a full tickMs
  watchdogMs = WATCHDOG_MS,
  retryWaitsMs = RETRY_WAITS_MS,
  ...tickConfig
}) {
  if (_started) throw new Error('pondering loop already running');
  _started      = true;
  _lastPonderAt = 0;

  _guard = createTickGuard({ name: 'pondering', watchdogMs });
  const now = tickConfig.now ?? Date.now;
  const retry           = createRetryWait({ waits: retryWaitsMs, now });
  const reflectionRetry = createRetryWait({ waits: retryWaitsMs, now });
  const fire = () => _guard.run(async () => {
    try {
      // Governor (§4.3): defer while a live voice call is up — pondering is
      // minutes-scale and nothing is lost by running a tick later, but its LLM
      // work would contend with the call my human is in right now. The guard
      // clears when this returns, so the next tick runs normally once the call ends.
      if (await isCallActiveFromFile()) return;
      if (retry.waiting()) return;
      const r = await runOneTick({
        ...tickConfig, lastPonderAt: _lastPonderAt,
        ...(reflectionRetry.waiting() ? { shouldReflect: null } : {}),
      });
      if (r.acted) {
        _lastPonderAt = r.at;
        retry.worked();
        if (r.mode === 'reflection') reflectionRetry.worked();
      }
      try { onTick(r); } catch (err) { onError(err); }
    } catch (thrown) {
      const err = thrown instanceof Error ? thrown : new Error(String(thrown));
      err.retryInMs = (err.mode === 'reflection' ? reflectionRetry : retry).failed();
      try { onError(err); } catch { /* swallow */ }
    }
  });

  _interval = setInterval(() => { fire(); }, tickMs);
  _interval.unref?.();

  if (immediate) fire();

  return { stop: stopPonderingLoop };
}

/**
 * Stop the loop. Awaits any in-flight tick so the caller can be
 * sure no ponder is mid-flight when we return.
 */
export async function stopPonderingLoop() {
  if (!_started) return;
  if (_interval) { clearInterval(_interval); _interval = null; }
  const guard = _guard;
  _started      = false;
  _lastPonderAt = 0;
  if (guard) await guard.settle();
}

export function isRunning() { return _started; }
