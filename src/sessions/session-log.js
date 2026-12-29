/**
 * session-log.js — write a conversation to logs/ so the ward can review it in
 * the Sessions tab, exactly like a web-chat log.
 *
 * Extracted when voice calls needed the same "land as a reviewable session"
 * behaviour the Discord gateway already had (the no-copy-paste rule: a second
 * consumer is the signal to share). Transport-neutral: the caller owns the log
 * SHAPE (sessionId, messages, audienceTag, provider, timestamps); this only
 * persists it, atomically (tmp + rename, so a crash mid-write never leaves a
 * half-file that would read as a corrupt session).
 *
 * The message shape a reviewable log wants: `{ id, role, content, timestamp }`
 * per message. `stampMessages` fills id/timestamp on plain `{role, content}`
 * turns (voice calls accumulate those) without disturbing ones that already
 * carry them (Discord turns do).
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { replaceFile, readFileSteady } from '../util/busy-file.js';

// ── Per-session write serialization ──────────────────────────────
// Web (server.js) and Discord (discord-gateway.js) run in the SAME node process
// and can both write the ward's unified session. An in-process promise-chain
// lock per sessionId serializes those writes so a read-merge-write from one
// surface can't interleave with the other's and drop a turn.
const _locks = new Map();
async function withSessionLock(sessionId, fn) {
  const prev = _locks.get(sessionId) ?? Promise.resolve();
  let release;
  const next = prev.then(() => new Promise((r) => { release = r; }));
  _locks.set(sessionId, next);
  await prev.catch(() => {});
  try { return await fn(); }
  finally {
    release();
    if (_locks.get(sessionId) === next) _locks.delete(sessionId);
  }
}

// Fields only the server writes on a stored message: `audienceTag`, the room a
// message was sent in when someone else was present (C2, 0.14.122). The page
// saves its own copy of the conversation and never carries them, so a save keeps
// the stored value instead of wiping it.
export const SERVER_OWNED_MESSAGE_FIELDS = Object.freeze(['audienceTag']);

/** `incoming`, with any server-owned field it lacks taken from `stored`. Pure. */
export function keepServerOwned(stored, incoming) {
  if (!stored || typeof stored !== 'object' || !incoming || typeof incoming !== 'object') return incoming;
  let out = incoming;
  for (const f of SERVER_OWNED_MESSAGE_FIELDS) {
    if (stored[f] !== undefined && incoming[f] === undefined) out = { ...out, [f]: stored[f] };
  }
  return out;
}

/** The page's messages with the room each was sent in, from the stored log.
 *  The same array back when nothing needed adding. Pure. */
export function withStoredRooms(messages = [], stored = []) {
  const byId = new Map((Array.isArray(stored) ? stored : []).filter((m) => m?.id).map((m) => [m.id, m]));
  if (!byId.size || !Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m) => {
    const kept = m?.id && byId.has(m.id) ? keepServerOwned(byId.get(m.id), m) : m;
    if (kept !== m) changed = true;
    return kept;
  });
  return changed ? out : messages;
}

/**
 * Union two message arrays by `id`, preserving timestamp order. `incoming` is
 * the writer's intended view; any id-carrying message that exists on disk but
 * not in `incoming` (a turn the OTHER surface appended since this writer last
 * read) is spliced back in at its timestamp position. Legacy id-less messages
 * form a stable shared prefix and are never diffed. A server-owned field on a
 * stored message survives an incoming copy without it. Pure — unit-tested.
 */
export function mergeMessages(existing = [], incoming = []) {
  const ex  = Array.isArray(existing) ? existing : [];
  const inc = withStoredRooms(Array.isArray(incoming) ? incoming : [], ex);
  const incomingIds = new Set(inc.filter((m) => m?.id).map((m) => m.id));
  const extras = ex.filter((m) => m?.id && !incomingIds.has(m.id));
  if (extras.length === 0) return inc;
  // A missing timestamp sorts EARLIEST: id-less legacy messages are the oldest
  // prefix of a session, so a timestamped extra must land after them, not before.
  const merged = [...inc];
  for (const m of extras) {
    const ts = m.timestamp ? new Date(m.timestamp).getTime() : -Infinity;
    let at = merged.length;
    for (let i = merged.length - 1; i >= 0; i--) {
      const mt = merged[i].timestamp ? new Date(merged[i].timestamp).getTime() : -Infinity;
      if (mt <= ts) break;
      at = i;
    }
    merged.splice(at, 0, m);
  }
  return merged;
}

/**
 * Persist a session log. `data.sessionId` names the file. Serialized per-session
 * and written atomically (tmp+rename). With `merge:true`, the on-disk log is
 * read first and its id-carrying messages are unioned into `data.messages`
 * (`mergeMessages`) and its other fields preserved under `data` — so a second
 * writer never clobbers the first's turns or metadata (the ward's unified web +
 * Discord session). Returns { ok } and never throws — a failed log write must
 * never sink a call teardown or a chat turn.
 */
export async function writeSessionLog(data, { logsDir, merge = false } = {}) {
  if (!data?.sessionId || !logsDir) return { ok: false, reason: 'missing sessionId or logsDir' };
  return withSessionLock(data.sessionId, async () => {
    try {
      await fsp.mkdir(logsDir, { recursive: true });
      const file = path.join(logsDir, `${data.sessionId}.json`);
      let final = data;
      if (merge) {
        try {
          const existing = JSON.parse(await readFileSteady(file));
          if (existing && typeof existing === 'object') {
            final = {
              ...existing,
              ...data,
              messages: mergeMessages(existing.messages, data.messages ?? []),
              // Set-once identity: whoever CREATED the session owns these, so a
              // later writer from another surface can't relabel it (a Discord-born
              // unified session stays Discord's location; startedAt stays the
              // earliest). `endedAt` still flows through from `data`.
              location:  existing.location  ?? data.location  ?? null,
              startedAt: existing.startedAt ?? data.startedAt ?? null,
            };
          }
        } catch (err) {
          // Not there yet, or not JSON: write data as-is. A log that is there but
          // can't be read right now is never written over with only this part.
          if (err?.code && err.code !== 'ENOENT') return { ok: false, reason: `the log couldn't be read (${err.message}), so it was left alone` };
        }
      }
      const tmp = `${file}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(final, null, 2), 'utf8');
      await replaceFile(tmp, file);
      return { ok: true, file, merged: merge };
    } catch (err) {
      return { ok: false, reason: err?.message ?? String(err) };
    }
  });
}

// Index to insert `msg` at: just after the last message stamped at or before it
// (an unstamped message counts as earliest, like legacy id-less turns).
function timestampSlot(list, msg) {
  const ts = msg?.timestamp ? new Date(msg.timestamp).getTime() : -Infinity;
  let at = list.length;
  for (let i = list.length - 1; i >= 0; i--) {
    const mt = list[i]?.timestamp ? new Date(list[i].timestamp).getTime() : -Infinity;
    if (mt <= ts) break;
    at = i;
  }
  return at;
}

/**
 * Add or replace messages in a session log by id, under the same per-session
 * lock as writeSessionLog (turn-record.js writes a turn this way as it goes).
 * A message whose id is already in the log replaces it where it stands; a new
 * one goes in after the last message stamped at or before it. Everything else
 * in the log is left as it is: a partial list through writeSessionLog's merge
 * would drop legacy id-less messages. `remove` lists ids to take out (a turn
 * that finished on a retry drops the cut-off note its first try left). Creates
 * the log from `defaults` when there isn't one yet, and refuses to touch a log
 * it can't parse rather than overwrite it. Returns { ok } and never throws.
 */
export async function appendSessionMessages(sessionId, messages, { logsDir, defaults = {}, remove = [] } = {}) {
  if (!sessionId || !logsDir) return { ok: false, reason: 'missing sessionId or logsDir' };
  const incoming = (Array.isArray(messages) ? messages : []).filter((m) => m && typeof m === 'object' && m.id);
  const drop = new Set((Array.isArray(remove) ? remove : []).filter(Boolean));
  if (!incoming.length && !drop.size) return { ok: true, file: null };
  return withSessionLock(sessionId, async () => {
    try {
      await fsp.mkdir(logsDir, { recursive: true });
      const file = path.join(logsDir, `${sessionId}.json`);
      let log;
      try {
        log = JSON.parse(await readFileSteady(file));
      } catch (err) {
        if (err?.code !== 'ENOENT') return { ok: false, reason: `the log couldn't be read (${err?.message ?? err}), so it was left alone` };
        if (!incoming.length) return { ok: true, file: null };   // nothing to remove from a log that isn't there
        log = {
          sessionId,
          startedAt: defaults.startedAt ?? incoming[0].timestamp ?? new Date().toISOString(),
          endedAt: null,
          location: defaults.location ?? null,
          ...(defaults.audienceTag ? { audienceTag: defaults.audienceTag } : {}),
          messages: [],
        };
      }
      if (!log || typeof log !== 'object') return { ok: false, reason: 'the log is not an object, so it was left alone' };
      const list = (Array.isArray(log.messages) ? log.messages : []).filter((x) => !(x?.id && drop.has(x.id)));
      for (const m of incoming) {
        const idx = list.findIndex((x) => x?.id === m.id);
        if (idx >= 0) list[idx] = keepServerOwned(list[idx], m);
        else list.splice(timestampSlot(list, m), 0, m);
      }
      const final = { ...log, messages: list, updatedAt: new Date().toISOString() };
      const tmp = `${file}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(final, null, 2), 'utf8');
      await replaceFile(tmp, file);
      return { ok: true, file };
    } catch (err) {
      return { ok: false, reason: err?.message ?? String(err) };
    }
  });
}

/** A session log's messages, or [] when there's no readable log. Never throws. */
export async function readSessionMessages(sessionId, { logsDir } = {}) {
  if (!sessionId || !logsDir) return [];
  try {
    const log = JSON.parse(await readFileSteady(path.join(logsDir, `${sessionId}.json`)));
    return Array.isArray(log?.messages) ? log.messages : [];
  } catch { return []; }
}

/**
 * A human-readable label for where a session happened (web chat, a Discord DM /
 * channel, a voice call), from a log's `location` (and legacy `origin`). One
 * place so the Sessions listing, session search, and any future consumer read it
 * the same way. Never throws.
 */
export function sessionLocationLabel(location, origin) {
  if (!location || typeof location !== 'object') {
    // Older logs predate the `location` field — infer from `origin` when we can.
    if (origin === 'voice-call-discord') return 'Discord voice call';
    if (origin === 'voice-call') return 'Voice call';
    return 'Web chat';
  }
  const { platform, label, kind } = location;
  if (platform === 'web')   return label || 'Web chat';
  if (platform === 'voice') return label || 'Voice call';
  if (platform === 'discord') {
    if (label) return label;
    return kind === 'dm' ? 'Discord DM' : 'Discord';
  }
  return label || 'Web chat';
}

/**
 * Ensure every turn has the `id` + `timestamp` a reviewable log renders from,
 * leaving all other fields (speaker, targets, attachments, …) intact. A safety
 * net: turns are now stamped at accumulation time (`turnMessages`), so this is
 * usually a no-op — but a turn that reached a log without them still renders.
 */
export function stampMessages(messages, stampIso = new Date().toISOString()) {
  return (Array.isArray(messages) ? messages : []).map((m) => ({
    ...m,
    id:        m?.id || randomUUID(),
    timestamp: m?.timestamp || stampIso,
  }));
}

/**
 * Build a stamped user+assistant turn pair for a call's session transcript. One
 * place so every transport records the same shape — `id` + real accumulation
 * `timestamp`, and a `speaker` on the user turn when known (the group-call case:
 * a room session mixes several villagers, so a bare "user" would lose who said
 * what — matching how Discord text attributes each turn). The ward speaks
 * unattributed (`speaker` omitted), exactly like Discord text's ward turns.
 */
export function turnMessages(userMsg, assistantMsg, { speaker = null, at = new Date().toISOString() } = {}) {
  return [
    { id: randomUUID(), role: 'user', content: userMsg, timestamp: at, ...(speaker ? { speaker } : {}) },
    { id: randomUUID(), role: 'assistant', content: assistantMsg, timestamp: at },
  ];
}
