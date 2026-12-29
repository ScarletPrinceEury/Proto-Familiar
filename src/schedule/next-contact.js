/**
 * Next-contact intentions come back (D2 step 1, docs/known-issues-fix-plans.md).
 *
 * An intention with an 'on_next_contact' trigger used to have no way back into
 * a conversation: Unruh's intentions_due skips that trigger, and nothing else
 * listed it, so I only saw one by opening my own list. Now, on a live turn in
 * my human's own room where they're the one speaking, enrich() asks Unruh's
 * temporal_context for the ones set before the current contact started and
 * shows them in a [Next time we talk] block. This module holds the small
 * pieces enrich() uses:
 *
 *   - when the current contact started (code works it out from my human's
 *     activity clock, never the model),
 *   - how many items a turn shows (the rest wait behind "+N more"),
 *   - which of the shown items are 'said'. Those close when my reply really says
 *     them (said-check.js, 0.14.170); a 'done' one stays until I mark it.
 *
 * Off-switch: PROTO_FAMILIAR_NEXT_CONTACT_DISABLED=1. Then no contact is passed,
 * Unruh lists nothing and closes nothing, and the block never renders.
 */

import { getLastUserActivity, contactSinceFor } from '../sessions/last-activity.js';

// How many next-contact items one turn shows (ward decision, 0.14.170: one or
// two at a time). Five at once closed five while I said one; two I can say.
export const NEXT_CONTACT_CAP = 2;
// How many of the queue a quiet moment's brief lists.
export const QUEUE_LIST_CAP = 5;

// An ask that names a day or a date goes before the ones that can wait.
const DATED = /\b(\d{4}-\d{2}-\d{2}|today|tonight|tomorrow|(mon|tues|wednes|thurs|fri|satur|sun)day|\d{1,2}(st|nd|rd|th)?\.? (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2})\b/i;
export const namesADay = (i) => DATED.test(`${i?.what ?? ''} ${i?.why ?? ''}`);

export function nextContactEnabled(env = process.env) {
  return env.PROTO_FAMILIAR_NEXT_CONTACT_DISABLED !== '1';
}

let _contactSinceOverride = null;

/** Tests only: fix the contact start (ms, null) or pass a function of nowMs. */
export function __setContactSinceForTest(value) {
  _contactSinceOverride = value === undefined ? null : { value };
}

/**
 * When the current contact started, in epoch ms, or null when it can't be
 * known (an activity record from before contacts were tracked, mid-way through
 * a conversation). Never throws: a failed read means no contact this turn.
 */
export async function readContactSinceMs({ nowMs = Date.now(), getActivity = getLastUserActivity } = {}) {
  if (_contactSinceOverride) {
    const v = _contactSinceOverride.value;
    return typeof v === 'function' ? v(nowMs) : v;
  }
  try {
    return contactSinceFor(await getActivity(), nowMs);
  } catch (err) {
    console.error('[next-contact] reading the activity clock failed (no contact this turn):', err?.message ?? err);
    return null;
  }
}

/**
 * Split Unruh's list (already in order: this conversation's first, then the
 * ones that have come up least) into what this turn shows and how many wait.
 * Ones that name a day go first. Pure.
 */
export function capNextContact(items, cap = NEXT_CONTACT_CAP) {
  const all = Array.isArray(items) ? items.filter(i => i && i.id && i.what) : [];
  const list = [...all.filter(namesADay), ...all.filter(i => !namesADay(i))];
  return { shown: list.slice(0, cap), more: Math.max(0, list.length - cap) };
}

/** The ids of shown items that close by being said. Pure. */
export function saidIdsOf(shown) {
  return (Array.isArray(shown) ? shown : []).filter(i => i?.closes === 'said').map(i => i.id);
}

/**
 * The whole "next time we talk" queue, for a quiet moment to look over (D2
 * step 3): every open on_next_contact intention, oldest first. One that has come
 * up and wasn't said is still waiting. Returns the first `cap` and the total.
 * Pure; takes the list intention_list returns.
 */
export function nextContactQueueFrom(intentions, cap = QUEUE_LIST_CAP) {
  const open = (Array.isArray(intentions) ? intentions : [])
    .filter(i => i && i.id && i.what
      && (i.status ?? 'active') === 'active'
      && i.trigger?.kind === 'on_next_contact'
      && !i.last_fired_date)
    .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')));
  return { items: open.slice(0, cap), total: open.length };
}

// Sources that write intentions in my quiet moments, outside a conversation.
// A next-contact intention from one of these comes up the next time my human
// writes; one set in chat waits for the next conversation. Mirror of
// BACKGROUND_SOURCES in unruh/src/unruh/intention.py — keep the two in step.
export const BACKGROUND_SOURCES = Object.freeze(['pondering', 'reflection', 'noticing']);

/**
 * My pending tells (D2 step 2): things I noted in a quiet moment that I want to
 * say to my human, not yet said. Since step 2 they're 'said' next-contact
 * intentions in Unruh, not entries in the Ponderings tome. One definition for
 * every reader (warm reach-out's candidates, noticing's aging input), oldest
 * first. Pure; takes the list intention_list returns.
 */
export function pendingTellsFrom(intentions) {
  return (Array.isArray(intentions) ? intentions : [])
    .filter(i => i && i.id && i.what
      && (i.status ?? 'active') === 'active'
      && i.trigger?.kind === 'on_next_contact'
      && i.closes === 'said'
      && !i.last_fired_date
      && BACKGROUND_SOURCES.includes(i.source))
    .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')));
}

/**
 * Which of the tell ids a reach-out names get closed by it (0.14.164): only
 * ones that are really waiting tells right now (pendingTellsFrom). A made-up,
 * stale or already-closed id closes nothing and is reported back. Pure.
 * @returns {{ close: string[], notWaiting: string[] }}
 */
export function tellsToClose(ids, intentions) {
  const waiting = new Set(pendingTellsFrom(intentions).map(t => t.id));
  const asked = [...new Set((Array.isArray(ids) ? ids : [ids]).map(x => String(x ?? '').trim()).filter(Boolean))];
  return { close: asked.filter(id => waiting.has(id)), notWaiting: asked.filter(id => !waiting.has(id)) };
}
