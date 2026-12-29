/**
 * Delivery outbox — a tiny persistent queue for things the Familiar
 * wants to surface to the user when they're not in the middle of
 * typing.
 *
 * Step in M11 (reminders) + M12 (proactive messaging) deliveries.
 * Each item has a kind ('reminder' | 'triage' | …), an origin id
 * (the schedule node id, the triage tick id, …), a message body,
 * and an acknowledged flag.
 *
 * Storage: JSON file at tomes/.outbox.json. Atomic writes via
 * tmp+rename. Gitignored, same posture as the threat tracker and
 * the memorization queue.
 *
 * Reads are unauthenticated and unfiltered — the UI polls
 * GET /api/outbox and shows pending items as gentle banners.
 * Acknowledge marks an item read so it stops showing.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { promises as fsp, mkdirSync } from 'fs';
import { EventEmitter } from 'events';
import { outboxSlugId, isLegacyId } from '../../slug-ids.js';

import { REPO_ROOT } from '../../repo-root.js';
import { readFileSteady, replaceFile } from '../util/busy-file.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TOMES_DIR = path.join(REPO_ROOT, 'tomes');
const FILENAME = '.outbox.json';

const HISTORY_CAP = 200;

/**
 * 'enqueued' → the new item, after it's written (not on a dedup). Lets the
 * avatar feed tell a desk app about a message the moment it exists. A
 * listener can never break an enqueue: it runs after the write, and its
 * errors are caught.
 */
export const outboxEvents = new EventEmitter();
outboxEvents.setMaxListeners(50);

function file(tomesDir) { return path.join(tomesDir, FILENAME); }

let _lock = Promise.resolve();
function withLock(fn) {
  const prev = _lock;
  let release;
  const next = new Promise(r => { release = r; });
  _lock = prev.then(() => next);
  return (async () => {
    await prev;
    try { return await fn(); } finally { release(); }
  })();
}

async function readAll(tomesDir) {
  // Only a file that isn't there, or can't be parsed, reads as an empty queue. A
  // file that stays busy throws instead: calling it empty here would let the
  // next write save a queue with everything in it gone.
  let raw;
  try { raw = await readFileSteady(file(tomesDir)); }
  catch (err) { if (err?.code === 'ENOENT') return []; throw err; }
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data?.items) ? data.items : [];
  } catch {
    return [];
  }
}

async function writeAll(tomesDir, items) {
  mkdirSync(tomesDir, { recursive: true });
  const trimmed = items.slice(-HISTORY_CAP);
  const tmp = file(tomesDir) + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify({ items: trimmed }, null, 2), 'utf8');
  await replaceFile(tmp, file(tomesDir));
}

/**
 * Enqueue a new outbox item.
 *
 *   enqueueOutbox({
 *     kind:       'reminder' | 'triage',
 *     originId:   '<schedule node id or similar>',
 *     title:      'short label (rendered as banner)',
 *     body:       'optional longer text',
 *     ts:         optional ISO timestamp (defaults to now),
 *   })
 *
 * Idempotent on originId — if an unacknowledged item with the same
 * (kind, originId) is already in the queue, returns its id instead
 * of creating a duplicate. Important so a flaky reminders tick that
 * fires twice doesn't spam the user with the same banner.
 *
 * `onceForOrigin: true` also counts items already acknowledged: for a notice
 * that should go out once per origin at all, since my human's open page
 * acknowledges each item the moment it shows it (0.14.157 — the rate-limit
 * notice went out again for every message blocked in the same window).
 */
export async function enqueueOutbox({ kind, originId, title, body = '', ts, meta, onceForOrigin = false, tomesDir = DEFAULT_TOMES_DIR }) {
  if (!kind || typeof kind !== 'string') throw new Error('kind is required');
  if (!title || typeof title !== 'string') throw new Error('title is required');
  return await withLock(async () => {
    const items = await readAll(tomesDir);
    if (originId) {
      const dup = items.find(i => (onceForOrigin || !i.acknowledged) && i.kind === kind && i.originId === originId);
      if (dup) return { id: dup.id, deduped: true };
    }
    // Readable id ("relay-p4n8w2") — the kind IS the context when the
    // Familiar greps this file to answer "did my message go out?".
    const id = outboxSlugId(kind);
    // Spread meta first so core fields (id, kind, acknowledged, etc.) always win.
    const item = {
      ...(meta && typeof meta === 'object' ? meta : {}),
      id,
      kind,
      originId:     originId ?? null,
      title:        title.trim(),
      body:         (body ?? '').trim(),
      ts:           ts ?? new Date().toISOString(),
      acknowledged: false,
    };
    items.push(item);
    await writeAll(tomesDir, items);
    queueMicrotask(() => {
      try { outboxEvents.emit('enqueued', { ...item }); }
      catch (err) { console.warn('[outbox] an enqueue listener failed:', err?.message ?? err); }
    });
    return { id, deduped: false };
  });
}

/**
 * A surface showed this item to my human (the avatar feed's desk app, say).
 * Recorded as seenBy[surface] = time. It never acknowledges the item: the web
 * chat is still where a message becomes part of the conversation, and a triage
 * item still settles only when my human replies.
 */
export async function markOutboxSeen({ id, surface, at = new Date().toISOString(), tomesDir = DEFAULT_TOMES_DIR }) {
  if (!id || typeof surface !== 'string' || !surface.trim()) return { ok: false, error: 'id and surface required' };
  return await withLock(async () => {
    const items = await readAll(tomesDir);
    const item  = items.find(i => i.id === id);
    if (!item) return { ok: false, found: false };
    const prev = item.seenBy && typeof item.seenBy === 'object' ? item.seenBy : {};
    item.seenBy = { ...prev, [surface.trim().slice(0, 40)]: at };
    await writeAll(tomesDir, items);
    return { ok: true, found: true };
  });
}

export async function listOutbox({ pendingOnly = true, limit = 50, tomesDir = DEFAULT_TOMES_DIR } = {}) {
  const items = await readAll(tomesDir);
  const filtered = pendingOnly ? items.filter(i => !i.acknowledged) : items;
  // Newest first.
  return filtered.slice().sort((a, b) => (b.ts || '').localeCompare(a.ts || '')).slice(0, limit);
}

export async function acknowledgeOutbox({ id, tomesDir = DEFAULT_TOMES_DIR }) {
  return await withLock(async () => {
    const items = await readAll(tomesDir);
    const item  = items.find(i => i.id === id);
    if (!item) return { ok: true, found: false };
    item.acknowledged = true;
    item.acknowledgedAt = new Date().toISOString();
    await writeAll(tomesDir, items);
    return { ok: true, found: true };
  });
}

/**
 * Acknowledge every pending item of a kind at once. This is the escalation
 * VETO for triage check-ins: my human actively replying stands down the
 * trusted-contact escalation on any pending check-in, whereas passively
 * DISPLAYING one no longer counts (ward decision — "received ≠ handled";
 * `checkAndFirePendingContacts` only escalates UNacknowledged triage items,
 * so this is what keeps a real escalation armed until my human truly engages).
 * Returns how many it settled. Never throws into the caller.
 */
export async function acknowledgePendingByKind(kind, { tomesDir = DEFAULT_TOMES_DIR } = {}) {
  const k = typeof kind === 'string' ? kind : '';
  if (!k) return { ok: false, acknowledged: 0 };
  return await withLock(async () => {
    const items = await readAll(tomesDir);
    const nowIso = new Date().toISOString();
    let n = 0;
    for (const it of items) {
      if (it.kind === k && !it.acknowledged) { it.acknowledged = true; it.acknowledgedAt = nowIso; n++; }
    }
    if (n) await writeAll(tomesDir, items);
    return { ok: true, acknowledged: n };
  });
}

export async function clearAcknowledged({ tomesDir = DEFAULT_TOMES_DIR } = {}) {
  return await withLock(async () => {
    const items = await readAll(tomesDir);
    const kept  = items.filter(i => !i.acknowledged);
    await writeAll(tomesDir, kept);
    return { ok: true, removed: items.length - kept.length };
  });
}

/**
 * Merge additional fields into an existing outbox item (by id).
 * Used by the triage loop to mark pendingContact.delivered = true
 * once a deferred trusted-contact delivery fires.
 */
export async function updateOutboxMeta({ id, meta, tomesDir = DEFAULT_TOMES_DIR }) {
  if (!id || typeof meta !== 'object' || meta === null) return { ok: false, error: 'id and meta object required' };
  return await withLock(async () => {
    const items = await readAll(tomesDir);
    const item  = items.find(i => i.id === id);
    if (!item) return { ok: false, found: false };
    Object.assign(item, meta);
    await writeAll(tomesDir, items);
    return { ok: true, found: true };
  });
}


/**
 * One-shot id tidy (0.8.x overhaul): re-key legacy-UUID item ids to readable
 * slugs, and remap originIds through `mapping` (old→new schedule node ids
 * from Unruh's re-key) so reminder dedup keys stay consistent. Runs under
 * the same lock as every other outbox write. Returns counts.
 */
export async function rekeyOutboxIds({ mapping = {}, tomesDir = DEFAULT_TOMES_DIR } = {}) {
  return withLock(async () => {
    const items = await readAll(tomesDir);
    let ids = 0, origins = 0;
    for (const it of items) {
      if (it && isLegacyId(it.id)) { it.id = outboxSlugId(it.kind); ids++; }
      if (it && it.originId && mapping[it.originId]) { it.originId = mapping[it.originId]; origins++; }
    }
    if (ids || origins) await writeAll(tomesDir, items);
    return { ids, origins };
  });
}
