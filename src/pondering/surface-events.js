// surface-events.js
//
// The Familiar's record of surface offers and their outcomes. Slice
// 2's heart: every time the consumer pipeline offers a candidate, an
// event is appended; later (next chat turn, or at reflection time)
// the outcome tagger reads the current schedule state and classifies
// what happened. The reflection-mode pondering loop reads tagged
// outcomes to learn patterns for `what_lapses_cost.md`.
//
// Storage lives at `tomes/.surface-events.json` — per-embodiment, like
// ponderings. The derived insights (lifted to Phylactery's identity
// layer) belong to the human's continuity; the raw behavioural stream
// belongs to this instance.
//
// Concurrency: every read-modify-write goes through `withLock` so
// fire-and-forget callers (chat-turn tagOutcomes, recordSurfaceOffers
// queued in parallel, markReflected during a pondering tick) can't
// race each other into lost data. Pattern mirrors pondering.js.

import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { REPO_ROOT } from '../../repo-root.js';
import { readFileSteady, replaceFile } from '../util/busy-file.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Resolve from the repo root like every other state-owning module. Before this
// (the 2026-09-07 refactor that moved this file into src/pondering/), it was
// `path.resolve(__dirname, 'tomes')`, which pointed at src/pondering/tomes/ —
// so outcomes were written to a stray, un-ignored file and the real
// tomes/.surface-events.json froze. migrateStraySurfaceEvents() folds that
// stray file back in at boot.
export const DEFAULT_TOMES_DIR = path.join(REPO_ROOT, 'tomes');

// Where the bug wrote before the fix — kept only so the boot migration can find
// and drain it. Not exported; production never reads from here otherwise.
const STRAY_TOMES_DIR = path.resolve(__dirname, 'tomes');

function eventsPathFor(tomesDir) {
  return path.join(tomesDir, '.surface-events.json');
}

// Retention bounds — prune events whose age and outcome no longer
// have analytical value. Reflection looks at the tail; ancient events
// were either tagged long ago or never will be.
const EVENT_RETENTION_MS = 30 * 24 * 3600 * 1000;
const EVENT_HARD_CAP     = 500;

// How long to wait before declaring a task "unresponded" if no
// resolution arrived. Longer than the dedup window so we don't tag
// "ignored" on a task that's about to surface again to the same
// person who was just asleep.
const UNRESPONDED_THRESHOLD_MS = 24 * 3600 * 1000;

// How long a note about a reminder in view is worth keeping (noteStillInView):
// well past the rest it's read for.
const IN_VIEW_KEEP_MS = 24 * 3600 * 1000;

// Outcome class constants — keep these exported so the reflection
// prompt can list them and tests can assert against the same set.
export const OUTCOMES = Object.freeze({
  ENGAGED_AND_COMPLETED: 'engaged_and_completed',
  CANCELLED:             'cancelled',
  DEFERRED:              'deferred',
  FIRED:                 'fired',
  // A task I raised with my human (the check after my reply said so), and a day
  // later it's still open. This says something about my human.
  UNRESPONDED:           'unresponded',
  // I raised it, and it's a date or a reminder: nobody ticks those off, so
  // "nothing came of it" would mean nothing (0.14.187).
  BROUGHT_UP:            'brought_up',
  // I had it in view that turn and my reply left it out. My human can't
  // respond to something they never saw, so this is about MY surfacing, never
  // their disengagement.
  NOT_RAISED:            'not_raised',
  // The app never found out whether I'd raised it (no model answered, or the
  // turn was never scored). About neither of us (0.14.187).
  COULDNT_TELL:          'couldnt_tell',
  // Left out that turn, but I said it later that day, and a later offer of the
  // same task holds that (0.14.191). Kept for the record, never shown to me:
  // it's neither my silence nor one more thing my human didn't answer.
  RAISED_LATER:          'raised_later',
});

// ── Locks ────────────────────────────────────────────────────────
//
// Routed through thalamus's withLock so the events file shares one
// coordination point with the tome writers. Tests pass a fresh
// tomesDir per test (mkdtempSync) — different key, no contention
// with production traffic.

import { withLock } from '../../thalamus.js';

// ── File I/O ─────────────────────────────────────────────────────

const EMPTY_STORE = { version: 2, last_reflection_at: null, events: [] };

/**
 * Read the events file. Lock-free — writes are atomic
 * (.tmp + rename) so a concurrent reader either sees the old or new
 * snapshot, never a half-written file.
 */
export async function loadSurfaceEvents(tomesDir = DEFAULT_TOMES_DIR) {
  try {
    const raw = await readFileSteady(eventsPathFor(tomesDir));
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.events)) {
      return {
        version: parsed.version ?? 2,
        last_reflection_at: parsed.last_reflection_at ?? null,
        events: parsed.events,
        ...(parsed.in_view && typeof parsed.in_view === 'object' ? { in_view: parsed.in_view } : {}),
      };
    }
  } catch { /* missing or malformed → empty store */ }
  return { ...EMPTY_STORE, events: [] };
}

/**
 * Atomic write: serialise to a `.tmp` file, then rename onto the
 * target. The rename is atomic at the filesystem level, so a reader
 * never sees a partial file even if the writer crashes mid-write.
 * Must run inside withLock; the public mutators all do.
 */
async function saveSurfaceEvents(store, tomesDir = DEFAULT_TOMES_DIR) {
  try {
    mkdirSync(tomesDir, { recursive: true });
    const pruned = pruneEvents(store);
    const eventsPath = eventsPathFor(tomesDir);
    const tmp = eventsPath + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(pruned, null, 2), 'utf8');
    // Waits out a reader: on Windows the swap fails while the old file is open,
    // and 3 to 6 saves in 100 were lost that way next to a busy one (0.14.189).
    await replaceFile(tmp, eventsPath);
  } catch (err) {
    console.error('[surface-events] save failed:', err?.message ?? err);
  }
}

function pruneEvents(store) {
  const now = Date.now();
  const cutoff = now - EVENT_RETENTION_MS;
  const kept = (store.events ?? []).filter(e =>
    typeof e?.offered_at === 'number' && e.offered_at >= cutoff
  );
  // If still over hard cap, keep the most-recent N. Sorted ascending
  // by offered_at; slice from the tail.
  kept.sort((a, b) => a.offered_at - b.offered_at);
  const capped = kept.length > EVENT_HARD_CAP
    ? kept.slice(kept.length - EVENT_HARD_CAP)
    : kept;
  return { ...store, events: capped };
}

// ── Recording offers ─────────────────────────────────────────────

/**
 * Append a surface-offer event for each candidate the pipeline
 * decided to expose this turn. State-snapshot is what I knew when
 * I offered — used later by reflection to correlate state with
 * outcome.
 *
 * Serialised through withLock so concurrent offers + tagger
 * runs can't lose data.
 */
export async function recordSurfaceOffers(
  candidates,
  stateSnapshot = {},
  nowMs = Date.now(),
  tomesDir = DEFAULT_TOMES_DIR,
) {
  if (!Array.isArray(candidates) || candidates.length === 0) return;
  return withLock(tomesDir, async () => {
    const store = await loadSurfaceEvents(tomesDir);
    for (const c of candidates) {
      if (!c?.id) continue;
      store.events.push({
        // The caller mints it when it means to score this very offer later.
        id:             c.offerId ?? randomUUID(),
        task_id:        c.id,
        task_label:     c.label,
        task_type:      c.type,
        stakes_tier:    c.stakesTier,
        confidence:     c.confidence,
        offered_at:     nowMs,
        state_snapshot: { ...stateSnapshot },
        // Did I say something about this in the turn it was offered? Answered
        // after the reply (said-check.js → tagRaised). null = the app doesn't
        // know. Distinct from `outcome`, how the TASK eventually closed.
        raised:         null,
        raised_at:      null,
        outcome:        null,
        outcome_at:     null,
      });
    }
    await saveSurfaceEvents(store, tomesDir);
  });
}

// ── Dedup lookup ─────────────────────────────────────────────────

/**
 * Return { taskId → { at, raised } } for the most-recent offer of each
 * task. `raised`: did I mention it then (true | false | null = the app
 * doesn't know). The dedup gate reads only `at`. Reminders left off the list
 * (noteStillInView) rest the same way. Read-only — no lock needed.
 */
export async function getRecentOfferInfo(tomesDir = DEFAULT_TOMES_DIR) {
  const store = await loadSurfaceEvents(tomesDir);
  const map = {};
  for (const e of store.events ?? []) {
    if (!e?.task_id) continue;
    const t = e.offered_at;
    if (typeof t !== 'number') continue;
    if (map[e.task_id] == null || t > map[e.task_id].at) {
      map[e.task_id] = { at: t, raised: e.raised ?? null };
    }
  }
  for (const [id, t] of Object.entries(store.in_view ?? {})) {
    if (typeof t === 'number' && !(map[id]?.at >= t)) map[id] = { at: t, raised: null };
  }
  return map;
}

/**
 * Reminders that ring by themselves aren't on my bring-up list any more
 * (0.14.187), so they're no offers. Silence triage reads the same rest times to
 * pick what it shows me, and it should see what it always saw: so when one would
 * have been on the list, that moment is kept here, apart from the offers.
 */
export async function noteStillInView(ids, nowMs = Date.now(), tomesDir = DEFAULT_TOMES_DIR) {
  if (!ids?.length) return;
  return withLock(tomesDir, async () => {
    const store = await loadSurfaceEvents(tomesDir);
    const kept = Object.entries(store.in_view ?? {}).filter(([, t]) => nowMs - t < IN_VIEW_KEEP_MS);
    store.in_view = { ...Object.fromEntries(kept), ...Object.fromEntries(ids.map((id) => [id, nowMs])) };
    await saveSurfaceEvents(store, tomesDir);
  });
}

/**
 * What I had in view in the last day and haven't brought up yet: the newest
 * offer of each still open task, as [{ id, label, type, offerId }]. An item is
 * on my list for one turn and then rests, so I often get to it a few replies
 * later, or in a message of my own. Read-only.
 */
export async function getOpenOffers({ now = Date.now(), tomesDir = DEFAULT_TOMES_DIR } = {}) {
  const store = await loadSurfaceEvents(tomesDir);
  const newest = new Map();
  for (const e of store.events ?? []) {
    if (!e?.task_id || e.outcome || typeof e.offered_at !== 'number' || now - e.offered_at >= UNRESPONDED_THRESHOLD_MS) continue;
    if (!(newest.get(e.task_id)?.offered_at > e.offered_at)) newest.set(e.task_id, e);
  }
  return [...newest.values()].filter((e) => e.raised !== true)
    .map((e) => ({ id: e.task_id, label: e.task_label, type: e.task_type, offerId: e.id }));
}

// ── Raised tagger ────────────────────────────────────────────────

/**
 * Keep what the check after my reply found (said-check.js): did I bring this
 * one up? `verdicts` is [{ offerId, raised: true | false | null }], null for
 * "couldn't tell", which leaves the offer as it was. Each offer belongs to one
 * turn and keeps its first answer, except that a "no" becomes a "yes" when I
 * said it later while the offer was still open. Saying it once also settles the
 * older open offers of that task (RAISED_LATER): one mention is one mention.
 *
 * Until 0.14.187 this looked for a task's exact title in my reply, on the web
 * only. I hardly ever say a title word for word, so everything read as "never
 * brought up", and reflections drew conclusions from it.
 */
export async function tagRaised(verdicts, { now = Date.now(), tomesDir = DEFAULT_TOMES_DIR } = {}) {
  const known = new Map((verdicts ?? []).filter((v) => v?.offerId && typeof v.raised === 'boolean').map((v) => [v.offerId, v.raised]));
  if (!known.size) return { tagged: 0 };
  return withLock(tomesDir, async () => {
    const store = await loadSurfaceEvents(tomesDir);
    let tagged = 0;
    const said = [];
    for (const e of store.events) {
      if (!known.has(e.id)) continue;
      const yes = known.get(e.id);
      const later = yes && e.raised === false && !e.outcome;
      if (e.raised != null && !later) continue;
      e.raised = yes;
      e.raised_at = now;
      tagged += 1;
      if (yes) said.push(e);
    }
    for (const s of said) {
      for (const e of store.events) {
        if (e.task_id !== s.task_id || e.outcome || e.raised === true || !(e.offered_at < s.offered_at)) continue;
        e.outcome = OUTCOMES.RAISED_LATER;
        e.outcome_at = now;
      }
    }
    if (tagged) await saveSurfaceEvents(store, tomesDir);
    return { tagged };
  });
}

// ── Outcome tagger ───────────────────────────────────────────────

/**
 * Map Unruh schedule resolution → my outcome enum. Resolutions are
 * the source of truth for "did this task close, and how."
 */
function resolutionToOutcome(resolution) {
  switch (String(resolution || '').toLowerCase()) {
    case 'done':            return OUTCOMES.ENGAGED_AND_COMPLETED;
    case 'cancelled':       return OUTCOMES.CANCELLED;
    case 'carried_forward': return OUTCOMES.DEFERRED;
    case 'fired':           return OUTCOMES.FIRED;
    default:                return null;
  }
}

/**
 * A day on and still open: whose silence is it? A task I raised that went
 * nowhere is about my human. One I left out is about ME; mixing those up is how
 * a stretch where I didn't speak gets misread as my human withdrawing. An event
 * or a reminder never gets ticked off, and not knowing is neither.
 */
function unresolvedOutcome({ raised, task_type: type }) {
  if (raised === true) return type === 'event' || type === 'reminder' ? OUTCOMES.BROUGHT_UP : OUTCOMES.UNRESPONDED;
  return raised === false ? OUTCOMES.NOT_RAISED : OUTCOMES.COULDNT_TELL;
}

/**
 * Classify any untagged events against the current schedule state.
 * Pure code — no LLM. The current schedule comes from the same
 * temporal_context payload the chat turn already loaded, so this
 * adds zero MCP calls.
 *
 * Serialised through withLock so a concurrent recordSurfaceOffers
 * can't clobber tag writes.
 */
export async function tagOutcomes({ windowItems, now = Date.now(), tomesDir = DEFAULT_TOMES_DIR } = {}) {
  return withLock(tomesDir, async () => {
    const store = await loadSurfaceEvents(tomesDir);
    if (!store.events?.length) return { tagged: 0, skipped: 0 };

    const byId = new Map();
    for (const item of windowItems ?? []) {
      if (item?.id) byId.set(item.id, item);
    }

    let tagged = 0;
    let skipped = 0;
    let mutated = false;

    for (const ev of store.events) {
      if (ev.outcome) continue; // already tagged
      const item = byId.get(ev.task_id);
      let outcome = null;

      if (item && item.resolution) {
        outcome = resolutionToOutcome(item.resolution);
        // Where in its window the ward acted — recorded on the node at
        // resolve. Carried onto the outcome so reflection can learn whether
        // start-timing tracks with how things went.
        const wf = Number(item.payload?.window_fraction);
        if (Number.isFinite(wf)) ev.window_fraction = wf;
      } else if (now - (ev.raised === true ? Math.max(ev.offered_at, ev.raised_at ?? 0) : ev.offered_at) >= UNRESPONDED_THRESHOLD_MS) {
        // (My human gets the whole day from when I said it.)
        // Old enough to give up waiting, no resolution we can see.
        outcome = unresolvedOutcome(ev);
      } else {
        skipped += 1;
        continue;
      }

      if (outcome) {
        ev.outcome    = outcome;
        ev.outcome_at = now;
        tagged += 1;
        mutated = true;
      } else {
        skipped += 1;
      }
    }

    if (mutated) await saveSurfaceEvents(store, tomesDir);
    return { tagged, skipped };
  });
}

// ── Reflection inputs ────────────────────────────────────────────

/**
 * Return tagged outcomes whose outcome_at is after last_reflection_at.
 * Read-only — no lock needed. Before 0.14.187 an offer nobody had scored was
 * filed as "not raised"; read back, it says what it is.
 */
export async function getNewOutcomesSinceLastReflection(tomesDir = DEFAULT_TOMES_DIR) {
  const store = await loadSurfaceEvents(tomesDir);
  const since = typeof store.last_reflection_at === 'number'
    ? store.last_reflection_at
    : 0;
  return (store.events ?? [])
    .filter(e => e.outcome && e.outcome !== OUTCOMES.RAISED_LATER && typeof e.outcome_at === 'number' && e.outcome_at > since)
    .map(e => (e.outcome === OUTCOMES.NOT_RAISED && e.raised !== false ? { ...e, outcome: OUTCOMES.COULDNT_TELL } : e))
    .sort((a, b) => a.outcome_at - b.outcome_at);
}

/**
 * Should the next pondering tick run in reflection mode? Returns
 * true once enough new outcomes have accumulated to make patterns
 * visible. Threshold is intentionally conservative — one or two
 * outcomes is noise; reflection on noise produces noise in
 * what_lapses_cost.md.
 */
export async function shouldReflectNow({ minOutcomes = 5, tomesDir = DEFAULT_TOMES_DIR } = {}) {
  const fresh = await getNewOutcomesSinceLastReflection(tomesDir);
  return fresh.length >= minOutcomes;
}

/**
 * Mark a reflection as having happened — subsequent fresh-outcome
 * queries will only see events tagged AFTER this moment. Serialised
 * through withLock so it can't race a concurrent tagger run.
 */
export async function markReflected(nowMs = Date.now(), tomesDir = DEFAULT_TOMES_DIR) {
  return withLock(tomesDir, async () => {
    const store = await loadSurfaceEvents(tomesDir);
    store.last_reflection_at = nowMs;
    await saveSurfaceEvents(store, tomesDir);
  });
}


/**
 * One-shot id tidy (0.8.x overhaul): remap task_id fields through
 * `mapping` (old→new schedule node ids from Unruh's re-key) so offer-dedup
 * windows and reflection joins survive the id conversion.
 */
export async function rekeySurfaceEventIds(mapping = {}, tomesDir = DEFAULT_TOMES_DIR) {
  const store = await loadSurfaceEvents(tomesDir);
  let moved = 0;
  for (const e of store.events) {
    if (e?.task_id && mapping[e.task_id]) { e.task_id = mapping[e.task_id]; moved++; }
  }
  for (const id of Object.keys(store.in_view ?? {})) {
    if (mapping[id]) { store.in_view[mapping[id]] = store.in_view[id]; delete store.in_view[id]; moved++; }
  }
  if (moved) await saveSurfaceEvents(store, tomesDir);
  return { moved };
}

/**
 * One-time boot migration (§2). From 2026-09-07 until the path fix, outcomes
 * were written to src/pondering/tomes/.surface-events.json — a stray,
 * un-ignored file — while the canonical tomes/.surface-events.json froze. Fold
 * the stray file back into the canonical store: merge events deduped by `id`,
 * keep the newer `last_reflection_at`, then delete the stray so it can't merge
 * twice. Best-effort — never throws into boot; an absent stray file is a no-op.
 *
 * `strayDir` is injectable for tests; production uses the real pre-fix location.
 */
export async function migrateStraySurfaceEvents({
  tomesDir = DEFAULT_TOMES_DIR,
  strayDir = STRAY_TOMES_DIR,
} = {}) {
  // If the stray and canonical dirs coincide (shouldn't, but guard it), there is
  // nothing to move and deleting the file would destroy the live store.
  if (path.resolve(strayDir) === path.resolve(tomesDir)) return { migrated: 0 };
  const strayPath = eventsPathFor(strayDir);
  try { await fs.access(strayPath); }
  catch { return { migrated: 0 }; } // no stray file → nothing to do

  return withLock(tomesDir, async () => {
    let stray;
    try { stray = JSON.parse(await fs.readFile(strayPath, 'utf8')); }
    catch { return { migrated: 0 }; } // unreadable/corrupt → leave it, don't delete
    const canonical = await loadSurfaceEvents(tomesDir);
    const seen = new Set((canonical.events ?? []).map(e => e?.id).filter(Boolean));
    let migrated = 0;
    for (const e of (Array.isArray(stray.events) ? stray.events : [])) {
      if (!e?.id || seen.has(e.id)) continue; // dedupe by event id
      canonical.events.push(e);
      seen.add(e.id);
      migrated += 1;
    }
    // Keep whichever reflection watermark is newer so already-reflected stray
    // outcomes aren't re-processed.
    const a = typeof canonical.last_reflection_at === 'number' ? canonical.last_reflection_at : 0;
    const b = typeof stray.last_reflection_at === 'number' ? stray.last_reflection_at : 0;
    canonical.last_reflection_at = Math.max(a, b) || null;
    await saveSurfaceEvents(canonical, tomesDir);
    // Remove the stray file (and any .tmp sibling) so a later boot can't re-merge.
    try { await fs.rm(strayPath, { force: true }); } catch { /* best-effort */ }
    try { await fs.rm(strayPath + '.tmp', { force: true }); } catch { /* best-effort */ }
    console.log(`[surface-events] migrated ${migrated} stray event(s) from the pre-fix location into ${eventsPathFor(tomesDir)}`);
    return { migrated };
  });
}
