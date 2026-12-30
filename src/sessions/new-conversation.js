// new-conversation.js — one way to end a conversation and start the next
// (cache-stable prompts, pass 3, Part C; docs/cache-stable-prompts-build-spec.md).
//
// Every ending goes through here: Clear chat and the idle end on the web,
// Discord's 6-hour rotation (my human's conversation and guild rooms), `!new`,
// and rollover. It:
//   1. stamps endedAt on the conversation that's ending;
//   2. hands it to memory (the same queue the rotation always used);
//   3. starts the fresh conversation and moves the pointer to it at once, so
//      a message on another surface lands in the new one, not the old;
//   4. writes the handoff (handoff.js) and puts it in the new conversation as
//      its first message, or the plain failure note if it couldn't be written.
// The caller waits for the note up to `waitMs`; past that it lands as soon as
// it's written (appended, so it never rewrites anything already said).
//
// Everything that touches a store comes in from the caller, so each surface
// keeps its own pointer (the shared ward pointer, the Discord room map) and
// tests drive the real thing with temp stores.

import {
  writeHandoff, formatHandoffNote, handoffFailureNote, handoffNoteMessage, worthAHandoff,
  HANDOFF_NOTE_TYPE, HANDOFF_FAILED_NOTE_TYPE,
} from './handoff.js';

export const HANDOFF_WAIT_MS = 30_000;

/**
 * @param {object}   p
 * @param {?object}  p.oldSession   the ending session's log (null: nothing to end)
 * @param {string}   p.reason       'clear' | 'idle' | 'rotation' | 'new' | 'rollover'
 * @param {Function} p.makeFresh    () => fresh session skeleton (sessionId, location, …)
 * @param {Function} p.bind         async (fresh) => void — moves this surface's pointer
 * @param {Function} p.writeLog     async (log, { merge }) => { ok }
 * @param {Function} p.appendNote   async (sessionId, message) => { ok }
 * @param {?Function} p.memorize    async (oldSession) => void
 * @param {?Function} p.callLLM     handoff.js's callLLM; null → no handoff (off / no model)
 * @param {?Function} p.store       handoff.js's store (my human's conversation only)
 * @param {?Function} p.consume     async (storeId) => void — the stored copy is placed, so it
 *                                  doesn't also ride the per-turn section
 * @param {boolean}  p.handoffOn    the handoffEnabled setting
 * @param {?string}  p.timeZone     the ward's zone, for the note's date
 * @param {number}   p.waitMs
 * @returns {Promise<{ ok, session, handoff: 'placed'|'failed'|'pending'|'off'|'none', settled: Promise }>}
 *   `session` includes the note when it landed within waitMs; `settled`
 *   resolves once the note (or the failure note) is in place.
 */
export async function startNewConversation({
  oldSession = null, reason = 'new', makeFresh, bind, writeLog, appendNote,
  memorize = null, callLLM = null, store = null, consume = null,
  handoffOn = true, timeZone = null, waitMs = HANDOFF_WAIT_MS, now = () => new Date(),
}) {
  const endingAt = now();
  // 1. The ending conversation gets its end stamp (merge: a turn that raced in keeps its place).
  if (oldSession?.sessionId && !oldSession.endedAt) {
    const msgs = Array.isArray(oldSession.messages) ? oldSession.messages : [];
    const last = msgs[msgs.length - 1]?.timestamp;
    oldSession = { ...oldSession, endedAt: last && Date.parse(last) <= endingAt.getTime() ? last : endingAt.toISOString() };
    const w = await writeLog(oldSession, { merge: true }).catch((err) => ({ ok: false, reason: err?.message }));
    if (!w?.ok) console.warn(`[sessions] couldn't stamp the end on ${oldSession.sessionId}: ${w?.reason ?? 'unknown'}`);
  }
  // 2. Memory.
  if (oldSession && typeof memorize === 'function' && worthAHandoff(oldSession.messages)) {
    Promise.resolve().then(() => memorize(oldSession))
      .catch((err) => console.warn(`[sessions] memorizing ${oldSession.sessionId} failed: ${err?.message ?? err}`));
  }
  // 3. The fresh conversation, with the pointer on it right away.
  const fresh = { ...makeFresh(), messages: [] };
  const created = await writeLog(fresh, { merge: true }).catch((err) => ({ ok: false, reason: err?.message }));
  if (!created?.ok) return { ok: false, error: `couldn't start the new conversation: ${created?.reason ?? 'the log write failed'}` };
  await bind(fresh);
  console.log(`[sessions] new conversation ${fresh.sessionId}${oldSession?.sessionId ? ` after ${oldSession.sessionId}` : ''} (${reason})`);

  // 4. The handoff, placed when it's written.
  const wantNote = handoffOn && oldSession && worthAHandoff(oldSession.messages);
  if (!wantNote) {
    return { ok: true, session: fresh, handoff: handoffOn ? 'none' : 'off', settled: Promise.resolve() };
  }
  let placedMsg = null;
  const settled = (async () => {
    const r = typeof callLLM === 'function'
      ? await writeHandoff({ session: oldSession, callLLM, store, timeZone })
      : { ok: false, error: 'no model is set up for it' };
    const msg = r.ok
      ? handoffNoteMessage({ content: formatHandoffNote({ handoff: r.handoff, session: oldSession, timeZone }), noteType: HANDOFF_NOTE_TYPE, at: now() })
      : handoffNoteMessage({ content: handoffFailureNote(r.error), noteType: HANDOFF_FAILED_NOTE_TYPE, at: now() });
    if (!r.ok) console.warn(`[sessions] handoff for ${oldSession.sessionId} not written: ${r.error}`);
    const a = await appendNote(fresh.sessionId, msg).catch((err) => ({ ok: false, reason: err?.message }));
    if (!a?.ok) { console.warn(`[sessions] couldn't place the handoff in ${fresh.sessionId}: ${a?.reason ?? 'unknown'}`); return 'failed'; }
    placedMsg = msg;
    if (r.ok && r.storeId && typeof consume === 'function') await Promise.resolve(consume(r.storeId)).catch(() => {});
    return r.ok ? 'placed' : 'failed';
  })().catch((err) => { console.warn(`[sessions] handoff failed: ${err?.message ?? err}`); return 'failed'; });

  let timer;
  const status = await Promise.race([
    settled,
    new Promise((r) => { timer = setTimeout(() => r('pending'), Math.max(0, waitMs)); timer.unref?.(); }),
  ]);
  clearTimeout(timer);
  return {
    ok: true,
    session: placedMsg ? { ...fresh, messages: [placedMsg] } : fresh,
    handoff: status,
    settled,
  };
}
