// rollover.js — a conversation that outgrows the model rolls over (cache-
// stable prompts, pass 3b, Part D; docs/cache-stable-prompts-build-spec.md §6).
//
// Ward decision (2026-12-05): a conversation too big for the model moves to a
// fresh one, and I say so in my own voice first. It's never a dead end, and
// never silent. The surfaces (web, Discord) call these; the new conversation
// itself comes from new-conversation.js, so it opens with my handoff note.
//
// RULE B: what my human sees is my line (or the plain default), then the new
// conversation; what I'm told is the app note in the old conversation and my
// handoff in the new one; the log names the conversation, its size and model.

/** The line when my own couldn't be written in time. */
export const ROLLOVER_DEFAULT_LINE = "One sec, this conversation's gotten too big for me to hold at once. I'm moving us to a fresh one and bringing a note of where we were.";
export const ROLLOVER_LINE_TIMEOUT_MS = 10_000;
export const ROLLOVER_NOTE_TYPE = 'rollover';

/**
 * Is this provider rejection "the request is longer than the model's
 * context"? A 400 or 413 whose body says so in one of the usual ways.
 */
export function isContextOverflow(status, body) {
  if (status !== 400 && status !== 413) return false;
  const text = typeof body === 'string' ? body : (() => { try { return JSON.stringify(body ?? ''); } catch { return ''; } })();
  return /context[_\s-]?(length|window|limit|size)|max(imum)?[_\s]context|too many tokens|token limit|(prompt|input|request|messages?)\b[^.]{0,30}\btoo (long|large)|(input|prompt|token)s?\b[^.]{0,30}\bexceed|exceed[^.]{0,30}\b(context|tokens?|model limit)|reduce the length of the (messages|input|prompt)/i.test(text);
}

/** A rough size for the log line (≈4 characters a token). */
export function approxTokens(messages) {
  let chars = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    const c = m?.content;
    chars += typeof c === 'string' ? c.length : (Array.isArray(c) ? c.reduce((n, p) => n + (typeof p?.text === 'string' ? p.text.length : 0), 0) : 0);
  }
  return Math.round(chars / 4);
}

export function buildRolloverLinePrompt() {
  return [
    "This conversation with my human has gotten too big for me to hold at once, so I'm moving us to a fresh one, and I'm bringing a note of where we were.",
    'I tell them that in one short line, the way I\'d actually say it. Just the line.',
  ].join('\n');
}

function cleanLine(text) {
  let s = String(text ?? '').replace(/^\s*["“']|["”']\s*$/g, '').replace(/\s+/g, ' ').trim();
  if (s.length > 400) s = `${s.slice(0, 399).trimEnd()}…`;
  return s;
}

/**
 * My line about the rollover: one small call (identity, no history, a short
 * budget). Slow, failed or empty → the plain default, so the rollover never
 * waits on it. `callLLM({ body, cue })` comes from the caller (RULE A).
 */
export async function rolloverLine({ callLLM = null, timeoutMs = ROLLOVER_LINE_TIMEOUT_MS } = {}) {
  if (typeof callLLM !== 'function') return ROLLOVER_DEFAULT_LINE;
  let timer;
  try {
    const out = await Promise.race([
      callLLM({ body: buildRolloverLinePrompt(), cue: '(this conversation got too big for me)' }),
      new Promise((r) => { timer = setTimeout(() => r(''), timeoutMs); timer.unref?.(); }),
    ]);
    return cleanLine(out) || ROLLOVER_DEFAULT_LINE;
  } catch {
    return ROLLOVER_DEFAULT_LINE;
  } finally { clearTimeout(timer); }
}

/** The app note the old conversation ends with (what I'm told). */
export function rolloverAppNote({ model = null } = {}) {
  return `[App note: this conversation got too big for the model${model ? ` (${model})` : ''} to read at once, so it carries on in a fresh one. My note about it opens the next conversation.]`;
}

/** What my human sees when the rollover itself failed (D.6): never a dead end. */
export function rolloverFailedText(reason) {
  return `This conversation has gotten too big for the model to read at once, and starting a fresh one automatically didn't work (${String(reason || 'unknown reason').slice(0, 160)}). Clear chat (or !new on Discord) starts a fresh one by hand; this conversation stays in the Sessions list and goes to memory either way.`;
}

/** The app note in the old conversation when the rollover failed. */
export function rolloverFailedNote(reason) {
  return `[App note: this conversation got too big for the model, and starting a fresh one didn't work (${String(reason || 'unknown reason').slice(0, 160)}). My human was told how to start one by hand.]`;
}
