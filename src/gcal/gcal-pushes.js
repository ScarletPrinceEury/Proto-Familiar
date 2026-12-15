/**
 * What I've added to my human's real Google Calendar, and the two-step gate in
 * front of adding (0.14.162).
 *
 * schedule_push_to_google used to add on the first call. A call meant for
 * another tool (schedule_edit, on a provider that bends a tool name it doesn't
 * know onto a listed one) put three entries into my human's real calendar in
 * one day, and there was no way to take them back. Now:
 *   - the first call only says what would be added and hands back a short
 *     one-time code; the entry is added only when I call again with it
 *     (issuePushCode / takePushCode: single use, tied to the item, 30 min);
 *   - every entry I add is recorded here (tomes/.gcal-pushes.json) with its
 *     Google event id, so schedule_remove_from_google can take back one I
 *     added, and only one I added.
 * Never throws into a tool call: a failed read is an empty record.
 */
import path from 'path';
import { promises as fsp } from 'fs';
import { randomBytes } from 'crypto';
import { REPO_ROOT } from '../../repo-root.js';

const DEFAULT_TOMES_DIR = path.join(REPO_ROOT, 'tomes');
const FILE = '.gcal-pushes.json';
export const PUSH_CODE_TTL_MS = 30 * 60_000;

// ── One-time confirm codes (in memory: a restart just means a fresh preview) ──
const _codes = new Map();   // code → { nodeId, at }

export function issuePushCode(nodeId, now = Date.now()) {
  for (const [c, v] of _codes) if (now - v.at > PUSH_CODE_TTL_MS) _codes.delete(c);
  let code;
  do { code = randomBytes(3).toString('hex').slice(0, 4); } while (_codes.has(code));
  _codes.set(code, { nodeId: String(nodeId), at: now });
  return code;
}

/** True once, for a code issued for this item in the last 30 minutes. */
export function takePushCode(code, nodeId, now = Date.now()) {
  const c = String(code ?? '').trim().toLowerCase();
  const v = _codes.get(c);
  if (!v) return false;
  _codes.delete(c);
  return v.nodeId === String(nodeId) && now - v.at <= PUSH_CODE_TTL_MS;
}

export function _resetPushCodes() { _codes.clear(); }

// ── The record ────────────────────────────────────────────────────────────
async function readAll(tomesDir) {
  try {
    const list = JSON.parse(await fsp.readFile(path.join(tomesDir, FILE), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

async function writeAll(tomesDir, list) {
  await fsp.mkdir(tomesDir, { recursive: true }).catch(() => {});
  const file = path.join(tomesDir, FILE);
  await fsp.writeFile(`${file}.tmp`, JSON.stringify(list, null, 2), 'utf8');
  await fsp.rename(`${file}.tmp`, file);
}

export async function recordPush({ googleId, calendarId = 'primary', nodeId, label, when, at = new Date().toISOString(), tomesDir = DEFAULT_TOMES_DIR }) {
  const list = await readAll(tomesDir);
  list.push({ googleId, calendarId, nodeId, label: label ?? null, when: when ?? null, at, removedAt: null });
  await writeAll(tomesDir, list);
}

/** Entries I added that I haven't taken back, newest first. */
export async function listPushes({ tomesDir = DEFAULT_TOMES_DIR } = {}) {
  return (await readAll(tomesDir)).filter(p => !p.removedAt).reverse();
}

/** The entry I added for this schedule item id, or this Google event id. */
export async function findPush(id, { tomesDir = DEFAULT_TOMES_DIR } = {}) {
  const key = String(id ?? '').trim();
  if (!key) return null;
  return (await listPushes({ tomesDir })).find(p => p.nodeId === key || p.googleId === key) ?? null;
}

export async function markRemoved(googleId, { at = new Date().toISOString(), tomesDir = DEFAULT_TOMES_DIR } = {}) {
  const list = await readAll(tomesDir);
  for (const p of list) if (p.googleId === googleId && !p.removedAt) p.removedAt = at;
  await writeAll(tomesDir, list);
}

// ── The three steps, with Google injected (the executors pass the real calls) ──

/**
 * The first-call gate: unless `confirm` is the code issued for this item, the
 * answer is what WOULD be added plus a fresh code, and nothing is added.
 * Returns that text, or null when the code checks out (go ahead).
 */
export function pushGate({ node, confirm, now = Date.now() }) {
  const id = String(node?.id ?? '');
  if (takePushCode(confirm, id, now)) return null;
  const code = issuePushCode(id, now);
  const when = node?.when ? ` (${String(node.when).slice(0, 16).replace('T', ' ')})` : '';
  return `Nothing was added. This would put "${node?.label ?? id}"${when} into {{user}}'s real Google Calendar. If that's what {{user}} wants, I call schedule_push_to_google again with id ${id} and confirm: "${code}" (good for 30 minutes). If I meant to change my own item, that's schedule_edit, and their calendar stays as it is.`;
}

/** Add one item through the native Google account, and record it. Text result. */
export async function addToGoogle({ node, timeZone, deps, tomesDir = DEFAULT_TOMES_DIR }) {
  const { readToken, isConnected, getFreshAccessToken, writeToken, buildEventResource, insertEvent } = deps;
  const store = await readToken();
  if (!isConnected(store)) return 'Calendar write-back is on, but {{user}}\'s Google account isn\'t connected yet — they can connect it in Settings. I can still export the item with schedule_export meanwhile.';
  const fresh = await getFreshAccessToken(store, { save: (st) => writeToken(st) });
  if (!fresh.ok) return `I couldn't reach {{user}}'s Google account: ${fresh.error}. Their calendar is unchanged.`;
  const res = await insertEvent({ accessToken: fresh.accessToken, event: buildEventResource(node, { timeZone }) });
  if (!res.ok) return `I tried to add ${node.id} to {{user}}'s Google Calendar but it didn't go through: ${res.error}. Their existing calendar is unchanged.`;
  await recordPush({ googleId: res.id, nodeId: node.id, label: node.label, when: node.when ?? null, tomesDir })
    .catch(err => console.error('[gcal] recording a push failed:', err?.message ?? err));
  return `Added "${node.label}" to {{user}}'s real Google Calendar. (A new entry — I didn't touch anything already there.) If it shouldn't be there, schedule_remove_from_google with id ${node.id} takes it back out.`;
}

/** List what I added (no id), or take one back. Only entries in my record. */
export async function removeFromGoogle({ id, deps, tomesDir = DEFAULT_TOMES_DIR }) {
  const key = String(id ?? '').trim();
  if (!key) {
    const mine = await listPushes({ tomesDir });
    if (!mine.length) return 'Nothing I added to {{user}}\'s Google Calendar is still there, as far as my record goes. (Entries added before this record started, I can\'t take back; {{user}} deletes those in Google Calendar.)';
    return `What I've added to {{user}}'s Google Calendar:\n${mine.map(p => `  - ${p.label ?? '(untitled)'}${p.when ? ` (${String(p.when).slice(0, 16).replace('T', ' ')})` : ''} — id: ${p.nodeId}`).join('\n')}`;
  }
  const push = await findPush(key, { tomesDir });
  if (!push) return 'That isn\'t an entry I added to {{user}}\'s Google Calendar (or I already took it back), so I leave it alone. If it shouldn\'t be there, {{user}} deletes it in Google Calendar.';
  const { readToken, isConnected, getFreshAccessToken, writeToken, deleteEvent } = deps;
  const store = await readToken();
  if (!isConnected(store)) return '{{user}}\'s Google account isn\'t connected right now, so I couldn\'t take it back. Their calendar is unchanged.';
  const fresh = await getFreshAccessToken(store, { save: (st) => writeToken(st) });
  if (!fresh.ok) return `I couldn't reach {{user}}'s Google account: ${fresh.error}. Their calendar is unchanged.`;
  const res = await deleteEvent({ accessToken: fresh.accessToken, calendarId: push.calendarId || 'primary', eventId: push.googleId });
  if (!res.ok) return `I tried to take "${push.label}" back out of {{user}}'s Google Calendar, but it didn't go through: ${res.error}.`;
  await markRemoved(push.googleId, { tomesDir });
  return `Took "${push.label}" back out of {{user}}'s Google Calendar${res.gone ? ' (it was already gone there)' : ''}. My own schedule item is unchanged.`;
}
