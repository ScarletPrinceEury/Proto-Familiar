/**
 * Interests build up, and can become plans (D2 step 4, docs/known-issues-fix-plans.md).
 *
 * Two problems the logs showed. My own curiosities never built up weight: 460
 * of 503 were named exactly once, because the same pull came back in new words
 * ("lantern vs map", "lanterns imitating maps") and Unruh matches an
 * interest by its exact label. And none of my intentions ever referred to an
 * interest, so a pull that kept coming back had no road to a plan.
 *
 * Pure helpers (the pondering tick in server.js wires them):
 *   - matchInterestLabel: map a newly named pull onto an existing interest's
 *     exact label when they share enough content words, so its weight builds;
 *   - closestPulls: the few existing labels that sound closest to what I'm
 *     thinking about, shown in the ponder so I can reuse a name exactly;
 *   - planOfferFor: when the interest I'm pondering is my own and keeps coming
 *     back, and no open intention links to it yet, the ponder offers to turn it
 *     into a plan;
 *   - planIntentionFrom: the intention that plan becomes, linked by the
 *     interest's id (code adds the link; the model never types the id).
 */

// An interest whose effective weight is at least this keeps coming back: a
// pull named once weighs 1.0 and halves in about five days, so 1.5 means it
// was named at least twice lately. Tune from the data once reuse has run.
export const KEEPS_COMING_BACK_WEIGHT = 1.5;

// How much two labels must share (shared content words over all their content
// words) to be one thread. 0.6 came from replaying real history: at 0.5, two
// different ideas sharing two of four words merged, like "tea
// as ritual, not habit" would merge with "tea as habit, not taste": two ideas.
export const MATCH_SHARE = 0.6;

// Sources that mean the pull is mine, not a topic my human brought up.
const OWN_SOURCES = new Set(['pondering', 'familiar_tool']);

// Filler words that carry no topic. Kept short on purpose: over-broad matching
// merges distinct ideas (verification lesson 8).
const STOPWORDS = new Set([
  'a', 'an', 'and', 'or', 'the', 'of', 'as', 'at', 'in', 'on', 'to', 'for', 'with', 'from', 'by', 'into',
  'vs', 'versus', 'not', 'just', 'when', 'that', 'this', 'than', 'is', 'are', 'be', 'being', 'its', 'it',
  'my', 'their', 'our', 'what', 'how', 'why', 'who', 'about', 'under', 'over', 'between', 'without',
]);

/** The content words of a label: lowercase, no punctuation or filler, plural -s dropped. Pure. */
export function contentWords(label) {
  return new Set(String(label ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/[\s-]+/)
    .filter(w => w.length > 2 && !STOPWORDS.has(w))
    .map(w => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)));
}

function overlap(a, b) {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  const union = a.size + b.size - shared;
  return { shared, jaccard: union ? shared / union : 0 };
}

/**
 * The existing label a newly named pull is really a rewording of, or null.
 * The same content words (word order and plurals aside) always match. Otherwise
 * the two must share at least two content words and MATCH_SHARE of all their words,
 * so "lantern vs map" meets "lanterns imitating maps", while "lantern and
 * promise" stays its own thread. Best match wins; a tie goes to the heavier
 * interest. Pure.
 */
export function matchInterestLabel(label, existing) {
  const words = contentWords(label);
  if (!words.size) return null;
  let best = null;
  for (const it of Array.isArray(existing) ? existing : []) {
    const other = typeof it === 'string' ? it : it?.label;
    if (!other || typeof other !== 'string') continue;
    const theirs = contentWords(other);
    if (!theirs.size) continue;
    const { shared, jaccard } = overlap(words, theirs);
    const same = shared === words.size && shared === theirs.size;
    if (!same && (shared < 2 || jaccard < MATCH_SHARE)) continue;
    const score = same ? 2 : jaccard;
    const weight = Number(typeof it === 'object' ? it?.weight : 0) || 0;
    if (!best || score > best.score || (score === best.score && weight > best.weight)) {
      best = { label: other, score, weight };
    }
  }
  return best ? best.label : null;
}

/**
 * Up to `n` existing labels of my own pulls that share a content word with what
 * I'm thinking about, most shared first, then heaviest. Not the topic itself.
 * Pure.
 */
export function closestPulls(topic, interests, n = 5) {
  const words = contentWords(topic);
  if (!words.size) return [];
  const topicKey = String(topic ?? '').trim().toLowerCase();
  return (Array.isArray(interests) ? interests : [])
    .filter(i => i?.label && isOwnInterest(i) && i.label.trim().toLowerCase() !== topicKey)
    .map(i => ({ label: i.label, weight: Number(i.weight) || 0, shared: overlap(words, contentWords(i.label)).shared }))
    .filter(x => x.shared > 0)
    .sort((a, b) => b.shared - a.shared || b.weight - a.weight)
    .slice(0, n)
    .map(x => x.label);
}

/** Whether an interest is a pull of mine (pondering or my own tool), not my human's topic. Pure. */
export function isOwnInterest(interest) {
  const src = interest?.payload?.source ?? interest?.source;
  return OWN_SOURCES.has(String(src ?? ''));
}

/**
 * The plan offer for the interest I'm about to ponder, or null: it has to be
 * my own pull, it has to keep coming back, and no open intention may already
 * link to it (one plan at a time per thread). Pure.
 */
export function planOfferFor(picked, intentions, threshold = KEEPS_COMING_BACK_WEIGHT) {
  if (!picked?.id || !picked?.label || !isOwnInterest(picked)) return null;
  if (!(Number(picked.weight) >= threshold)) return null;
  const linked = (Array.isArray(intentions) ? intentions : []).some(i =>
    (i?.status ?? 'active') === 'active' && Array.isArray(i?.refs) && i.refs.includes(picked.id));
  return linked ? null : { id: picked.id, label: picked.label };
}

/**
 * My own projects waiting for free time (D2 step 5): active free_time
 * intentions not yet pondered today. `today` is my human's local date
 * (YYYY-MM-DD), the same frame Unruh stamps last_fired_date in. Pure.
 */
export function freeTimeProjectsFrom(intentions, today) {
  return (Array.isArray(intentions) ? intentions : []).filter(i =>
    i && i.id && typeof i.what === 'string' && i.what.trim()
    && (i.status ?? 'active') === 'active'
    && i.trigger?.kind === 'free_time'
    && i.last_fired_date !== today);
}

/**
 * The intention a plan from that ponder becomes: my own words, linked to the
 * interest by its id. `defaultTrigger` is what it gets when the ponder didn't
 * pick one. Null when there's nothing to keep. Pure.
 */
export function planIntentionFrom(raw, offer, defaultTrigger = { kind: 'free_time' }) {
  if (!offer?.id || !raw || typeof raw !== 'object') return null;
  const what = String(raw.what ?? '').trim();
  if (!what) return null;
  const refs = [offer.id, ...(Array.isArray(raw.refs) ? raw.refs.map(r => String(r).trim()).filter(Boolean) : [])]
    .filter((r, i, all) => all.indexOf(r) === i)
    .slice(0, 12);
  return {
    what,
    ...(raw.why ? { why: String(raw.why).trim() } : { why: `it keeps coming back to me (${offer.label})` }),
    refs,
    trigger: raw.trigger && typeof raw.trigger === 'object' ? raw.trigger : defaultTrigger,
    ...(raw.condition && typeof raw.condition === 'object' ? { condition: raw.condition } : {}),
    source: 'pondering',
  };
}
