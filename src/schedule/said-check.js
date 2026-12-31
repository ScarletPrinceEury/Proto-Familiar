/**
 * said-check.js — did I really say it? (0.14.170)
 *
 * A "say" intention used to close by being shown to me on one turn. Most of the
 * ones closed that way were never said. Now, after a live reply to my human, the
 * app looks at the "say" ones that turn showed me:
 *
 *   - my words clearly carry it → done, with outcome 'said';
 *   - they share nothing with it → it stays, and comes up again;
 *   - in between → one small question to the model: which of these did I say?
 *
 * The code does the closing, so it never waits on me remembering a bookkeeping
 * call (CLAUDE.md prompt lesson 5: I asked the same question three times in one
 * chat because of that). When the question can't be answered, the ones in doubt
 * rest until our next conversation: asking twice in a row is the worse mistake.
 *
 * The same moment settles which of the things on my human's list I brought up
 * (0.14.187, the [Surface candidates] I had in view that turn). That's what my
 * reflections learn from, and it used to be a search for the exact title. It
 * rides the same question, so a turn never costs two. Here not knowing is fine:
 * the app keeps "couldn't tell", never "I kept quiet". Either side can fail
 * without the other noticing.
 *
 * An item is in view for one turn and then rests, so I often bring it up a few
 * replies later, or write first (a quiet moment, a warm reach-out). That counts
 * too (0.14.191): what I had in view in the last day is looked at whenever what
 * I say has a third of its title in it. Only a "yes" is kept there; not saying
 * it again is no news.
 */
import path from 'node:path';
import { REPO_ROOT } from '../../repo-root.js';
import { readSettingsSync } from '../../settings-store.js';
import { stripLlmTimestamps } from '../../message-sanitize.mjs';
import { substituteMacros } from '../../macros.js';
import { appendJsonl } from '../util/jsonl-log.js';
import { contentWords } from '../pondering/interest-plans.js';
import { getOpenOffers, tagRaised } from '../pondering/surface-events.js';
import { namesSome } from './schedule-words.js';

const EARLIER_MAX = 8;

// Words every ask is made of, on top of the shared filler list.
const ASKING = new Set(['ask', 'asking', 'tell', 'telling', 'human', 'once', 'lightly', 'gently', 'whether', 'them', 'they', 'her', 'his', 'him', 'she', 'you', 'your', 'have', 'has', 'does', 'did', 'share', 'bring', 'something', 'when', 'want']);
const words = (s) => new Set([...contentWords(s)].filter((w) => !ASKING.has(w)));

/** 'yes' | 'no' | 'maybe', from the words alone. Pure. */
export function saidByWords(what, reply) {
  const mine = words(what);
  const spoken = words(reply);
  let shared = 0;
  for (const w of mine) if (spoken.has(w)) shared += 1;
  if (!mine.size) return 'maybe';
  if (shared >= 4 && shared / mine.size >= 0.6) return 'yes';
  if (shared === 0 || (shared === 1 && mine.size >= 5)) return 'no';
  return 'maybe';
}

/**
 * Did I bring up something with this title? 'yes' | 'no' | 'maybe'. Words can't
 * say much here: titles are short, half of them everyday words, and often in
 * another language than the chat. So "yes" takes the whole title, and "no" only
 * goes for a reply with next to nothing in it. Pure.
 */
export function broughtUpByWords(label, reply) {
  const title = contentWords(label);
  const spoken = contentWords(reply);
  const shared = [...title].filter((w) => spoken.has(w)).length;
  if (title.size >= 2 && shared === title.size) return 'yes';
  if (title.size && !shared && spoken.size < 4) return 'no';
  return 'maybe';
}

export function buildSaidPrompt(items, reply, to = 'my human', offered = []) {
  if (offered.length) {
    const lists = [
      ...(items.length ? [`Things I had set aside to say or ask:\n${items.map((i) => `- (${i.id}) ${i.what}`).join('\n')}\n\n"said": the ones I actually said or asked just now, in whatever words. Touching the same subject isn't saying it.`] : []),
      `Things on my human's list:\n${offered.map((o) => `- (${o.id}) ${o.label}`).join('\n')}\n\n"brought_up": the ones I mentioned or asked about just now, in whatever words or language. A word that's in both by chance doesn't count.`,
    ];
    return `Here's what I just said to ${to}:\n"""\n${reply}\n"""\n\n${lists.join('\n\n')}\n\nI answer with only this JSON: {${items.length ? '"said": ["ids"], ' : ''}"brought_up": ["ids"]}. An empty list when it's none of them.`;
  }
  return `Here's what I just said to ${to}:\n"""\n${reply}\n"""\n\nThings I had set aside to say or ask:\n${items.map((i) => `- (${i.id}) ${i.what}`).join('\n')}\n\nWhich of them did I actually say or ask just now, in whatever words? Touching the same subject isn't saying it.\n\nI answer with only this JSON: {"said": ["the ids I said"]}`;
}

/** The ids it names, of the ones asked about. null when there's no answer to read. Pure. */
export function parseSaid(text, asked, key = 'said') {
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const got = JSON.parse(m[0])?.[key];
    if (!Array.isArray(got)) return null;
    const known = new Set(asked);
    return got.map(String).filter((id) => known.has(id));
  } catch { return null; }
}

/** Keep which of the offered ones I brought up. Never throws. For the log: ids by answer. */
async function keepBroughtUp(offered, before, verdict, d) {
  const ids = (list, v) => list.filter((o) => verdict.get(o.offerId) === v).map((o) => o.id);
  const later = before.filter((o) => verdict.get(o.offerId) === 'yes');
  try {
    await d.tagRaised([...offered, ...later].map((o) => ({ offerId: o.offerId, raised: { yes: true, no: false }[verdict.get(o.offerId)] ?? null })));
  } catch (err) { console.warn("[said-check] couldn't keep what I brought up:", err?.message ?? err); }
  return {
    ...(offered.length ? { brought_up: ids(offered, 'yes'), not_brought_up: ids(offered, 'no'), unclear: ids(offered, 'maybe') } : {}),
    ...(before.length ? { brought_up_later: later.map((o) => o.id) } : {}),
  };
}

/**
 * After a live turn: close the "say" ones this reply said, and score the ones
 * from my human's list I had in view. `reply` is all I said this turn, `shown`
 * and `offered` ({ id, label, offerId }) what the turn had in front of me,
 * `earlier` what I had in view in the last day (getOpenOffers).
 * Fire-and-forget from the turn paths; never throws.
 */
export async function settleSaidAfterTurn({ reply, shown, offered = [], earlier = [], to = 'my human', surface = 'web', sessionId = null, deps = {} } = {}) {
  try {
    const items = (Array.isArray(shown) ? shown : []).filter((i) => i?.id && i.closes === 'said');
    const inView = (Array.isArray(offered) ? offered : []).filter((o) => o?.id && o.offerId);
    const text = stripLlmTimestamps(String(reply ?? '')).trim();
    const before = (Array.isArray(earlier) ? earlier : [])
      .filter((o) => o?.id && o.offerId && !inView.some((v) => v.id === o.id) && namesSome(o.label, text)).slice(0, EARLIER_MAX);
    if ((!items.length && !inView.length && !before.length) || !text) return { said: [], left: [], resting: [] };
    const d = { ...(await defaults()), ...deps };
    const verdict = new Map(items.map((i) => [i.id, saidByWords(i.what, text)]));
    const unsure = items.filter((i) => verdict.get(i.id) === 'maybe');
    const raised = new Map([...inView, ...before].map((o) => [o.offerId, broughtUpByWords(o.label, text)]));
    const unsureOffers = [...inView, ...before].filter((o) => raised.get(o.offerId) === 'maybe');
    let answer = null;
    if (unsure.length || unsureOffers.length) {
      try {
        const settings = d.readSettings() || {};
        answer = await d.askModel(substituteMacros(buildSaidPrompt(unsure, text, to, unsureOffers), settings), settings);
      } catch (err) { console.warn('[said-check] could not ask:', err?.message ?? err); }
    }
    let scored = {};
    if (inView.length || before.length) {
      const named = parseSaid(answer, unsureOffers.map((o) => o.id), 'brought_up');
      if (named) unsureOffers.forEach((o) => raised.set(o.offerId, named.includes(o.id) ? 'yes' : 'no'));
      scored = await keepBroughtUp(inView, before, raised, d);
      if (!items.length) {
        await d.log({ surface, sessionId, ...scored, asked: unsureOffers.length });
        return { said: [], left: [], resting: [] };
      }
    }
    let resting = [];
    if (unsure.length) {
      const named = parseSaid(answer, unsure.map((i) => i.id));
      if (named) unsure.forEach((i) => verdict.set(i.id, named.includes(i.id) ? 'yes' : 'no'));
      else resting = unsure.map((i) => i.id);
    }
    const said = [];
    for (const { id } of items.filter((i) => verdict.get(i.id) === 'yes')) {
      const r = await d.complete({ id, outcome: 'said' });
      if (r?.ok !== false) { said.push(id); continue; }
      // Said, but still on the list: it rests, so I don't say it again next line.
      console.warn(`[said-check] said ${id}, but couldn't close it:`, r.error ?? 'unknown error');
      resting.push(id);
    }
    if (resting.length) await d.markSurfaced({ ids: resting, rest: true });
    const left = items.map((i) => i.id).filter((id) => verdict.get(id) === 'no');
    await d.log({ surface, sessionId, said, left, resting, ...scored, asked: unsure.length + unsureOffers.length });
    return { said, left, resting };
  } catch (err) {
    console.warn('[said-check] failed (nothing closed):', err?.message ?? err);
    return { said: [], left: [], resting: [], error: err?.message ?? String(err) };
  }
}

/**
 * The same look at a message of my own to my human, one they didn't write to me
 * first for. Fire-and-forget; never throws.
 */
export async function settleOwnMessage({ text, surface, deps = {} } = {}) {
  try {
    return await settleSaidAfterTurn({ reply: text, earlier: await (deps.openOffers ?? getOpenOffers)(), surface, deps });
  } catch (err) {
    console.warn('[said-check] failed on a message of my own:', err?.message ?? err);
    return { said: [], left: [], resting: [], error: err?.message ?? String(err) };
  }
}

// Loaded on use: these live in modules that import the turn path.
async function defaults() {
  const [{ completeIntention, markIntentionsSurfaced }, { askSmallModel }] = await Promise.all([
    import('../../thalamus.js'), import('../util/small-model.js'),
  ]);
  return {
    readSettings: readSettingsSync,
    askModel: (prompt, settings) => askSmallModel(prompt, settings, { where: 'said check', cue: '(checking what I just said)' }),
    complete: completeIntention,
    markSurfaced: markIntentionsSurfaced,
    tagRaised,
    log: (entry) => appendJsonl(path.join(REPO_ROOT, 'logs', 'said-events.jsonl'), entry),
  };
}
