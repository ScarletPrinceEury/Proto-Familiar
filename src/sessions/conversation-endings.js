// conversation-endings.js — the app's wiring for startNewConversation
// (cache-stable prompts, pass 3). server.js (Clear chat, the web's idle end,
// rollover) and the Discord gateway (the 6-hour rotation, `!new`) end
// conversations through these, so the handoff call, the memory hand-off and
// the ward pointer are built in one place.

import path from 'node:path';

import { REPO_ROOT } from '../../repo-root.js';
import { sessionSlugId } from '../../slug-ids.js';
import { readSettingsSync, connectionForFeature, primaryConnectionFrom } from '../../cerebellum.js';
import { enrich, recordHandoff, markHandoffConsumed } from '../../thalamus.js';
import { callProviderChat, familiarDeliberationMessages } from '../../llm-call.js';
import { resolveReasoningEffort, connectionReady } from '../../providers.js';
import { substituteMacros } from '../../macros.js';
import { enqueueSessionByDay } from '../memory/memorization.js';
import { writeSessionLog, appendSessionMessages } from './session-log.js';
import { getSessionBinding, setSessionBinding, WARD_PRIVATE_KEY } from './session-bindings.js';
import { startNewConversation, HANDOFF_WAIT_MS } from './new-conversation.js';
import { handoffNoteMessage } from './handoff.js';
import {
  rolloverLine, rolloverAppNote, rolloverFailedText, rolloverFailedNote, ROLLOVER_NOTE_TYPE,
} from './rollover.js';

export const LOGS_DIR = path.join(REPO_ROOT, 'logs');

/** handoffEnabled (default on). */
export function handoffEnabled(settings) {
  return settings?.handoffEnabled !== false;
}

/**
 * The handoff's model call: the note's prompt in my own voice, on the
 * 'handoff' feature connection (falls back to the primary). RULE A:
 * callProviderChat with a generous cap. null when no connection is ready.
 * `withIdentity` (my human's own conversation) puts my identity beside it; a
 * shared room's note is written from that room's transcript alone, so nothing
 * private can ride into it.
 */
export function handoffCaller(settings = readSettingsSync(), { withIdentity = true } = {}) {
  const conn = connectionForFeature(settings, 'handoff');
  if (!connectionReady(conn)) return null;
  let identity = withIdentity ? null : '';
  return async ({ body, cue }) => {
    if (identity === null) {
      identity = await enrich('', { staticOnly: true }).then((e) => e?.static ?? '').catch(() => '');
    }
    return callProviderChat({
      provider: conn.provider, apiKey: conn.apiKey, model: conn.model, baseUrl: conn.baseUrl,
      messages: familiarDeliberationMessages({ identity, body: substituteMacros(body, settings), cue }),
      temperature: 0.3, maxTokens: 4000, reasoningEffort: resolveReasoningEffort(conn), where: 'handoff',
    });
  };
}

/** Hand an ended conversation to memory (the queue the 6-hour rotation always used). */
export function memorizeEnded(settings = readSettingsSync()) {
  return async (session) => {
    const conn = primaryConnectionFrom(settings);
    if (!connectionReady(conn)) return;
    await enqueueSessionByDay({
      sessionId: session.sessionId, messages: session.messages,
      provider: conn.provider, apiKey: conn.apiKey, model: conn.model, baseUrl: conn.baseUrl,
      audienceTag: session.audienceTag ?? 'ward-private',
    });
  };
}

/** The log store calls, on the app's logs folder. */
export function logStore(logsDir = LOGS_DIR) {
  return {
    writeLog: (log, { merge = true } = {}) => writeSessionLog(log, { logsDir, merge }),
    appendNote: (sessionId, msg) => appendSessionMessages(sessionId, [msg], { logsDir }),
  };
}

/**
 * The deps startNewConversation needs for one conversation. `wardOwn` (my
 * human's own conversation) also keeps the Temporal editor's Unruh copy.
 */
export function endingDeps({ settings = readSettingsSync(), wardOwn = true, logsDir = LOGS_DIR } = {}) {
  return {
    ...logStore(logsDir),
    memorize: memorizeEnded(settings),
    callLLM: handoffCaller(settings, { withIdentity: wardOwn }),
    store: wardOwn ? (h) => recordHandoff(h) : null,
    consume: wardOwn ? (id) => markHandoffConsumed({ id }) : null,
    handoffOn: handoffEnabled(settings),
    timeZone: settings?.wardTimeZone || null,
  };
}

async function readLog(sessionId, logsDir) {
  if (!sessionId) return null;
  try {
    const { promises: fsp } = await import('node:fs');
    return JSON.parse(await fsp.readFile(path.join(logsDir, `${sessionId}.json`), 'utf8'));
  } catch { return null; }
}

/**
 * End my human's own conversation (the pointer the web chat and the Discord
 * DM share) and start the next. `oldSessionId` defaults to the pointer.
 * `makeFresh` lets the caller shape the new log (Discord sets its location).
 */
export async function newWardConversation({
  oldSessionId = null, reason = 'new', waitMs = HANDOFF_WAIT_MS, makeFresh = null,
  settings = readSettingsSync(), logsDir = LOGS_DIR,
} = {}) {
  const pointer = (await getSessionBinding(WARD_PRIVATE_KEY).catch(() => null))?.sessionId ?? null;
  const id = oldSessionId ?? pointer;
  const oldSession = await readLog(id, logsDir);
  return startNewConversation({
    oldSession, reason, waitMs,
    makeFresh: makeFresh ?? (() => {
      const at = new Date().toISOString();
      return { sessionId: sessionSlugId(), startedAt: at, endedAt: null, location: null, updatedAt: at };
    }),
    // The shared pointer moves only when the conversation ending is the one it
    // points at (or there's none): ending some other conversation (the Claude
    // Code bridge's, an older one) must not take my human's current one away.
    bind: (fresh) => (!pointer || pointer === id)
      ? setSessionBinding(WARD_PRIVATE_KEY, fresh.sessionId, { at: fresh.startedAt })
      : undefined,
    ...endingDeps({ settings, wardOwn: true, logsDir }),
  });
}

/**
 * Roll over a conversation that outgrew the model (pass 3b, Part D). My line
 * goes into the old conversation as this turn's reply (or, when tools already
 * ran, as the words of a turn that got cut off, so my handoff says what ran),
 * then the rollover note, then `startNext()` starts the fresh conversation,
 * which opens with my handoff. `wardOwn`: my line is written with my identity;
 * in a shared room it's the plain default. Never throws.
 *
 * @returns {Promise<{ok:true, line, toolsRan, next} | {ok:false, line, toolsRan, error, text}>}
 */
export async function rollOverConversation({
  oldSessionId, rec = null, model = null, provider = null, wardOwn = true,
  sizeTokens = null, messageCount = null, startNext,
  settings = readSettingsSync(), logsDir = LOGS_DIR,
}) {
  const line = await rolloverLine({ callLLM: wardOwn ? handoffCaller(settings) : null });
  const toolsRan = !!rec?.toolsRan;
  console.warn(`[rollover] ${oldSessionId ?? '(no conversation id)'} (${messageCount ?? '?'} messages, ~${sizeTokens ?? '?'} tokens) outgrew ${provider ?? '?'}/${model ?? '?'}; moving to a fresh conversation${toolsRan ? ' (tools had already run this turn)' : ''}`);
  try {
    if (rec) {
      if (toolsRan) { rec.setPartial(line); await rec.settle(); }
      else await rec.finish(line);
    } else if (oldSessionId) {
      await appendSessionMessages(oldSessionId, [{ id: `rollover-${Date.now().toString(36)}`, role: 'assistant', content: line, timestamp: new Date().toISOString() }], { logsDir });
    }
    if (oldSessionId) {
      await appendSessionMessages(oldSessionId, [handoffNoteMessage({ content: rolloverAppNote({ model }), noteType: ROLLOVER_NOTE_TYPE })], { logsDir });
    }
  } catch (err) {
    console.warn(`[rollover] couldn't record the line in ${oldSessionId}: ${err?.message ?? err}`);
  }
  let next = null;
  try { next = await startNext(); } catch (err) { next = { ok: false, error: err?.message ?? String(err) }; }
  if (!next?.ok) {
    const error = next?.error ?? 'unknown reason';
    console.warn(`[rollover] starting a fresh conversation failed: ${error}`);
    if (oldSessionId) {
      await appendSessionMessages(oldSessionId, [handoffNoteMessage({ content: rolloverFailedNote(error), noteType: 'rollover-failed' })], { logsDir }).catch(() => {});
    }
    return { ok: false, line, toolsRan, error, text: rolloverFailedText(error) };
  }
  console.log(`[rollover] ${oldSessionId} → ${next.session.sessionId} (handoff ${next.handoff})`);
  return { ok: true, line, toolsRan, next };
}
