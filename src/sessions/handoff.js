// handoff.js — the note that carries one conversation into the next
// (cache-stable prompts, pass 3, Part F; docs/cache-stable-prompts-build-spec.md).
//
// When a conversation ends, I write myself a short note: what I was in the
// middle of, what's still open, and what we went through. The next
// conversation opens with it as its first message, so it's in my history for
// the whole conversation (and cached after the first turn), not just one turn.
//
// What this fixes (checked 2026-12-05): only an open web page ever wrote one,
// from the last 12 messages, with a 400-token cap a thinking model spent on
// thinking, and a failure was dropped without a word.
//
//   - It reads the WHOLE conversation, tool runs collapsed to their records.
//     Too big for one call: code cuts it into parts, each part gets a short
//     summary (in order), and one more call writes the note from those. The
//     model never decides what to skip.
//   - The call comes in from the caller (RULE A: callProviderChat, a generous
//     cap, on the 'handoff' feature connection), so this module has no
//     provider code.
//   - A failure is never silent: the caller places handoffFailureNote instead.

import { collapseToolTurns, lastTurnRecord, isAppNote } from '../../message-sanitize.mjs';
import { sessionParts } from '../files/file-parts.js';

/** One call reads up to this much transcript; past it, it's read in parts. */
export const SINGLE_READ_CHARS = 48_000;
/** Part summaries run a few at a time (they come back in order regardless). */
const PART_CONCURRENCY = 3;
const MAX_LINE_CHARS = 300;
const MAX_LIST = 8;

export const HANDOFF_NOTE_TYPE = 'handoff';
export const HANDOFF_FAILED_NOTE_TYPE = 'handoff-failed';

/** Is this conversation worth a note? At least one exchange. */
export function worthAHandoff(messages) {
  const said = (Array.isArray(messages) ? messages : [])
    .filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content.trim());
  return said.some((m) => m.role === 'user') && said.some((m) => m.role === 'assistant');
}

/**
 * The model's answer → { active_intent, open_threads, covered } or null.
 * Liberal about fences and prose around the JSON.
 */
export function parseHandoffJSON(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const brace = s.match(/\{[\s\S]*\}/);
  if (brace) s = brace[0];
  let o;
  try { o = JSON.parse(s); } catch { return null; }
  const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_CHARS);
  const list = (v) => (Array.isArray(v) ? v : []).map(clean).filter(Boolean).slice(0, MAX_LIST);
  const out = { active_intent: clean(o?.active_intent), open_threads: list(o?.open_threads), covered: list(o?.covered) };
  if (!out.active_intent && !out.open_threads.length && !out.covered.length) return null;
  return out;
}

const NOTE_SHAPE = '{"active_intent": "...", "open_threads": ["..."], "covered": ["..."]}';
const NOTE_RULES = [
  `I answer with JSON only: ${NOTE_SHAPE}`,
  '- active_intent: what I was in the middle of, one plain sentence in my own words ("I was helping my human sort out the cat food order").',
  '- open_threads: anything still unfinished or unanswered, short phrases. Empty if nothing is.',
  '- covered: a few short lines on what we went through, in order.',
].join('\n');

/** The prompt for writing the note from the whole transcript. */
export function buildHandoffPrompt(transcript) {
  return [
    "I'm writing myself a short note for the next time we talk, so I can pick up where we left off. Below is the conversation that just ended. \"me\" is me.",
    '',
    NOTE_RULES,
    '',
    transcript,
  ].join('\n');
}

/** The prompt for one piece of a conversation too long to read at once. */
export function buildPartSummaryPrompt(text, n, total) {
  return [
    `I'm reading back a long conversation in pieces, to write myself a note for next time. This is piece ${n} of ${total}. "me" is me.`,
    '',
    'I jot down what happened in it, in order, as a few short plain lines. Anything still open at the end of the piece goes on a line starting "Open:". Plain text, no JSON.',
    '',
    text,
  ].join('\n');
}

/** The prompt for writing the note from the pieces' summaries. */
export function buildFromSummariesPrompt(summaries) {
  return [
    "I'm writing myself a short note for the next time we talk, so I can pick up where we left off. The conversation that just ended was long, so here are my notes on each piece of it, in order.",
    '',
    NOTE_RULES,
    '',
    summaries.map((s, i) => `Piece ${i + 1}:\n${String(s ?? '').trim() || '(nothing came back for this piece)'}`).join('\n\n'),
  ].join('\n');
}

/** The transcript as code renders it: tool runs collapsed to their records. */
export function handoffTranscript(session, { timeZone = null } = {}) {
  const messages = collapseToolTurns(Array.isArray(session?.messages) ? session.messages : [], { records: true })
    .filter((m) => !isAppNote(m) || m.noteType !== HANDOFF_NOTE_TYPE);   // last time's note isn't this conversation
  return sessionParts({ ...session, messages }, { timeZone });
}

async function inOrder(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Group a transcript's parts into chunks one call can read. Pure. */
export function chunkParts(parts, limit = SINGLE_READ_CHARS) {
  const chunks = [];
  let cur = [];
  let size = 0;
  for (const p of parts) {
    if (cur.length && size + p.text.length > limit) { chunks.push(cur); cur = []; size = 0; }
    cur.push(p);
    size += p.text.length;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/**
 * Write the note for a conversation that ended.
 * @param {object} p
 * @param {object} p.session   the ended session log ({sessionId, messages, …})
 * @param {Function} p.callLLM ({ body, cue }) => Promise<string>
 * @param {Function} [p.store] ({ intent, threads, sessionId }) => Promise<{ok, id?}>
 *                             (Unruh, for my human's own conversation)
 * @returns {Promise<{ok:true, handoff, storeId}|{ok:false, error}>} never throws
 */
export async function writeHandoff({ session, callLLM, store = null, timeZone = null }) {
  try {
    if (typeof callLLM !== 'function') return { ok: false, error: 'no model is set up for it' };
    if (!worthAHandoff(session?.messages)) return { ok: false, error: 'nothing to note', empty: true };
    const { header, parts } = handoffTranscript(session, { timeZone });
    const total = parts.reduce((n, p) => n + p.text.length, 0);
    let raw;
    if (total <= SINGLE_READ_CHARS) {
      raw = await callLLM({ body: buildHandoffPrompt([header, ...parts.map((p) => p.text)].filter(Boolean).join('\n\n')), cue: '(writing my note for next time)' });
    } else {
      const chunks = chunkParts(parts);
      const summaries = await inOrder(chunks, PART_CONCURRENCY, (chunk, i) => callLLM({
        body: buildPartSummaryPrompt(chunk.map((p) => p.text).join('\n\n'), i + 1, chunks.length),
        cue: '(reading back our conversation)',
      }).catch(() => ''));
      if (!summaries.some((s) => String(s).trim())) return { ok: false, error: 'no summary came back for any part' };
      raw = await callLLM({ body: buildFromSummariesPrompt(summaries), cue: '(writing my note for next time)' });
    }
    const handoff = parseHandoffJSON(raw);
    if (!handoff) return { ok: false, error: 'the note came back empty or unreadable' };
    let storeId = null;
    if (typeof store === 'function') {
      try {
        const r = await store({ intent: handoff.active_intent, threads: handoff.open_threads, sessionId: session.sessionId ?? null });
        storeId = r?.id ?? null;
      } catch { /* the Temporal editor's copy is a convenience; the note itself still lands */ }
    }
    return { ok: true, handoff, storeId };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 200) };
  }
}

function whenText(iso, timeZone) {
  const t = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(t)) return '';
  try {
    return new Date(t).toLocaleString('en-GB', { timeZone: timeZone || undefined, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch { return new Date(t).toISOString().slice(0, 16).replace('T', ' '); }
}

/**
 * The note as it opens the next conversation (an app note, noteType
 * 'handoff'). Code adds what a cut-off last turn ran, from its record.
 */
export function formatHandoffNote({ handoff, session, timeZone = null }) {
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  const endedAt = session?.endedAt ?? msgs[msgs.length - 1]?.timestamp ?? null;
  const when = whenText(endedAt, timeZone);
  const lines = [`[My note from our last conversation${when ? ` (it ended ${when})` : ''}:`];
  if (handoff.active_intent) lines.push(`What I was in the middle of: ${handoff.active_intent}`);
  if (handoff.open_threads.length) lines.push('Still open:', ...handoff.open_threads.map((t) => `- ${t}`));
  if (handoff.covered.length) lines.push('What we went through:', ...handoff.covered.map((t) => `- ${t}`));
  const lastIsCutOff = msgs.slice(-3).some((m) => isAppNote(m) && m.noteType === 'cut-off');
  if (lastIsCutOff) {
    const rec = lastTurnRecord([...msgs, { role: 'user' }]);
    lines.push(`The last turn got cut off.${rec ? ` ${rec}` : ''}`);
  }
  lines[lines.length - 1] += ']';
  return lines.join('\n');
}

/** The note in place of a handoff that couldn't be written (F.7). */
export function handoffFailureNote(reason) {
  return `[App note: I couldn't write my note about our last conversation (${String(reason || 'unknown reason').slice(0, 160)}). It's still in our history and going to memory.]`;
}

/** An app-note message for a conversation's record. */
export function handoffNoteMessage({ content, noteType, at = new Date(), id }) {
  return {
    id: id ?? `handoff-${Math.random().toString(36).slice(2, 10)}`,
    role: 'system', kind: 'app-note', noteType, content, timestamp: new Date(at).toISOString(),
  };
}
