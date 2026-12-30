// content-regate.js — Familiar-curated content-gating re-tag pass (ward-
// disclosure build spec, Phase B).
//
// The forward gate (Phase A) makes NEW ward-about-self facts content-gated. This
// pass brings the EXISTING ward-private history along — but with judgment, not a
// blind rule: the Familiar reviews its own private notes about my human and
// decides, per fact, which should be governed by the content rules (so the
// people my human granted a topic can know it) and which stay strictly private.
//
// Why the Familiar, not a mechanical bulk re-tag: it holds the context each fact
// needs, and "which of my people should be able to know this about me" is a
// judgment. Because this is DISCLOSURE — the one narrow cost the proactivity
// rules tell me to be genuinely careful about — three guardrails are structural
// here, not optional:
//   1. Conservative default: a fact I'm unsure about STAYS ward-private (the
//      parser fails closed to 'keep').
//   2. Ward-visible + revertible: every fact I open is written to the disclosure
//      notice my human reads, and can be reverted to private per-fact.
//   3. Ride existing requests, gate in code: candidates are code-selected
//      (ward-private, no recorded third-party subject, never a summary or a day's
//      journal), ONE batched LLM judgment per tick, and a reviewed-tracker so a
//      fact is judged once.
//   4. I judge whole notes (0.14.183). I used to get the first 500 characters, so
//      a week's summary was opened on its opening lines. What was opened that way
//      gets one second look (runOneRereadTick).
//   5. Somebody else's own business stays, a name alone doesn't lock anything, and
//      what that person said about themselves goes first (others-business.js).
//
// Pure functions carry the behaviour; the loop (content-regate-loop.js) injects
// I/O. The apply step reuses the existing updateMemoryById wrapper (audience +
// content_tag) — no new mutation surface.

import path from 'path';
import { fileURLToPath } from 'url';
import { promises as fsp, mkdirSync } from 'fs';
import { normalizeTag } from './content-tags.js';
import { familiarDeliberationMessages } from '../../llm-call.js';
import { AUDIENCE_TAG_WARD_OPEN, AUDIENCE_TAG_WARD_PRIVATE } from '../village/audience.js';
import { audienceForOthers, peopleInNote, readOthers } from '../village/others-business.js';
import { REMEMBER_CATEGORIES } from '../village/village.js';
import { withLock } from '../../thalamus.js';

import { REPO_ROOT } from '../../repo-root.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOMES_DIR = path.join(REPO_ROOT, 'tomes');
mkdirSync(TOMES_DIR, { recursive: true });

// Ids the Familiar has already judged (kept OR opened), and the ones my human set
// to private by hand, so none of them is judged again. A kept fact stays private
// forever unless the ward opens it by hand.
let REVIEWED_FILE = path.join(TOMES_DIR, '.content-regate-reviewed.json');
// Ids opened on their first lines that still wait for a second look. Written once,
// on the first tick that finds the store; empty from then on.
const REREAD_FILE = path.join(TOMES_DIR, '.content-regate-reread.json');
// Facts opened by this pass, waiting for my human to see (and revert if they
// want). Read by enrich() → the [Opened for sharing] line (takeDisclosureLine).
let DISCLOSURE_FILE = path.join(TOMES_DIR, '.disclosure-notices.json');
// Where my last turn with my human got to in that list, so the line can say
// what's new since (ward + Familiar decision 2026-12-05: a list that never
// flags what's new is one I learn to scroll past).
let DISCLOSURE_SEEN_FILE = path.join(TOMES_DIR, '.disclosure-seen.json');
/** Tests point the notice list (and its seen mark) at temp files. */
export function __setDisclosureFileForTest(file) { DISCLOSURE_FILE = file; DISCLOSURE_SEEN_FILE = `${file}.seen`; REVIEWED_FILE = `${file}.reviewed`; }

export const DEFAULT_BATCH_SIZE = 12;
// Notes go in whole. What bounds the prompt is how many: the batch closes once it
// holds this much, and one long note can fill it alone.
export const BATCH_CHARS = 24_000;
// Longer than this isn't one fact. It stays private without being looked at.
export const NOTE_MAX_CHARS = 40_000;
// What I was shown of a note before 0.14.183.
export const FIRST_LINES_CHARS = 500;

// ── Reviewed tracker ────────────────────────────────────────────────

export async function readReviewedIds() {
  try {
    const raw = await fsp.readFile(REVIEWED_FILE, 'utf8');
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch (err) {
    if (err?.code === 'ENOENT') return new Set();
    throw err;   // unreadable isn't "none": what my human put back would come up again
  }
}

async function writeReviewedIds(set) {
  const tmp = REVIEWED_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify([...set], null, 2), 'utf8');
  await fsp.rename(tmp, REVIEWED_FILE);
}

/** Add ids to the judged ones. Read and written in one go, so a tick that was
 *  thinking meanwhile doesn't drop what my human settled. */
const addReviewed = (ids, { read = readReviewedIds, write = writeReviewedIds } = {}) =>
  withLock('content-regate-reviewed', async () => write(new Set([...await read(), ...ids])));

/** Ids still to look at again, or null when that was never worked out. */
export async function readRereadIds() {
  try {
    const arr = JSON.parse(await fsp.readFile(REREAD_FILE, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;   // unreadable isn't "never": starting over would judge everything again
  }
}

export async function writeRereadIds(ids) {
  const tmp = REREAD_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(ids, null, 2), 'utf8');
  await fsp.rename(tmp, REREAD_FILE);
}

// ── Disclosure notices (ward-visible + revertible) ──────────────────

export async function readDisclosureNotices() {
  try {
    const raw = await fsp.readFile(DISCLOSURE_FILE, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

async function writeDisclosureNotices(list) {
  const tmp = DISCLOSURE_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8');
  await fsp.rename(tmp, DISCLOSURE_FILE);
}

/** Drop a notice once the ward has seen it (or reverted the fact). */
export async function clearDisclosureNotice(id) {
  const list = await readDisclosureNotices();
  const next = list.filter(n => n.id !== id);
  if (next.length !== list.length) await writeDisclosureNotices(next);
  return { ok: true, remaining: next.length };
}

// ── Reviewing what was opened (ward decision 2026-12-05) ────────────
// The notice used to list every opened fact on every turn with my human, as
// a to-do I was also told never to lead with, so it never settled and grew
// to dozens of entries. Now my human reviews the list in Knowledge → Opened
// for sharing, and I read a count. These are shared by that screen and by my
// acknowledge_disclosure / keep_memory_private tools.

/** The day a notice is about, YYYY-MM-DD. Old notices stored the memory's
 *  composite key (`2026-10-15_some-slug`) as their date. Pure. */
export function noticeDay(n) {
  for (const v of [n?.date, n?.openedAt]) {
    const m = typeof v === 'string' && v.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
  }
  return null;
}

/** A topic tag (or several, `a:x+b:y`) carries something sensitive. Pure. */
export function isSensitiveTopic(topic) {
  if (typeof topic !== 'string' || !topic.trim()) return true;   // untagged counts as sensitive
  return topic.split('+').some(t => !t.trim().endsWith(':open'));
}

/** The notices for my human's review: sensitive first, then newest first. Pure. */
export function disclosureReviewList(notices) {
  const items = (Array.isArray(notices) ? notices : [])
    .filter(n => n && typeof n.id === 'string')
    .map(n => ({
      id: n.id,
      brief: typeof n.brief === 'string' ? n.brief : '',
      topic: typeof n.topic === 'string' ? n.topic : 'general:sensitive',
      sensitive: isSensitiveTopic(n.topic),
      day: noticeDay(n),
      openedAt: typeof n.openedAt === 'string' ? n.openedAt : null,
    }));
  const t = (x) => x.openedAt ?? x.day ?? '';
  return items.sort((a, b) => (b.sensitive - a.sensitive) || t(b).localeCompare(t(a)));
}

/** Settle notices: my human saw them (or I told them). The facts stay opened.
 *  One read and one write for the whole set, so marking dozens at once from the
 *  review screen is a single change to the file. */
export async function markDisclosuresFine(ids) {
  const want = new Set((Array.isArray(ids) ? ids : [ids]).filter(id => typeof id === 'string' && id));
  if (!want.size) return { cleared: 0, failed: 0 };
  try {
    const list = await readDisclosureNotices();
    const next = list.filter(n => !want.has(n.id));
    if (next.length !== list.length) await writeDisclosureNotices(next);
    return { cleared: want.size, failed: 0, remaining: next.length };
  } catch {
    return { cleared: 0, failed: want.size };
  }
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const latestOpened = (notices) => notices.reduce((m, x) => (typeof x?.openedAt === 'string' && x.openedAt > m ? x.openedAt : m), '');

/**
 * The line I read on a turn with my human, in place of the whole list. A
 * count, how many are sensitive, where my human reviews them, the tool that
 * shows me the list, and, by name, anything opened since my last turn with
 * them. '' when nothing is waiting. Pure.
 */
export function formatDisclosureLine(notices, { seenThrough = null } = {}) {
  const list = disclosureReviewList(notices);
  if (!list.length) return '';
  const sensitive = list.filter(i => i.sensitive).length;
  const fresh = seenThrough ? list.filter(i => i.openedAt && i.openedAt > seenThrough) : [];
  const lines = [
    `[Opened for sharing] I've opened ${plural(list.length, 'fact')} about my human to their sharing rules, `
      + (sensitive ? `${sensitive} of them on sensitive topics.` : 'all everyday ones.')
      + ' They can go through them in Knowledge → Opened for sharing, and list_opened_facts shows me the list.',
  ];
  if (fresh.length) {
    lines.push(`New since my last turn with them (${fresh.length}):`);
    for (const i of fresh.slice(0, 3)) lines.push(`- ${i.brief} [${i.topic}] [id: ${i.id}]`);
    if (fresh.length > 3) lines.push(`- and ${plural(fresh.length - 3, 'more')}, in the list`);
  }
  return lines.join('\n');
}

/** The whole list, for my list_opened_facts tool: sensitive first, with ids. Pure. */
export function formatOpenedFactsList(notices, { which = 'all' } = {}) {
  const all = disclosureReviewList(notices);
  const list = which === 'sensitive' ? all.filter(i => i.sensitive) : all;
  if (!list.length) return which === 'sensitive' ? 'None of the facts I opened are on sensitive topics.' : "Nothing's waiting: I haven't opened anything my human hasn't gone through.";
  const row = (i) => `- ${i.brief} [${i.topic}]${i.day ? ` (${i.day})` : ''} [id: ${i.id}]`;
  const out = [`Facts about my human I've opened to their sharing rules (${list.length}${which === 'sensitive' ? ', sensitive only' : ''}):`];
  const sens = list.filter(i => i.sensitive), every = list.filter(i => !i.sensitive);
  if (sens.length) out.push('Sensitive topics:', ...sens.map(row));
  if (every.length) out.push('Everyday:', ...every.map(row));
  out.push('acknowledge_disclosure settles one (it stays open); keep_memory_private puts one back to just the two of us.');
  return out.join('\n');
}

async function readSeenThrough() {
  try {
    const d = JSON.parse(await fsp.readFile(DISCLOSURE_SEEN_FILE, 'utf8'));
    return typeof d?.seenThrough === 'string' ? d.seenThrough : null;
  } catch { return null; }
}

async function writeSeenThrough(iso) {
  const tmp = DISCLOSURE_SEEN_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify({ seenThrough: iso }), 'utf8');
  await fsp.rename(tmp, DISCLOSURE_SEEN_FILE);
}

/**
 * The line for this turn. On a live turn with my human (`markSeen`) it also
 * moves the seen mark to the newest notice, so next turn's "new" is only what
 * came after. With no mark yet (the first turn after the list became a line),
 * everything counts as seen: I'd been reading the full list all along.
 */
export async function takeDisclosureLine({ markSeen = false } = {}) {
  const notices = await readDisclosureNotices();
  if (!notices.length) return '';
  let seenThrough = await readSeenThrough();
  const newest = latestOpened(notices);
  if (!seenThrough) {
    seenThrough = newest || null;
    if (newest) await writeSeenThrough(newest).catch(() => {});
  }
  const text = formatDisclosureLine(notices, { seenThrough });
  if (markSeen && newest && newest > (seenThrough ?? '')) await writeSeenThrough(newest).catch(() => {});
  return text;
}

/** My human wants this one private: no notice left, and I don't judge it again.
 *  A fact that was open from the start was never judged, so without this it would
 *  come up as an ordinary private note and I might open it. */
export async function settlePrivate(id, { clear = clearDisclosureNotice } = {}) {
  await addReviewed([id]);
  await clear(id).catch(() => {});
}

/** Put one opened fact back to strictly private and settle its notice. */
export async function keepFactPrivate(id, { updateMemory, clear = clearDisclosureNotice } = {}) {
  if (!id || typeof id !== 'string') return { ok: false, error: 'no memory id' };
  if (typeof updateMemory !== 'function') return { ok: false, error: 'memory store unavailable' };
  const r = await updateMemory({ id, audience: AUDIENCE_TAG_WARD_PRIVATE });
  if (r?.ok === false) return { ok: false, error: r.error ?? 'update failed' };
  await settlePrivate(id, { clear }).catch((err) => console.warn('[regate] set private, but not marked as decided:', err?.message ?? err));
  return { ok: true };
}

// ── Selection (pure) ────────────────────────────────────────────────

/** Un-reviewed candidates, as many whole ones as fit. Pure. */
export function selectBatch(candidates, reviewedSet, batchSize = DEFAULT_BATCH_SIZE, maxChars = BATCH_CHARS) {
  const seen = reviewedSet instanceof Set ? reviewedSet : new Set(reviewedSet ?? []);
  const out = [];
  let chars = 0;
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c?.id || seen.has(c.id)) continue;
    const size = String(c.content ?? '').length;
    if (size > NOTE_MAX_CHARS) continue;
    if (out.length && chars + size > maxChars) break;
    out.push(c);
    chars += size;
    if (out.length >= Math.max(1, batchSize)) break;
  }
  return out;
}

// ── Circle summary for the prompt (pure) ────────────────────────────

/**
 * A compact "which of my people could see which topics" summary, so the Familiar
 * understands what opening a fact of a given topic actually exposes. Only circles
 * that grant at least one topic are listed (strangers/empty are dropped).
 */
export function summarizeCircles(registry, { emptyText = null } = {}) {
  const cats = registry?.categories ?? [];
  const lines = [];
  for (const c of cats) {
    const topics = c?.grants?.topics;
    if (!topics || typeof topics !== 'object') continue;
    const grants = Object.entries(topics)
      .filter(([t, l]) => normalizeTag(`${t}:${l}`))
      .map(([t, l]) => `${t}:${l}`);
    if (grants.length) lines.push(`  - "${c.name ?? c.id}" may see: ${grants.join(', ')}`);
  }
  if (lines.length) return lines.join('\n');
  return emptyText ?? '  (none of my human\'s circles are granted any topic yet — so opening a fact exposes it to no one until they grant a circle its topic.)';
}

// ── Prompt (first-person, conservative — written like I'd actually think) ──

export function buildRetagPrompt({ candidates = [], circlesSummary = '', registry = null } = {}) {
  const nameOf = (who) => (registry?.villagers ?? []).find((v) => v.id === who)?.name ?? who;
  const items = candidates.map((c, i) => {
    const content = String(c.content ?? '');
    const tag = c.content_tag ? ` [currently tagged ${c.content_tag}]` : ' [no content tag yet]';
    const when = c.date ? ` (${c.date})` : '';
    const people = peopleInNote(content, registry);
    const about = (c.about ?? []).map(nameOf).join(', ');
    return [`${i + 1}. id=${c.id}${when}${tag}`,
      ...(about ? [`   I saved it as being about: ${about}`] : []),
      ...(c.unsure_who ? ["   I wasn't sure who it's about when I saved it"] : []),
      ...(people ? [`   Names in it: ${people}`] : []),
      `   ${content}`].join('\n');
  }).join('\n\n');

  return `I'm going back through my own notes, the ones only my human and I can see. For each one: does it stay just ours, or can it go by my usual sharing rules?

If I open one, it goes by its topic from then on. The people my human trusts with that topic can hear it, and nobody else. If there's nobody like that, nobody hears it.

Who'd hear what:
${circlesSummary}

How I pick:
- Not sure? It stays ours. It's my human's private life.
- I open one when I think my human would be fine with those people knowing. Everyday stuff mostly is. Tender things, health, what's going on inside them: only when I'm sure it belongs with those people.
- Somebody else in it? Just being in there is fine. Sam came over for tea, Rowan goes by they, Juno's my friend: no harm done. But if it tells their own business (their health, money, love life, where they live, how to reach them, something they told us in confidence), it isn't mine to pass around.
- Topic wrong or missing? I fix it. The topic decides who hears it.

The notes, each one whole:

${items}

I answer with ONLY a JSON array, one object per note, nothing around it:
[{"id": "<the id>", "decision": "keep" | "open", "content_tag": "<topic>:<open|sensitive>", "others": [{"who": "<name>", "kind": "<kind>", "private": true | false}]}]
- decision: "keep" stays ours, "open" goes by the rules. A note I leave out stays ours.
- content_tag: only to set or fix the topic, like "medical:sensitive" or "general:open".
- others: when the note tells something about somebody besides my human and me, one entry for each of them. kind is what it tells about them: ${REMEMBER_CATEGORIES.join(', ')}. private is true when it's their own business or I can't tell, and false when it's harmless. Nobody like that in it? I leave others out.
- "never" behind a name is what that person doesn't want passed on. The app sticks to it, whatever I answer.`;
}

// ── Parse (fail-closed to keep) ─────────────────────────────────────

/** The array in my answer, or null when there's none to read. Pure. */
export function readDecisions(raw) {
  try {
    const arr = JSON.parse(String(raw ?? '').match(/\[[\s\S]*\]/)?.[0] ?? 'null');
    return Array.isArray(arr) ? arr : null;
  } catch { return null; }
}

/**
 * Parse the batched decision into a Map id → { decision, contentTag|null, others? }.
 * Fail-closed: anything unparseable, any unknown id, any decision that isn't a
 * clean "open" → treated as "keep" (stays private). A content_tag is applied
 * only when it normalises to a real topic:level; otherwise dropped.
 */
export function parseRetagDecision(raw, validIds) {
  const valid = validIds instanceof Set ? validIds : new Set(validIds ?? []);
  const out = new Map();
  for (const d of readDecisions(raw) ?? []) {
    const id = d?.id;
    if (!id || !valid.has(id)) continue;
    const open = String(d?.decision ?? '').trim().toLowerCase() === 'open';
    let contentTag = null;
    if (d?.content_tag != null) {
      const norm = normalizeTag(d.content_tag);
      if (norm) contentTag = `${norm.topic}:${norm.level}`;
    }
    const others = readOthers(d.others);
    out.set(id, { decision: open ? 'open' : 'keep', contentTag, ...(others.length ? { others } : {}) });
  }
  return out;
}

// ── One tick (injectable I/O) ───────────────────────────────────────

const defaultMessages = ({ prompt }) => familiarDeliberationMessages({ body: prompt, cue: '(reviewing my private notes about my human)' });

/** Where a decision puts a note: 'ward-private', the content rules, or one circle. Pure. */
function placeFor(note, d, { registry, names }) {
  if (d?.decision !== 'open') return AUDIENCE_TAG_WARD_PRIVATE;
  return audienceForOthers(d.others ?? [], { about: note.about ?? [], registry, ...names });
}

/** The Village, or null when it can't be read. Without it nobody's own settings can be checked. */
async function villageFor(getRegistry) {
  try { return (await getRegistry?.()) ?? null; } catch { return null; }
}

/**
 * Run one re-tag tick. All I/O injected so tests drive every branch:
 *   getCandidates({ judged }) → { items: [{id, date, content, content_tag, category, about?}] },
 *                     without the ids in `judged`
 *   getRegistry()   → village registry (circles, and what people said about themselves)
 *   callLLM(messages) → raw text (the batched judgment)
 *   updateMemory({id, audience?, contentTag?}) → { ok }
 *   buildMessages({ prompt }) → provider messages (lets the loop add identity + macros)
 *   names → { userName, charName }, so neither of us counts as somebody else
 *   giveUp → an answer that can't be read settles the batch as "keep" (batchAfter)
 *
 * Returns { reason, reviewed, opened, kept, errors }. Never throws.
 */
export async function runOneRetagTick({
  getCandidates,
  getRegistry,
  callLLM,
  updateMemory,
  buildMessages = defaultMessages,
  batchSize = DEFAULT_BATCH_SIZE,
  giveUp = false,
  names = {},
  now = () => new Date().toISOString(),
  // State I/O — injected for isolated tests; defaults are the real dotfiles.
  readReviewed = readReviewedIds,
  writeReviewed = writeReviewedIds,
  readNotices = readDisclosureNotices,
  writeNotices = writeDisclosureNotices,
} = {}) {
  for (const [name, fn] of Object.entries({ getCandidates, callLLM, updateMemory })) {
    if (typeof fn !== 'function') throw new Error(`${name} is required`);
  }
  let cand, reviewedSet;
  try {
    reviewedSet = await readReviewed();
    cand = await getCandidates({ judged: [...reviewedSet] });
    if (cand?.ok === false) throw new Error(cand.error ?? 'memory store unavailable');
  } catch (err) { return { reason: 'candidates_failed', error: err?.message ?? String(err), reviewed: 0, opened: 0, kept: 0 }; }
  const candidates = Array.isArray(cand?.items) ? cand.items : (Array.isArray(cand) ? cand : []);
  if (!candidates.length) return { reason: 'no_candidates', reviewed: 0, opened: 0, kept: 0 };

  const batch = selectBatch(candidates, reviewedSet, batchSize);
  if (!batch.length) return { reason: 'all_reviewed', reviewed: 0, opened: 0, kept: 0 };

  const registry = await villageFor(getRegistry);
  if (!registry) return { reason: 'village_unavailable', reviewed: 0, opened: 0, kept: 0 };
  const prompt = buildRetagPrompt({ candidates: batch, circlesSummary: summarizeCircles(registry), registry });

  let text;
  try { text = await callLLM(buildMessages({ prompt })); }
  catch (err) { return { reason: 'llm_failed', error: err?.message ?? String(err), reviewed: 0, opened: 0, kept: 0 }; }

  // An answer cut off halfway isn't twelve times "keep": they'd stay shut for good.
  if (!giveUp && !readDecisions(text)) return { reason: 'no_answer', reviewed: 0, opened: 0, kept: 0 };
  const validIds = new Set(batch.map(c => c.id));
  const decisions = parseRetagDecision(text, validIds);

  const notices = await readNotices();
  let opened = 0, kept = 0;
  const errors = [], judged = [];
  for (const c of batch) {
    const d = decisions.get(c.id) ?? { decision: 'keep', contentTag: null }; // fail-closed
    try {
      const audience = placeFor(c, d, { registry, names });
      if (audience !== AUDIENCE_TAG_WARD_PRIVATE) {
        const r = await updateMemory({ id: c.id, audience, ...(d.contentTag ? { contentTag: d.contentTag } : {}) });
        if (r?.ok === false) { errors.push({ id: c.id, error: r.error ?? 'update failed' }); continue; }
        opened++;
        notices.push({
          id: c.id,
          brief: String(c.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
          topic: d.contentTag ?? c.content_tag ?? 'general:sensitive',
          date: noticeDay({ date: c.date }) ?? null,
          openedAt: now(),
        });
      } else {
        // Kept private. Still apply a corrected tag if given (harmless — stays
        // private — and improves accuracy for any future opening).
        if (d.contentTag && d.contentTag !== c.content_tag) {
          await updateMemory({ id: c.id, contentTag: d.contentTag }).catch(() => {});
        }
        kept++;
      }
    } catch (err) {
      errors.push({ id: c.id, error: err?.message ?? String(err) });
      continue;
    }
    judged.push(c.id); // open or keep → never re-judge
  }

  await addReviewed(judged, { read: readReviewed, write: writeReviewed });
  if (opened > 0) await writeNotices(notices);

  return { reason: 'reviewed', reviewed: batch.length, opened, kept, errors };
}

/**
 * How the next batch goes after `misses` answers in a row that couldn't be read:
 * half as many notes each time, down to one. One note that still gets no readable
 * answer stays private, so it can't hold up everything behind it. Pure.
 */
export function batchAfter(misses) {
  const batchSize = Math.max(1, Math.floor(DEFAULT_BATCH_SIZE / 2 ** misses));
  return { batchSize, giveUp: misses > 5 };
}

/**
 * A second look at what I opened before I got to read whole notes (0.14.183): the
 * ones longer than what I was shown. They stay open until I've looked. Summaries
 * and day journals go back to private without a question, because no topic fits
 * them. A note I'd keep now goes back too, and its notice with it. When the store,
 * the Village or my answer can't be read, nothing changes and the next tick tries
 * again.
 *
 *   getOpened() → { ok, items } the open notes longer than FIRST_LINES_CHARS, and summaries
 *
 * Returns { reason, looked, closed, left, errors }. Never throws.
 */
export async function runOneRereadTick({
  getOpened, getRegistry, callLLM, updateMemory,
  buildMessages = defaultMessages, batchSize = DEFAULT_BATCH_SIZE, giveUp = false, names = {},
  readReviewed = readReviewedIds, readReread = readRereadIds, writeReread = writeRereadIds,
  readNotices = readDisclosureNotices, writeNotices = writeDisclosureNotices,
} = {}) {
  const nothing = (reason, left) => ({ reason, looked: 0, closed: 0, left: left?.length ?? null, errors: [] });
  try {
    let left = await readReread();
    if (left && !left.length) return nothing('done', left);
    const got = await getOpened();
    if (got?.ok === false || !Array.isArray(got?.items)) return nothing('store_unavailable', left);
    const open = new Map(got.items.map((n) => [n.id, n]));
    if (!left) {
      const mine = await readReviewed();   // opened by this pass, not from the start
      left = [...open.keys()].filter((id) => mine.has(id));
    }
    left = left.filter((id) => open.has(id));   // the others were put back or deleted meanwhile
    await writeReread(left);
    if (!left.length) return nothing('done', left);

    const waiting = left.map((id) => open.get(id));
    const tooMuch = waiting.filter((n) => n.many_things || String(n.content ?? '').length > NOTE_MAX_CHARS);
    const batch = selectBatch(waiting.filter((n) => !tooMuch.includes(n)), null, batchSize);

    let decisions = new Map(), registry = null, reason = 'reread', error = null;
    if (batch.length) {
      registry = await villageFor(getRegistry);
      const text = registry ? await callLLM(buildMessages({
        prompt: buildRetagPrompt({ candidates: batch, circlesSummary: summarizeCircles(registry), registry }),
      })).catch((err) => { reason = 'llm_failed'; error = err?.message ?? String(err); return null; }) : null;
      if (!registry) reason = 'village_unavailable';
      else if (reason === 'reread' && !giveUp && !readDecisions(text)) reason = 'no_answer';
      else decisions = parseRetagDecision(text, new Set(batch.map((n) => n.id)));
    }
    // My human may have put one back while I was reading. That one's settled.
    const now = await getOpened();
    if (now?.ok === false || !Array.isArray(now?.items)) return nothing('store_unavailable', left);
    const stillOpen = new Set(now.items.map((n) => n.id));
    const looked = (reason === 'reread' ? [...tooMuch, ...batch] : tooMuch).filter((n) => stillOpen.has(n.id));

    const done = new Set(), closed = new Set(), topics = new Map(), errors = [];
    for (const n of looked) {
      const d = tooMuch.includes(n) ? null : decisions.get(n.id);
      const audience = placeFor(n, d, { registry, names });
      const contentTag = d?.contentTag && d.contentTag !== n.content_tag ? d.contentTag : null;
      if (audience !== AUDIENCE_TAG_WARD_OPEN || contentTag) {
        const r = await updateMemory({ id: n.id, ...(audience !== AUDIENCE_TAG_WARD_OPEN ? { audience } : {}), ...(contentTag ? { contentTag } : {}) })
          .catch((err) => ({ ok: false, error: err?.message ?? String(err) }));
        if (r?.ok === false) { errors.push({ id: n.id, error: r.error ?? 'update failed' }); continue; }
      }
      done.add(n.id);
      if (audience === AUDIENCE_TAG_WARD_PRIVATE) closed.add(n.id);
      else if (contentTag) topics.set(n.id, contentTag);
    }
    left = left.filter((id) => !done.has(id));
    await writeReread(left);
    if (closed.size || topics.size) {
      const list = await readNotices();
      await writeNotices(list.filter((x) => !closed.has(x.id)).map((x) => (topics.has(x.id) ? { ...x, topic: topics.get(x.id) } : x)));
    }
    return { reason, looked: done.size, closed: closed.size, left: left.length, errors, ...(error ? { error } : {}) };
  } catch (err) {
    return { ...nothing('failed'), error: err?.message ?? String(err) };
  }
}
