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
 */
import path from 'node:path';
import { REPO_ROOT } from '../../repo-root.js';
import { readSettingsSync } from '../../settings-store.js';
import { stripLlmTimestamps } from '../../message-sanitize.mjs';
import { substituteMacros } from '../../macros.js';
import { appendJsonl } from '../util/jsonl-log.js';
import { contentWords } from '../pondering/interest-plans.js';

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

export function buildSaidPrompt(items, reply, to = 'my human') {
  return `Here's what I just said to ${to}:\n"""\n${reply}\n"""\n\nThings I had set aside to say or ask:\n${items.map((i) => `- (${i.id}) ${i.what}`).join('\n')}\n\nWhich of them did I actually say or ask just now, in whatever words? Touching the same subject isn't saying it.\n\nI answer with only this JSON: {"said": ["the ids I said"]}`;
}

/** The ids it names, of the ones asked about. null when there's no answer to read. Pure. */
export function parseSaid(text, asked) {
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const got = JSON.parse(m[0])?.said;
    if (!Array.isArray(got)) return null;
    const known = new Set(asked);
    return got.map(String).filter((id) => known.has(id));
  } catch { return null; }
}

/**
 * After a live turn: close the "say" ones this reply said. `shown` is what the
 * turn had in front of me. Fire-and-forget from the turn paths; never throws.
 */
export async function settleSaidAfterTurn({ reply, shown, to = 'my human', surface = 'web', sessionId = null, deps = {} } = {}) {
  try {
    const items = (Array.isArray(shown) ? shown : []).filter((i) => i?.id && i.closes === 'said');
    const text = stripLlmTimestamps(String(reply ?? '')).trim();
    if (!items.length || !text) return { said: [], left: [], resting: [] };
    const d = { ...(await defaults()), ...deps };
    const verdict = new Map(items.map((i) => [i.id, saidByWords(i.what, text)]));
    const unsure = items.filter((i) => verdict.get(i.id) === 'maybe');
    let resting = [];
    if (unsure.length) {
      let named = null;
      try {
        const settings = d.readSettings() || {};
        named = parseSaid(await d.askModel(substituteMacros(buildSaidPrompt(unsure, text, to), settings), settings), unsure.map((i) => i.id));
      } catch (err) { console.warn('[said-check] could not ask:', err?.message ?? err); }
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
    await d.log({ surface, sessionId, said, left, resting, asked: unsure.length });
    return { said, left, resting };
  } catch (err) {
    console.warn('[said-check] failed (nothing closed):', err?.message ?? err);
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
    log: (entry) => appendJsonl(path.join(REPO_ROOT, 'logs', 'said-events.jsonl'), entry),
  };
}
