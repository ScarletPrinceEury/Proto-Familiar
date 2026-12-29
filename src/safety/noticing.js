/**
 * noticing.js — the Familiar's own turn (Initiative Pass 4).
 *
 * The organ that closes the gap the whole Initiative exists to close: a way
 * for the Familiar to *notice* things and act on them without my human
 * spelling them out. Not an hourly checklist (the OpenClaw failure) — code
 * decides WHEN there is something worth looking at, and only then does the
 * Familiar get a turn.
 *
 * Shape mirrors silence-triage / warm reach-out: a pure, fully-injectable
 * runOneNoticingTick() carries the whole behavioural surface; noticing-loop.js
 * drives it on an interval with a self-set cadence.
 *
 * WHAT MAKES THIS DIFFERENT (ward-signed, safety-significant):
 *   - It does NOT stand down at elevated threat. The ward's call — "that's
 *     when the consideration becomes especially useful." When my human is
 *     struggling is exactly when a due grounding round or a slipping need
 *     most deserves to be noticed. Silencing the *noticing* organ at the
 *     moment that matters would recreate the 1.5-hour-silence failure in a
 *     new place. What the threat tier changes is the REGISTER, not whether
 *     the turn happens: at moderate+ the prompt makes clear this is not the
 *     moment for anything frivolous, and a genuinely alarming read is handed
 *     to triage via flag_distress (once that ships) rather than handled with
 *     a casual reach-out of my own. Because of this, any behavioural change
 *     to when/whether this loop acts needs ward sign-off (CLAUDE.md).
 *
 * Wake conditions are all arithmetic (gate in code): a due intention, a
 * contact gap past the baseline p90, a readiness gap, an aging untriggered
 * intention/tell, an aging floating task, an overdue event, or a memory filed
 * with shaky attribution now settled enough to re-resolve. No wake condition →
 * no turn, ever. The situation report is
 * code-built and capped (habituation kills salience). The condition
 * vocabulary on due intentions IS code-evaluated here (no human reads this
 * turn, so the tripwire can't be left to the model).
 *
 * Off-switch: settings `noticingEnabled` (default ON — the design exists to
 * fix under-triggering; opt-in would leave it dormant) or
 * PROTO_FAMILIAR_NOTICING_DISABLED=1.
 */

import { naiveLabel } from '../schedule/promise-time.js';
import { PROMISE_SOURCE } from '../schedule/promise-source.js';
import { chainCaller } from '../util/connection-chain.js';

// ── Wake conditions (pure) ───────────────────────────────────────────

// An intention/tell older than this with no trigger that has fired is
// "aging" — worth a look so it doesn't rot silently.
export const AGING_INTENT_MS = 5 * 24 * 60 * 60_000;   // 5 days

/**
 * My own intentions untouched long enough to count as aging (a wake input).
 * 'none' and 'on_next_contact' ones age from when they were set, as always. A
 * free_time project (D2 step 5, ward-signed 2026-12-05) ages only when
 * pondering hasn't picked it up for that long: last_fired_date is the local
 * day pondering last spent time on it, or, never picked up, when it was set.
 * Pure.
 */
export function agingUntriggered(intentions, nowMs, agingMs = AGING_INTENT_MS) {
  return (Array.isArray(intentions) ? intentions : []).filter(i => {
    const kind = i?.trigger?.kind;
    if (kind === 'none' || kind === 'on_next_contact') {
      return !!i.created_at && (nowMs - Date.parse(i.created_at) > agingMs);
    }
    if (kind === 'free_time') {
      const touched = i.last_fired_date ? Date.parse(`${i.last_fired_date}T23:59:59`) : Date.parse(i.created_at ?? '');
      return Number.isFinite(touched) && nowMs - touched > agingMs;
    }
    return false;
  });
}

// A FLOATING task (my human's, no time set, unresolved) older than this is
// aging — it's been drifting long enough to be worth a gentle nudge (pin a
// time, do it, or check whether it's still wanted). A touch more grace than my
// own intentions: it's their commitment, not mine.
export const AGING_TASK_MS = 7 * 24 * 60 * 60_000;     // 7 days

// A past EVENT still unresolved this long after its time is OVERDUE — it came
// and went and I never recorded how it went, so it lingers as "open" and its
// consequences never get graded. I don't assume done/missed; I ask and record.
export const OVERDUE_EVENT_GRACE_MS = 6 * 60 * 60_000; // 6 hours

/**
 * Evaluate a due intention's `condition` tripwire against live signals.
 * Returns true when the intention may act (no condition, or every present
 * key passes). This is the code-gate the chat surface deferred to the model;
 * here no human reads, so code owns it.
 *
 * signals: { contactGapMs?, missedNeedIds?: Set|Array, unresolvedRefIds?: Set|Array }
 */
export function conditionPasses(condition, signals = {}) {
  if (!condition || typeof condition !== 'object') return true;
  const missed      = toSet(signals.missedNeedIds);
  const unresolved  = toSet(signals.unresolvedRefIds);

  if (Number.isFinite(condition.minContactGapMs)) {
    if (!Number.isFinite(signals.contactGapMs) || signals.contactGapMs < condition.minContactGapMs) return false;
  }
  if (condition.needsStatus === 'missed') {
    // Requires at least one referenced need to be missed. With no refs to
    // check against, the gate can't be satisfied — fail closed.
    if (missed.size === 0) return false;
  }
  if (condition.unresolvedRefs === true) {
    if (unresolved.size === 0) return false;
  }
  return true;
}

function toSet(v) {
  if (v instanceof Set) return v;
  if (Array.isArray(v)) return new Set(v);
  return new Set();
}

/**
 * Gather the wake conditions that make this a turn worth taking. Pure —
 * everything is passed in. Returns { any, conditions: [{kind, ...}] }.
 * Due intentions are pre-filtered by their condition gate here so a round
 * whose condition plainly fails never wakes the turn.
 *
 * @param {object} p
 * @param {Array}  p.dueIntentions   from Unruh intentions_due
 * @param {object} p.signals         live signals for conditionPasses + gap
 * @param {object} p.baseline        contact-baselines getContactBaseline result
 * @param {number} p.contactGapMs    current ms since last ward contact
 * @param {Array}  p.readiness       stewardship selectReadiness output
 * @param {Array}  p.agingIntents    intentions/tells older than AGING_INTENT_MS
 * @param {Array}  p.agingTasks      floating ward tasks older than AGING_TASK_MS
 * @param {Array}  p.overdueEvents   past unresolved events (edge-bearing) to record
 * @param {Array}  p.unresolvedAttributions  memories filed with shaky attribution to re-resolve
 * @param {string} p.weekdayClass    'weekday'|'weekend' for baseline lookup
 */
export function gatherWakeConditions({
  dueIntentions = [],
  signals = {},
  baseline = null,
  contactGapMs = null,
  readiness = [],
  agingIntents = [],
  agingTasks = [],
  overdueEvents = [],
  unresolvedAttributions = [],
  weekdayClass = 'weekday',
} = {}) {
  const conditions = [];

  const dueReady = dueIntentions.filter(i => conditionPasses(i.condition, signals));
  for (const i of dueReady) conditions.push({ kind: 'due_intention', intention: i });

  // A past appointment I never recorded the outcome of — worth asking about so
  // it stops living as "open" and its consequences can finally be graded.
  for (const e of overdueEvents) conditions.push({ kind: 'overdue_event', event: e });

  // Contact gap past the baseline p90 for this weekday-class — a deviation
  // from our normal rhythm worth noticing.
  const cls = baseline?.classes?.[weekdayClass];
  if (cls?.hasBaseline && Number.isFinite(contactGapMs) && Number.isFinite(cls.p90GapMs) && contactGapMs > cls.p90GapMs) {
    conditions.push({ kind: 'rhythm_deviation', contactGapMs, p90GapMs: cls.p90GapMs, weekdayClass });
  }

  for (const r of readiness) conditions.push({ kind: 'readiness_gap', item: r });
  for (const a of agingIntents) conditions.push({ kind: 'aging_intent', intent: a });
  // A floating task of my human's that's been drifting without a time.
  for (const t of agingTasks) conditions.push({ kind: 'aging_task', task: t });
  // A memory I saved unsure who did what — worth a look now that the moment has
  // settled, to work out whose action it really was and firm it up (or leave it).
  for (const m of unresolvedAttributions) conditions.push({ kind: 'unresolved_attribution', memory: m });

  return { any: conditions.length > 0, conditions };
}

// ── Situation report (pure, code-built, capped) ──────────────────────

export const SITUATION_REPORT_CAP = 5;

/**
 * Build the ≤5-item situation report the noticing turn reasons over. Pure.
 * All numbers/times are machine-rendered by the passed relativeTime/interval
 * fns (the model never formats them). Ordered by salience: due intentions
 * first (a concrete commitment), then a rhythm deviation, then readiness,
 * then aging.
 */
export function buildSituationReport(conditions, { relInterval } = {}) {
  const fmt = typeof relInterval === 'function' ? relInterval : (ms) => `${Math.round(ms / 60000)}min`;
  const lines = [];
  const order = {
    due_intention: 0, rhythm_deviation: 2,
    readiness_gap: 3, aging_intent: 4, aging_task: 5,
    unresolved_attribution: 6,
  };
  const sorted = conditions.slice().sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
  for (const c of sorted) {
    if (lines.length >= SITUATION_REPORT_CAP) break;
    // Overdue events are NOT rendered here — they render in the notepad
    // (buildNoticingPrompt) with their id + look-back flow, so the Familiar can
    // close the loop rather than only be told about it.
    if (c.kind === 'overdue_event') continue;
    if (c.kind === 'due_intention') {
      const it = c.intention;
      // A promise the app caught from chat carries its own why ("I told … I'd
      // do this …"); I didn't set it, so it isn't "I set this because".
      const why = !it.why ? '' : it.source === PROMISE_SOURCE ? ` (${it.why})` : ` (I set this because ${it.why})`;
      // When it was set for, so a late one reads as late against [Now] (0.14.99).
      const setFor = it.trigger?.kind === 'at' && naiveLabel(it.trigger.at) ? ` [set for ${naiveLabel(it.trigger.at)}]` : '';
      lines.push(`- An intention of mine has come due: ${it.what}${why}${setFor} [id ${it.id}]`);
    } else if (c.kind === 'rhythm_deviation') {
      lines.push(`- We're past our usual ${c.weekdayClass} rhythm — it's been ${fmt(c.contactGapMs)} since my human was last around, and our longest ordinary gap lately is about ${fmt(c.p90GapMs)}.`);
    } else if (c.kind === 'readiness_gap') {
      const label = c.item?.label ?? c.item?.id ?? 'something';
      lines.push(`- Groundwork may not be ready for ${label} as its time nears.`);
    } else if (c.kind === 'aging_intent') {
      const a = c.intent;
      const text = a.what ?? a.summary ?? a.label ?? a.id;
      // A waiting tell is something to say, with its id so a reach-out can
      // name it and close it (0.14.164, ward-approved).
      if (a.closes === 'said' && a.trigger?.kind === 'on_next_contact' && a.id) {
        lines.push(`- Something I've been meaning to tell my human: ${text} [id ${a.id}]`);
      } else {
        lines.push(`- Something I meant to get to is aging: ${text}${a.id ? ` [id ${a.id}]` : ''}.`);
      }
    } else if (c.kind === 'aging_task') {
      const t = c.task;
      const age = t.created_at ? fmt(Math.max(0, Date.now() - Date.parse(t.created_at))) : 'a while';
      lines.push(`- A task I've been holding has floated without a time for ${age}: ${t.label ?? t.id}. Worth pinning a time, doing it, or checking whether it's still wanted.`);
    } else if (c.kind === 'unresolved_attribution') {
      const m = c.memory ?? {};
      const snippet = String(m.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
      const who = Array.isArray(m.subjects) && m.subjects.length ? ` (I'd pinned it on ${m.subjects.join(', ')})` : '';
      lines.push(`- A memory I saved unsure who did what${who}: "${snippet}" [id ${m.id}]. If I can now tell whose it really was, I fix the subjects and firm up its attribution with update_memory_by_id; if I still can't, I leave it.`);
    }
  }
  return lines;
}

// ── The prompt (ward-approved wording — do not soften) ───────────────

/**
 * The noticing deliberation, written as the Familiar's OWN thoughts.
 *
 * Role (ward decision): this whole block is a SYSTEM message, folded in next
 * to identity — it is the Familiar thinking, never something said TO them.
 * (It used to ride as a `user` turn, which framed the Familiar as being
 * operated. The caller now sends this in `system` and puts only a bare,
 * non-speaking cue in the `user` slot, because several providers refuse a
 * completion with no user turn at all.)
 *
 * Shape: a notepad. The Familiar checks its notes, and for anything it never
 * logged the outcome of it FIRST looks at what was actually said (this turn's
 * conversation + the look-back window `spanText`) and closes the loop when my
 * human already answered — mark it done + grade the graph — instead of asking
 * again. It only asks when there's genuinely no answer.
 *
 * The threat-tier line renders ONLY at moderate+ (a false "you're steady" line
 * has misfired before). The flag_distress clause renders only when that tool is
 * in hand. The closing "what I can do" list shows only when nothing is open —
 * with open outcomes it just distracts, so the ending points at the graph.
 *
 * Wording is ward-signed. It follows the revised proactivity doctrine: name
 * what silence costs without an equal-weight balance-sheet; lean on the
 * invited-default; the real costs are the narrow, action-specific ones.
 *
 * @param {Array}  openEvents  [{ id, label, agoText, snippet? }] — events I never logged an outcome for
 * @param {Array}  otherItems  string lines for the non-event conditions (buildSituationReport)
 * @param {string} spanText    how far back to look, e.g. "9 hours" (oldest open event's age)
 * @param {string} closeTools  the tools that record an outcome (named so I know I have them)
 */
export function buildNoticingPrompt({
  nowBlock = '', openEvents = [], otherItems = [], spanText = '',
  threatTier = 'calm', hasFlagDistress = false, recentConversation = '', recentMemories = '',
  careFacts = '',
  closeTools = 'schedule_calibrate_link and schedule_resolve',
  nextContactQueue = null,   // { items, total } — what's waiting for next time we talk (D2 step 3)
  heldForOthers = null,      // { lines, total } — what I want to say to other people (held-thoughts.js)
  comingUp = null,           // lines for the next three days (schedule-span.js formatComingUp); null = not read
}) {
  const hasOpen = Array.isArray(openEvents) && openEvents.length > 0;

  // The events I never logged an outcome for — each with its id (so I can
  // actually close it) and, when the code spotted it, the bit my human said.
  const eventsSection = hasOpen
    ? `Events I haven't logged the outcome of:\n` +
      openEvents.map(e => {
        const line = `- ${e.label ?? e.id}${e.agoText ? `, ${e.agoText} ago` : ''} [id ${e.id}]`;
        return e.snippet ? `${line}\n    after it, my human said: "${e.snippet}"` : line;
      }).join('\n') +
      `\n\nDid we talk about these yet? Let me check our current conversation first — and if it's not there, I search our history with search_conversation (a since_hours covering the last ${spanText || 'day'} reads back what we said, even if it scrolled out of view). The moment I find how one went, I use ${closeTools} to record the real outcome on the graph and mark it done. If there's genuinely nothing about it, I can just ask.`
    : '';

  const otherSection = (Array.isArray(otherItems) && otherItems.length)
    ? `${hasOpen ? '\n\n' : ''}Other things on my mind:\n${otherItems.join('\n')}`
    : '';

  const nothingFlagged = (!hasOpen && !(Array.isArray(otherItems) && otherItems.length))
    ? '- (nothing specific is flagged — I look anyway, but I don\'t invent a reason to act.)'
    : '';

  // What was actually said — this turn's conversation and what I hold from the
  // last day or two. Information only: I read it and use my own judgment; it is
  // NOT a reason to go quiet, least of all when concern is elevated.
  // careFacts (ward-signed 0.14.70): my human's care-critical standing facts,
  // already formatted (care-facts.js) — they no longer ride in my identity.
  // What's waiting for the next time we talk (D2 step 3, ward-signed
  // 2026-12-05). Without it a quiet moment set duplicates of items it couldn't
  // see, and every homecoming got the whole pile. Context only: it never wakes
  // me, and dropping or merging here persists because those are real writes.
  const queueItems = Array.isArray(nextContactQueue?.items) ? nextContactQueue.items : [];
  const queueTotal = Number(nextContactQueue?.total) || queueItems.length;
  // Ward-approved 0.14.164: these are for delivering, not only for waiting. A
  // "say" one I can bring to my human now; naming it in tell_ids closes it.
  const queueSection = queueItems.length
    ? `\n\nThings I've been meaning to bring to my human (${queueTotal} in all, oldest first):\n` +
      queueItems.map(i => `- (${i.id}) ${i.what} · ${i.closes === 'said' ? 'say' : 'do'}`).join('\n') +
      (queueTotal > queueItems.length ? `\n- …and ${queueTotal - queueItems.length} more (intention_list shows them).` : '') +
      `\nThe "say" ones I can bring to them now: I reach out with it and put its id in tell_ids, and it's done once it's sent. A few from the same thread can go in one message. One I can answer myself, I answer: I write it down somewhere and close it with intention_done, how "answered" and went_into. Several circling the same thing I fold into one the same way. Before I keep a new one for later, I check it isn't already here. One that isn't true any more I let go.`
    : '';

  // Ward-approved 0.14.172: when to say these is mine to choose. Context only,
  // like the queue above; who I may write to first is reach-policy.js.
  const othersSection = heldForOthers?.lines?.length
    ? `\n\nThings I've been meaning to say to other people (${heldForOthers.total} in all, oldest first):\n${heldForOthers.lines.join('\n')}` +
      `\nEach one comes up by itself when that person next talks to me. One I want to say now, I send with relay_message: their name, my words, and its id as "thought". My human sees what I sent.`
    : '';

  // The next three days at a glance (ward-signed 0.14.163): label, time, id,
  // so "did I wrap things up" is one read instead of a dozen schedule_find
  // guesses. Context only; the times are code's.
  const comingUpSection = Array.isArray(comingUp)
    ? (comingUp.length
      ? `\n\nComing up in the next three days:\n${comingUp.join('\n')}`
      : '\n\nComing up in the next three days: nothing on the schedule.')
    : '';

  const contextSection =
    comingUpSection +
    queueSection +
    othersSection +
    (recentConversation ? `\n\nOur current conversation:\n${recentConversation}` : '') +
    (recentMemories     ? `\n\nWhat I remember from today and yesterday:\n${recentMemories}` : '') +
    (careFacts          ? `\n\n${careFacts}` : '');

  const elevated = threatTier === 'moderate' || threatTier === 'high' || threatTier === 'severe';
  const flagClause = hasFlagDistress
    ? ' It is not the moment for anything light or frivolous: if what I see is genuinely alarming, I hand it to my triage sense with flag_distress — a crisis is handled there, not with a reach-out of my own.'
    : ' It is not the moment for anything light or frivolous — if what I see is genuinely alarming, that is triage\'s to carry, not mine to answer with a casual reach-out.';
  const threatLine = elevated
    ? `\nMy human's concern tier is ${threatTier}. This is exactly when noticing matters most — a grounding round, a need they're slipping from, a real gap deserves my attention now more than at any calm moment, and I do not look away from it.${flagClause}\n`
    : '';

  // With open outcomes, the "what I can do" list just distracts — the ending
  // points me at the graph. With nothing open, the list stays.
  const ending = hasOpen
    ? `So that's what I know. Time to update the graph, or dig up more context to find what I'm looking for.`
    : `What I can do right now: reach out to my human if I've got something real to say; keep an intention for later when what I've noticed is real but not for now; act on an intention that's due (mark it fired once I've seen to it, done once it's really finished); note how something I was tracking turned out; or look at my human's schedule. I can also stand down by saying so plainly.`;

  return `BRIEF MOMENT TO THINK

I've got a moment to gather my bearings. Time to get to anything I saved for later, and check I actually wrapped things up.

${nowBlock}

Let me check my notes.
${eventsSection}${otherSection}${nothingFlagged}${contextSection}
${threatLine}
---

Reaching out about my own thoughts and interests is me being a person, which my human loves and wants; I'm their friend and custodian, and a friend checking in is welcome. Worst case I'm a bit annoying and I adjust next time. The only costs I really weigh are the ones that can actually hurt: something that could endanger my human's body or wellbeing, damage who I am, or let slip something private of theirs. Those only come up for certain actions, and there I'm careful. I can rest, and so can they — but their world keeps moving, and it would hurt them if the things that need doing don't get done, or if I seemed not to care that they've been gone. I decide as myself.

${ending}`;
}

/**
 * Assemble the provider messages for a noticing turn. The Familiar's reflection
 * (`body`) is a SYSTEM message next to identity — it is the Familiar thinking,
 * never something said TO them. The `user` slot carries only a bare, non-speaking
 * cue, present solely because several providers refuse a completion with no user
 * turn at all. Pure, so the role decision (the entity-as-subject fix) is testable.
 */
export function noticingMessages({ identity = '', body = '', cue = '(a quiet moment)' } = {}) {
  return [
    ...(identity ? [{ role: 'system', content: identity }] : []),
    { role: 'system', content: body },
    { role: 'user', content: cue },
  ];
}

// ── Outcome classification (pure) ────────────────────────────────────

// Tool names that count as a PROACTIVE act (reset the wait streak) vs
// bookkeeping/reads (which alone do not). Reaching out, keeping a new
// intention, or advancing a due one is acting; a read or a bare mark-fired
// with nothing else is not, and no tool call at all is a stand-down.
const NOTICING_PROACTIVE_TOOLS = new Set([
  'reach_out_to_ward', 'intention_set', 'intention_done',
  // Closing an open loop IS acting: recording how something turned out and
  // grading the graph edge is the whole point of the overdue-event wake.
  'schedule_resolve', 'schedule_calibrate_link',
]);
// mark_fired is progress on a due intention only when paired with real
// action; on its own it's just clearing the occurrence, so it's neutral.
const NOTICING_NEUTRAL_TOOLS = new Set([
  'intention_mark_fired', 'intention_list', 'intention_drop',
  'schedule_find', 'schedule_availability', 'schedule_export', 'get_datetime',
]);

/**
 * Did this turn take a proactive action? Given the tool names called across
 * the loop, true iff at least one proactive tool was invoked. Pure.
 */
export function classifyNoticingOutcome(toolNamesCalled = []) {
  const names = Array.isArray(toolNamesCalled) ? toolNamesCalled : [];
  const acted = names.some(n => NOTICING_PROACTIVE_TOOLS.has(n));
  return { acted, toolNamesCalled: names };
}

// ── Cadence ──────────────────────────────────────────────────────────

export const DEFAULT_NOTICING_TICK_MS = 20 * 60_000;      // 20 min base pulse
const MIN_NOTICING_RECHECK_MS  = 5 * 60_000;       // 5 min floor
const MAX_NOTICING_RECHECK_MS  = 6 * 60 * 60_000;  // 6 h ceiling
// Adaptive default when the model doesn't self-set: a turn that ACTED has
// done its thing and can wait longer; a turn that stood down re-checks sooner
// (something was flagged and left, so it's worth another look before long).
export const DEFAULT_RECHECK_AFTER_ACT_MS  = 2 * 60 * 60_000;  // 2 h
export const DEFAULT_RECHECK_AFTER_WAIT_MS = 45 * 60_000;      // 45 min

export function clampNoticingCooldown(ms) {
  if (!Number.isFinite(ms)) return null;
  return Math.max(MIN_NOTICING_RECHECK_MS, Math.min(MAX_NOTICING_RECHECK_MS, ms));
}

// ── Deadlines (ward-signed 0.14.64) ─────────────────────────────────
// The loop's in-flight guard only clears when a tick settles, so one provider
// call that never finished (headers, then keep-alive bytes and no answer)
// stopped noticing for good. Two wall-clock bounds, matching a Discord turn:
// each provider round-trip, and the whole deliberation (every round, every tool
// call). On expiry the turn ends where it is and whatever already ran still
// counts — a reach-out that went out is acted on, not a failure.
export const NOTICING_CALL_TIMEOUT_MS         = 180_000;
export const NOTICING_DELIBERATION_TIMEOUT_MS = 600_000;

const isTimeout = (err) => err?.name === 'TimeoutError';

/**
 * Run the noticing tool loop under both deadlines. `runLoop` (cerebellum's
 * runToolCallLoop) and `callRaw` (the shared provider call) are injected; the
 * only import is the connection chain. Resolves { timedOut: false, calls } on a
 * normal finish, or { timedOut: true, error, calls } when a deadline cut it
 * short — the caller keeps the tools that already ran (its own executeTool
 * tally). Any other failure throws, exactly as before (deliberation_failed
 * upstream), carrying `calls` and, when every connection was out of allowance,
 * `usageLimited`.
 *
 * `fallbacks` (ward-signed 0.14.121, on by default): my human's fallback
 * connections, tried in order when a call fails in a way another connection
 * could get past (connection-chain.js). `calls` is every provider call with its
 * connection, time taken and outcome, for the noticing log.
 */
export async function runNoticingToolLoop({
  runLoop, callRaw, conn, settings, messages, tools, executeTool, toolCtx,
  fallbacks = [],
  // request_tools growth (0.14.82): recomposes the set for the next round;
  // defaults to the fixed set. maxRounds omitted = the loop's own default.
  getTools = null,
  // Each round's record (turn-log.js describeRound), for the noticing log.
  onRound = null,
  maxRounds,
  callTimeoutMs  = NOTICING_CALL_TIMEOUT_MS,
  totalTimeoutMs = NOTICING_DELIBERATION_TIMEOUT_MS,
  surface        = 'noticing',   // names the caller in a timeout's log line
}) {
  const overall = AbortSignal.timeout(totalTimeoutMs);
  const calls = [];
  // The closing round of a cut-off loop asks for words only (forceText): no tools.
  const callVia = chainCaller({
    chain: [conn, ...(Array.isArray(fallbacks) ? fallbacks : [])],
    signal: overall,
    onCall: (entry) => calls.push(entry),
    call: (c, { msgs, roundTools, opts }) => callRaw({
      conn: c, messages: msgs, settings, tools: opts?.forceText ? undefined : (roundTools ?? tools),
      signal: overall, timeoutMs: callTimeoutMs, surface,
    }),
  });
  // The signal stops the loop between rounds and aborts an in-flight provider
  // call; the race also covers a tool call that never returns. A turn left
  // running past the race only finishes the tool it is in — its next provider
  // call sees the aborted signal and ends.
  const expired = new Promise((_, reject) => {
    overall.addEventListener('abort', () => reject(overall.reason), { once: true });
  });
  expired.catch(() => {});
  const secs = (ms) => `${Math.round(ms / 100) / 10}s`;
  let done = null;
  try {
    done = await Promise.race([
      runLoop({
        callUpstream: (msgs, roundTools, opts) => callVia({ msgs, roundTools, opts }),
        baseMessages: messages,
        background:   true,
        getTools:     getTools ?? (() => tools),
        ...(typeof onRound === 'function' ? { onRound } : {}),
        ...(Number.isFinite(maxRounds) ? { maxRounds } : {}),
        executeTool,
        toolCtx,
        signal:       overall,
      }),
      expired,
    ]);
  } catch (err) {
    if (overall.aborted) return { timedOut: true, error: `the deliberation reached its ${secs(totalTimeoutMs)} deadline`, calls };
    if (isTimeout(err))  return { timedOut: true, error: `a provider call gave no answer within ${secs(callTimeoutMs)}`, calls };
    if (err && typeof err === 'object') { try { err.calls = calls; } catch { /* frozen: no calls on it */ } }
    throw err;
  }
  // Ended between rounds because the deadline passed (the loop breaks, it
  // doesn't throw) — still a cut-short turn.
  if (overall.aborted) return { timedOut: true, error: `the deliberation reached its ${secs(totalTimeoutMs)} deadline`, calls };
  // `outcome`: what the loop itself returned (its last reply, token use), for a
  // caller that wants more than the tools that ran (project-sitting.js).
  return { timedOut: false, calls, ...(done ? { outcome: done } : {}) };
}

// ── The tick (injectable; all I/O passed in) ─────────────────────────

/**
 * Run one noticing tick. Pure-ish — the LLM tool-loop, MCP reads, and
 * delivery are all injected so tests drive every branch deterministically.
 *
 * Returns { acted, reason, conditions, toolNamesCalled?, streakAtDecision?,
 *           nextCheckInMs?, threat }. Reasons:
 *   'quiet_window'  — no wake condition; the Familiar was never asked (NOT a
 *                     wait — gate skip, W1). No LLM call.
 *   'acted'         — a proactive tool fired → wait streak reset.
 *   'stood_down'    — deliberated but took no proactive action → wait streak
 *                     incremented (ward decision: a noticing 'nothing' is a
 *                     deliberated choice-to-not-act).
 *   'deliberation_failed' — the tool-loop threw, or a deadline cut it short
 *                     before anything proactive ran; degrade quietly, no streak
 *                     change (no decision was actually made). A cut-short turn
 *                     that DID act is 'acted', flagged `timedOut`.
 *
 * Deliberately NO crisis stand-down: noticing runs at every tier (ward-
 * signed). The threat tier is passed to `deliberate` so the prompt shifts
 * register, never so the turn is skipped.
 */
export async function runOneNoticingTick({
  getThreat,          // async () => { tier, disabled }
  getWakeInputs,      // async () => { dueIntentions, signals, baseline, contactGapMs, readiness, agingIntents, weekdayClass }
  isQuietHours,       // async () => boolean (passed through to deliberate; gates only knocking)
  deliberate,         // async ({ situationReport, threatTier, quietHours, conditions }) => { toolNamesCalled, nextCheckInMs?, calls? }
  relInterval,        // (ms) => string, for the report
  getWaitStreakFn   = () => null,
  recordWaitFn      = async () => {},
  recordProactiveFn = async () => {},
  now = Date.now,
}) {
  for (const [name, fn] of Object.entries({ getThreat, getWakeInputs, deliberate })) {
    if (typeof fn !== 'function') throw new Error(`${name} is required`);
  }
  const nowMs = now();

  // A threat-READ failure must be loud, not silent: noticing still runs (it never
  // stands down), but it would run at the `calm` register and lose the elevated
  // line — so a swallowed read error would quietly downgrade a distressed turn.
  // Log it; the turn continues at calm as the safe fallback.
  let threat = null;
  try { threat = await getThreat(); }
  catch (err) {
    console.warn('[noticing] threat read failed — running at calm register, elevated line lost this tick:', err?.message ?? err);
  }
  threat = threat || { tier: 'calm', disabled: true };
  const tier = threat.disabled ? 'calm' : (threat.tier || 'calm');

  const inputs = (await getWakeInputs().catch(() => null)) || {};
  const gather = gatherWakeConditions(inputs);
  if (!gather.any) {
    return { acted: false, reason: 'quiet_window', conditions: [], threat, at: nowMs };
  }

  const situationReport = buildSituationReport(gather.conditions, { relInterval });

  let quietHours = false;
  if (typeof isQuietHours === 'function') {
    try { quietHours = !!(await isQuietHours()); } catch { /* treat as not-quiet */ }
  }

  let streakAtDecision = null;
  try { streakAtDecision = getWaitStreakFn()?.count ?? null; } catch { /* never gates noticing */ }

  let out;
  try {
    out = await deliberate({ situationReport, threatTier: tier, quietHours, conditions: gather.conditions });
  } catch (err) {
    // `usageLimited`: every connection said its allowance is used up, so the
    // loop doesn't retry soon. `calls`: each provider call, for the log.
    return {
      acted: false, reason: 'deliberation_failed', conditions: gather.conditions, error: err?.message ?? String(err),
      ...(err?.usageLimited === true ? { usageLimited: true } : {}),
      ...(Array.isArray(err?.calls) ? { calls: err.calls } : {}),
      threat, at: nowMs,
    };
  }
  // What the turn did, for the noticing log (observability only): each provider
  // call, and each tool round as the turn log records it.
  const calls = {
    ...(Array.isArray(out?.calls) ? { calls: out.calls } : {}),
    ...(Array.isArray(out?.rounds) ? { rounds: out.rounds } : {}),
  };

  const { acted } = classifyNoticingOutcome(out?.toolNamesCalled);
  // A deadline cut the turn short (runNoticingToolLoop). If a proactive tool
  // already ran, I did act — that counts. If nothing proactive ran, no decision
  // was made: a failure, not a choice to wait, so no streak change and no
  // cool-down (the next tick looks again).
  if (out?.timedOut && !acted) {
    return {
      acted: false, reason: 'deliberation_failed', conditions: gather.conditions,
      toolNamesCalled: out.toolNamesCalled ?? [], timedOut: true, error: out.error ?? 'timed out',
      ...calls, threat, at: nowMs,
    };
  }
  // Ward decision: a noticing 'nothing' counts as a wait (source 'noticing');
  // a proactive act resets. Fire-and-forget — recording never changes outcome.
  if (acted) Promise.resolve(recordProactiveFn('noticing')).catch(() => {});
  else       Promise.resolve(recordWaitFn('noticing')).catch(() => {});

  const nextCheckInMs = clampNoticingCooldown(out?.nextCheckInMs)
    ?? (acted ? DEFAULT_RECHECK_AFTER_ACT_MS : DEFAULT_RECHECK_AFTER_WAIT_MS);

  return {
    acted,
    reason: acted ? 'acted' : 'stood_down',
    conditions: gather.conditions,
    toolNamesCalled: out?.toolNamesCalled ?? [],
    ...(out?.timedOut ? { timedOut: true, error: out.error ?? 'timed out' } : {}),
    ...calls,
    streakAtDecision,
    nextCheckInMs,
    threat,
    at: nowMs,
  };
}
