/**
 * call-events.js — one line per finished piece of a call (0.14.167).
 *
 * The October calls where Eury heard "(static)" in place of my human left no
 * trace beyond the session log's text: nothing said how long each piece was,
 * how much of it was speech, which recogniser read it, or what got removed.
 * Each line here records that, and the outcome: turn, silence, noise, or
 * unheard (speech, but no words). No words are written here; the session log
 * holds what was said, at the same time.
 *
 * logs/voice-call-events.jsonl, rotated past 2 MB. GET /api/voice/call-events.
 * Off with PROTO_FAMILIAR_VOICE_CALL_LOG_DISABLED=1.
 */

import path from 'node:path';
import { REPO_ROOT } from '../../repo-root.js';
import { appendJsonl, readJsonlTail } from '../util/jsonl-log.js';

export const CALL_EVENTS_FILE = 'voice-call-events.jsonl';

export function callLogEnabled() {
  return process.env.PROTO_FAMILIAR_VOICE_CALL_LOG_DISABLED !== '1';
}

function fileFor(rootDir) { return path.join(rootDir || REPO_ROOT, 'logs', CALL_EVENTS_FILE); }

export async function logCallEvent(entry, { rootDir } = {}) {
  if (!callLogEnabled()) return false;
  return appendJsonl(fileFor(rootDir), entry);
}

export async function readCallEvents({ limit = 200, rootDir } = {}) {
  return readJsonlTail(fileFor(rootDir), { limit });
}
