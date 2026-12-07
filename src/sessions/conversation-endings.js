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
      temperature: 0.3, maxTokens: 4000, reasoningEffort: resolveReasoningEffort(conn),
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
  const id = oldSessionId ?? (await getSessionBinding(WARD_PRIVATE_KEY).catch(() => null))?.sessionId ?? null;
  const oldSession = await readLog(id, logsDir);
  return startNewConversation({
    oldSession, reason, waitMs,
    makeFresh: makeFresh ?? (() => {
      const at = new Date().toISOString();
      return { sessionId: sessionSlugId(), startedAt: at, endedAt: null, location: null, updatedAt: at };
    }),
    bind: (fresh) => setSessionBinding(WARD_PRIVATE_KEY, fresh.sessionId, { at: fresh.startedAt }),
    ...endingDeps({ settings, wardOwn: true, logsDir }),
  });
}
