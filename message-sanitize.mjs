// LLM-generated timestamp patterns that must be stripped from any outgoing
// message before it reaches a human or a platform.  The model sees these in
// injected history and imitates them in its replies; only machine-set
// timestamps (from the message's own `timestamp` field) may be trusted.
//
// Both patterns stripped globally so they are removed wherever the LLM
// echoed them — accumulation at the head is the common case, but mid-prose
// echoes have also been observed.
//
// Browser-side mirror: public/app.js `stripDisplayTimestamps` — kept
// separate because the browser can't import server ESM modules.

import { stripDsmlToolCalls, dsmlInvokeNames } from './src/util/text-tool-calls.js';
import { effectiveName } from './src/util/effective-call.js';

const _TS_CHEVRON = /⫸\d{1,2}:\d{2}⫷\s*/g;   // web-chat format
const _TS_BRACKET = /\[\d{1,2}:\d{2}\]\s*/g;    // Discord / legacy web format

export function stripLlmTimestamps(text) {
  if (typeof text !== 'string') return text;
  return text.replace(_TS_CHEVRON, '').replace(_TS_BRACKET, '');
}

// ── Tool-call scaffolding is turn-internal, not conversational history ───────
//
// A turn that used tools is stored as several messages: an assistant "carrier"
// (often `content: null`, sometimes a mid-sentence preamble like "Let me check—")
// carrying `tool_calls`, then the `role:'tool'` results, then the final reply.
// That whole run is scaffolding for ONE reply. When it is re-injected verbatim
// as history on a LATER turn, the model reads its own past turns as `null`
// (the null carrier) or as a sentence that stops mid-thought (the preamble
// carrier, split from the answer it belonged to) — even though my human received
// the reply whole. Reported on both web and Discord (a null carrier renders as
// literal "[HH:MM] null" once a machine timestamp is prepended); unified sessions
// carry web-origin carriers onto the Discord side too.
//
// So before history reaches the model, collapse each tool-scaffolding run into
// the single clean assistant turn it represents: drop `role:'tool'` results,
// drop the `tool_calls` field, and MERGE a carrier with the reply it precedes so
// all the text my human actually saw survives as one coherent turn. Two
// genuinely independent assistant messages (e.g. proactive banners, with no
// tool_calls and no tool run between them) are never merged. Pure; tolerates a
// vision-era array `content` (keeps its text part).
//
// With `{ records: true }` (the live provider boundaries, 0.14.76), each turn
// that really ran tools also gets one app-written SYSTEM record right after it,
// built from the stored calls and results: "[App record of that turn: I called
// save_memory (ok).]". Without it, collapsing left every past action as nothing
// but my own sentence saying it happened — so over a long session my history
// taught me that writing "ran — ok" IS an action, and in the first identity
// review I started producing exactly that text with no call behind it. A turn
// that only narrated gets no record, so history shows the difference. A record
// is a system message (the model writes assistant text, not these), and it is
// never merged into an assistant turn.
export const TOOL_RECORD_PREFIX = '[App record of that turn:';

export function isToolRecord(m) {
  return !!m && m.role === 'system' && typeof m.content === 'string' && m.content.startsWith(TOOL_RECORD_PREFIX);
}

// A stored app note (src/sessions/turn-record.js, 0.14.106): a plain fact the
// app writes into a conversation, such as "that turn was cut off". It's a
// system message, so the model reads it in history; the web chat renders it as
// a muted line, and memorization skips it. Defined here so the history readers
// can tell it apart without importing the writer.
export const APP_NOTE_KIND = 'app-note';
export const CUT_OFF_NOTE_PREFIX = '[App note: that turn got cut off';
// The first wording (0.14.106) said "was cut off"; a note stored then still counts.
const CUT_OFF_NOTE_RE = /^\[App note: that turn (?:got|was) cut off/;

export function isAppNote(m) {
  return !!m && m.role === 'system' && m.kind === APP_NOTE_KIND && typeof m.content === 'string';
}

function resultLabel(result) {
  if (result == null) return 'no result came back';
  const s = String(typeof result === 'string' ? result : JSON.stringify(result)).replace(/\s+/g, ' ').trim();
  if (/^ok\b/i.test(s)) return 'ok';
  if (s.length <= 60) return `returned: ${s}`;
  const cut = s.slice(0, 60);
  const sp = cut.lastIndexOf(' ');
  return `returned: ${(sp > 30 ? cut.slice(0, sp) : cut).replace(/[\s,;:.]+$/, '')}…`;   // whole words, so the clip reads as a clip
}

// `withResults: false` names the calls only. In a shared room a record never
// carries returned text (0.14.106): a result can hold more than I said aloud
// there, and the room's audience may have changed since.
function describeCalls(calls, results, { withResults = true } = {}) {
  if (!withResults) return calls.map(c => c.name || '?').join(', ');
  return calls.map(c => `${c.name || '?'} (${resultLabel(results[c.id])})`).join(', ');
}

export function collapseToolTurns(messages = [], { records = false, recordResults = true } = {}) {
  if (!Array.isArray(messages)) return messages;
  const textOf = (m) => {
    const c = m?.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.find(p => p?.type === 'text')?.text ?? '';
    return '';
  };
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') { out.push(m); continue; }
    if (m.role === 'tool') {                            // tool results never re-enter history…
      const run = out[out.length - 1];
      if (run && run.role === 'assistant' && run._calls) run._results[m.tool_call_id] = m.content;  // …but the record keeps what they said
      continue;
    }
    if (m.role === 'assistant') {
      const isCarrier = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
      // A use_tool call is recorded as the tool it ran (tools at depth, pass 2).
      const calls = isCarrier ? m.tool_calls.map(tc => ({ id: tc?.id, name: effectiveName(tc) })) : [];
      // A call written out as DSML markup (text-tool-calls.js) never re-enters
      // history: a stored one would teach me that writing it is calling it.
      const text = stripDsmlToolCalls(textOf(m));
      const prev = out[out.length - 1];
      // Merge only within a tool-scaffolding run: the previous emitted turn was a
      // carrier, or this message is one. Never fold two standalone replies together.
      if (prev && prev.role === 'assistant' && (prev._carrier || isCarrier)) {
        prev.content = [prev.content, text].map(s => String(s ?? '').trim()).filter(Boolean).join('\n\n');
        prev._carrier = isCarrier;   // still mergeable mid-run; sealed once a plain final lands
        if (calls.length) { prev._calls = [...(prev._calls ?? []), ...calls]; prev._results ??= {}; }
        continue;
      }
      const { tool_calls, ...rest } = m;               // drop tool_calls from history
      out.push({ ...rest, content: text, _carrier: isCarrier, ...(calls.length ? { _calls: calls, _results: {} } : {}) });
      continue;
    }
    out.push(m);                                        // user / system / anything else
  }
  const withRecords = [];
  for (const m of out) {
    withRecords.push(m);
    if (records && m && m.role === 'assistant' && m._calls?.length) {
      withRecords.push({ role: 'system', content: `${TOOL_RECORD_PREFIX} I called ${describeCalls(m._calls, m._results, { withResults: recordResults })}.]` });
    }
  }
  return withRecords
    .map(m => {
      if (!m || typeof m !== 'object') return m;
      // Drop the internal merge/record markers AND `moodTag` (mood-send, §6,
      // INVARIANT T1). A mood tag is metadata for the Mood tracker + the
      // memorization calibration corpus ONLY — it must never reach a live provider
      // prompt. This is THE provider-history boundary (web /api/chat + Discord),
      // so stripping here guarantees a tagged message's assembled payload is
      // byte-free of it, whatever a client sends (belt to the client's suspenders).
      // `audienceTag` (the room a message was sent in, C2) is memory bookkeeping
      // too, never for a provider.
      const { _carrier, _calls, _results, moodTag, audienceTag, ...rest } = m;
      return rest;
    })
    .filter(m => !(m && m.role === 'assistant' && !String(m.content ?? '').trim()));
}

/**
 * Tool calls written INTO a reply as text (0.14.86). Some models, some of the
 * time, write the call out instead of making it — `<tool_call>{"name": …}`, a
 * `{"name": "save_memory", "arguments": …}` blob, `save_memory({…})`. Nothing
 * runs, and it reads like it did. Only shapes prose doesn't produce count, so
 * an ordinary sentence that mentions a tool never trips it. Returns the tool
 * names found, in order, unique ('a tool' when the shape has no name). Pure.
 */
export function findTextToolCalls(text) {
  const s = String(text ?? '');
  if (!s) return [];
  const found = [];
  const add = (n) => { const name = String(n ?? '').trim() || 'a tool'; if (!found.includes(name)) found.push(name); };
  const nameIn = (chunk) => (chunk.match(/"name"\s*:\s*"([A-Za-z_][\w.-]*)"/) || chunk.match(/<function=([A-Za-z_][\w.-]*)>/) || [])[1];
  for (const m of s.matchAll(/<tool_call>([\s\S]*?)(<\/tool_call>|$)/gi)) add(nameIn(m[1]));
  for (const m of s.matchAll(/<function=([A-Za-z_][\w.-]*)>/g)) add(m[1]);
  for (const m of s.matchAll(/\{\s*"name"\s*:\s*"([A-Za-z_][\w.-]*)"\s*,\s*"(arguments|parameters)"\s*:/g)) add(m[1]);
  for (const m of s.matchAll(/^\s*(?:functions\.)?([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\(\s*\{/gm)) add(m[1]);
  for (const n of dsmlInvokeNames(s)) add(n);   // DeepSeek's own markup (text-tool-calls.js)
  return found;
}

/**
 * One line for the CURRENT turn's end-of-context anchor: what my previous turn
 * actually ran, read from the stored history (raw, before collapse). `messages`
 * ends with the current user message. '' when there's no previous turn yet.
 * The truth arrives at the start of the next turn from the record, not from my
 * memory of what I meant to do (0.14.76). A turn that was cut off says so
 * (0.14.106), and `results: false` (a shared room) names the calls only.
 */
export function lastTurnRecord(messages = [], { results: withResults = true } = {}) {
  if (!Array.isArray(messages)) return '';
  const userIdx = [];
  messages.forEach((m, i) => { if (m?.role === 'user') userIdx.push(i); });
  if (userIdx.length < 2) return '';
  const from = userIdx[userIdx.length - 2] + 1;
  const to = userIdx[userIdx.length - 1];
  const turn = messages.slice(from, to);
  if (!turn.some(m => m?.role === 'assistant')) return '';
  const calls = [];
  const results = {};
  const written = [];
  const cutOff = turn.some(m => m?.role === 'system' && typeof m.content === 'string' && CUT_OFF_NOTE_RE.test(m.content));
  for (const m of turn) {
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) calls.push({ id: tc?.id, name: effectiveName(tc) });
    }
    if (m?.role === 'assistant' && typeof m.content === 'string') {
      for (const n of findTextToolCalls(m.content)) if (!written.includes(n)) written.push(n);
    }
    if (m?.role === 'tool') results[m.tool_call_id] = m.content;
  }
  // A call written out as text, with no real call of that name, didn't run;
  // said plainly so I can make it for real (0.14.86).
  const ran = new Set(calls.map(c => c.name));
  const textOnly = written.filter(n => !ran.has(n));
  const note = (textOnly.length
    ? ` My reply had ${textOnly.join(', ')} written out as text, which doesn't run it.`
    : '') + (cutOff ? ' It got cut off before I finished.' : '');
  // Plain facts, not an audit voice (0.14.83): it rides nearly every turn.
  return calls.length
    ? `[Last turn, tools used: ${describeCalls(calls, results, { withResults })}.${note}]`
    : `[Last turn: no tools used.${note}]`;
}

// The dynamic-context depth: how many turns from the END the dynamic block sits,
// so it rides just above the freshest exchange (where it's most salient) while
// the stable prefix above it stays byte-identical for the provider's prefix
// cache. Pure — reads a settings object, clamps [1,50], defaults 4. Shared by
// the web turn (server.js) and the Discord turn (discord-gateway.js) so both
// surfaces place the block identically.
export function resolveDynamicDepth(settings) {
  const d = parseInt(settings?.thalamusDynamicDepth, 10);
  if (Number.isFinite(d) && d >= 1 && d <= 50) return d;
  return 4;
}

// Insert `dynamicContent` as a system message `depth` positions from the end of
// `messages`, leaving the array stable above that point for the provider's
// prefix cache. Returns the new array plus the actual index used (so an inspector
// can show where it landed). Pure.
//
// Two clamps:
//   - lower bound `1` when there's a system message at index 0 — keeps the
//     dynamic injection BELOW the static prefix so the cache stays valid; `0`
//     otherwise (no leading system → no prefix to protect).
//   - upper bound is the array length — on a very short conversation `len - depth`
//     would go negative, so it's floored to the lower bound.
//
// No-op (messages unchanged, injectedAt=null) when dynamicContent is empty.
export function injectDynamicAtDepth(messages, dynamicContent, depth) {
  if (!dynamicContent) return { messages, injectedAt: null };
  const list = Array.isArray(messages) ? messages : [];
  const hasSystemAtStart = list.length > 0 && list[0]?.role === 'system';
  const minIdx = hasSystemAtStart ? 1 : 0;
  const injectedAt = Math.max(minIdx, list.length - depth);
  const dynamicMsg = { role: 'system', content: dynamicContent };
  return {
    messages: [...list.slice(0, injectedAt), dynamicMsg, ...list.slice(injectedAt)],
    injectedAt,
  };
}
