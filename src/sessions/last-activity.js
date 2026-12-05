/**
 * Last-activity tracker — when did the user last send a chat message?
 *
 * Tiny persistent timestamp used by the silence-triage loop (M12b)
 * to decide "has the user been quiet long enough that I should
 * consider checking in?" Persistent because the answer should
 * survive a server restart — if the user closed their laptop 12
 * hours ago, the next boot needs to know.
 *
 * Storage: tomes/.last-activity.json (gitignored). Atomic
 * tmp+rename. Race-safe enough for the chat path (one writer at a
 * time in practice; the lock is just defensive).
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { promises as fsp, mkdirSync } from 'fs';

import { REPO_ROOT } from '../../repo-root.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TOMES_DIR = path.join(REPO_ROOT, 'tomes');
const FILENAME = '.last-activity.json';

function file(tomesDir) { return path.join(tomesDir, FILENAME); }

let _writeLock = Promise.resolve();
function withWriteLock(fn) {
  const prev = _writeLock;
  let release;
  const next = new Promise(r => { release = r; });
  _writeLock = prev.then(() => next);
  return (async () => {
    await prev;
    try { return await fn(); } finally { release(); }
  })();
}

// ── Contacts ───────────────────────────────────────────────────────
// A contact is my human coming back after a quiet stretch: the first message
// after at least CONTACT_GAP_MS of nothing from them starts one, and it runs
// until the next such gap. "Next time we talk" intentions come back at a
// contact (D2 step 1). The gap is the same 30 minutes the chat path already
// treats as idle (thalamus IDLE_THRESHOLD_MS). Only my human's own messages
// reach recordUserActivity (listed web speakers, the bridge and villagers
// never do), so only they can start a contact.
export const CONTACT_GAP_MS = 30 * 60 * 1000;

/**
 * When the contact this message belongs to started, given the record from
 * before it. A gap of CONTACT_GAP_MS or more (or no record at all) means this
 * message starts one; otherwise the contact under way carries on. An older
 * record has no contactStartedAt, and then the start is unknown (null) until
 * the next gap. Pure.
 */
export function contactStartFor(prev, tsMs) {
  if (!prev || !Number.isFinite(prev.ms)) return tsMs;
  if (tsMs - prev.ms >= CONTACT_GAP_MS) return tsMs;
  return Number.isFinite(prev.contactStartedMs) ? prev.contactStartedMs : null;
}

/**
 * When the current contact started, as seen from a live turn at `nowMs`. The
 * Discord path stamps this message's activity fire-and-forget, so the record
 * read here may be from before or after that stamp, and both give the same
 * answer: from before, the gap says this message starts the contact (nowMs);
 * from after, the stamp already holds the contact's start. Null when it
 * can't be known. Pure.
 */
export function contactSinceFor(activity, nowMs) {
  if (!activity || !Number.isFinite(activity.ms)) return nowMs;
  if (nowMs - activity.ms >= CONTACT_GAP_MS) return nowMs;
  return Number.isFinite(activity.contactStartedMs) ? activity.contactStartedMs : null;
}

/** Stamp "user was active right now." Called from the chat path. */
export async function recordUserActivity({ tomesDir = DEFAULT_TOMES_DIR, ts } = {}) {
  return await withWriteLock(async () => {
    mkdirSync(tomesDir, { recursive: true });
    const stamp = ts ?? new Date().toISOString();
    const prev = await getLastUserActivity({ tomesDir });
    const startMs = contactStartFor(prev, Date.parse(stamp));
    const payload = JSON.stringify({
      lastUserMessageAt: stamp,
      ...(Number.isFinite(startMs) ? { contactStartedAt: new Date(startMs).toISOString() } : {}),
    });
    const f   = file(tomesDir);
    const tmp = f + '.tmp';
    await fsp.writeFile(tmp, payload, 'utf8');
    await fsp.rename(tmp, f);
    return { ok: true };
  });
}

/**
 * Read the last-user-activity timestamp. Returns null when no
 * activity has been recorded yet (fresh install) — the caller
 * should treat that as "user has never been active here," which
 * for the silence-triage loop means: do nothing. `contactStartedMs`
 * rides along when known (see contactStartFor); triage ignores it.
 */
export async function getLastUserActivity({ tomesDir = DEFAULT_TOMES_DIR } = {}) {
  try {
    const raw = await fsp.readFile(file(tomesDir), 'utf8');
    const data = JSON.parse(raw);
    const ts = data?.lastUserMessageAt;
    if (!ts || typeof ts !== 'string') return null;
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms)) return null;
    const contactStartedMs = Date.parse(data?.contactStartedAt ?? '');
    return { ts, ms, ...(Number.isFinite(contactStartedMs) ? { contactStartedMs } : {}) };
  } catch {
    return null;
  }
}
