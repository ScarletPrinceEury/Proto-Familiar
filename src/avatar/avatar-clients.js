/**
 * avatar-clients.js — apps that show the Familiar's face (docs/avatar-build-spec.md §1).
 *
 * Familiar ships no face. An avatar app registers here with the moods it can
 * show; the union of the active apps' moods is the Familiar's mood vocabulary,
 * which set_mood lists and the reply tag is checked against. An app that gets
 * a mood it doesn't have shows its resting face.
 *
 * Stored in tomes/.avatar-clients.json. Kept in memory too, because tool
 * composition is synchronous: loadAvatarClients() at boot, and every write
 * updates the cache.
 */

import path from 'node:path';
import { REPO_ROOT } from '../../repo-root.js';
import { readJsonState, writeJsonState, runtimeStatePath } from '../util/json-state.js';
import { normalizeMoodName } from './mood-tag.js';

const LIVE_FILE = path.join(REPO_ROOT, 'tomes', '.avatar-clients.json');
const _paths = { file: runtimeStatePath(LIVE_FILE, 'avatar-clients') };

export const CLIENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MOOD_NAME_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const MAX_MOODS = 24;
export const MAX_LABEL = 40;
export const MAX_NAME = 60;
/** A client counts as active while connected, or this long after it was last seen. */
export const ACTIVE_FOR_MS = 14 * 24 * 60 * 60 * 1000;

let _clients = new Map();     // id → client
let _loaded = false;
const _connected = new Map(); // id → open feed count (pass 2)

/**
 * Check a registration. Code decides what's valid; a bad field is refused
 * with a plain reason, never quietly fixed.
 * @returns {{ok:true, client}|{ok:false, error:string}}
 */
export function validateClient(id, body) {
  if (typeof id !== 'string' || !CLIENT_ID_RE.test(id)) {
    return { ok: false, error: 'the id must be a short slug: lowercase letters, digits and dashes' };
  }
  const b = body && typeof body === 'object' ? body : {};
  const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, MAX_NAME) : id;
  if (!Array.isArray(b.moods) || b.moods.length === 0) return { ok: false, error: 'moods must be a non-empty list' };
  if (b.moods.length > MAX_MOODS) return { ok: false, error: `at most ${MAX_MOODS} moods` };
  const moods = [];
  const seen = new Set();
  for (const m of b.moods) {
    const raw = typeof m === 'string' ? m : m?.name;
    if (typeof raw !== 'string' || !MOOD_NAME_RE.test(raw)) {
      return { ok: false, error: `"${String(raw ?? '')}" isn't a mood name (lowercase letters, digits and dashes, up to 24)` };
    }
    if (seen.has(raw)) return { ok: false, error: `"${raw}" is listed twice` };
    seen.add(raw);
    const labelRaw = typeof m === 'object' && typeof m.label === 'string' ? m.label.trim() : '';
    if (labelRaw.length > MAX_LABEL) return { ok: false, error: `the label for "${raw}" is over ${MAX_LABEL} characters` };
    moods.push({ name: raw, label: labelRaw || raw });
  }
  const resting = typeof b.resting === 'string' ? b.resting : moods[0].name;
  if (!seen.has(resting)) return { ok: false, error: `the resting mood "${resting}" isn't in the list` };
  return { ok: true, client: { id, name, moods, resting } };
}

export async function loadAvatarClients({ file = _paths.file } = {}) {
  const raw = await readJsonState(file, { clients: [] });
  const list = Array.isArray(raw?.clients) ? raw.clients : [];
  _clients = new Map();
  for (const c of list) {
    const v = validateClient(c?.id, c);
    if (v.ok) _clients.set(c.id, { ...v.client, registeredAt: c.registeredAt ?? null, lastSeenAt: c.lastSeenAt ?? null });
  }
  _loaded = true;
  return listClients();
}

async function save(file = _paths.file) {
  await writeJsonState(file, { clients: [..._clients.values()] });
}

/** Register or replace a client. */
export async function registerClient(id, body, { now = Date.now(), file = _paths.file } = {}) {
  if (!_loaded) await loadAvatarClients({ file });
  const v = validateClient(id, body);
  if (!v.ok) return v;
  const at = new Date(now).toISOString();
  const prev = _clients.get(id);
  _clients.set(id, { ...v.client, registeredAt: prev?.registeredAt ?? at, lastSeenAt: at });
  await save(file);
  return { ok: true, client: _clients.get(id) };
}

export async function unregisterClient(id, { file = _paths.file } = {}) {
  if (!_loaded) await loadAvatarClients({ file });
  const had = _clients.delete(id);
  if (had) await save(file);
  return { ok: true, removed: had };
}

/** A client showed up (feed connected, or it polled the state). */
export async function touchClient(id, { now = Date.now(), file = _paths.file } = {}) {
  const c = _clients.get(id);
  if (!c) return false;
  c.lastSeenAt = new Date(now).toISOString();
  await save(file);
  return true;
}

export function markConnected(id, connected) {
  const n = (_connected.get(id) ?? 0) + (connected ? 1 : -1);
  if (n > 0) _connected.set(id, n); else _connected.delete(id);
}

export function listClients() {
  return [..._clients.values()].map(c => ({ ...c, connected: _connected.has(c.id) }));
}

export function activeClients({ now = Date.now() } = {}) {
  return listClients().filter(c => c.connected
    || (c.lastSeenAt && now - Date.parse(c.lastSeenAt) <= ACTIVE_FOR_MS));
}

/** The Familiar's moods: every active client's, first label wins, in registration order. */
export function moodVocabulary({ now = Date.now() } = {}) {
  const out = [];
  const seen = new Set();
  for (const c of activeClients({ now })) {
    for (const m of c.moods) {
      if (seen.has(m.name)) continue;
      seen.add(m.name);
      out.push({ name: m.name, label: m.label });
    }
  }
  return out;
}

/** The resting face: the most recently seen active client's. */
export function restingMood({ now = Date.now() } = {}) {
  const act = activeClients({ now }).sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''));
  return act[0]?.resting ?? null;
}

/** A name or label → the mood it means in this vocabulary, or null. */
export function resolveMood(raw, vocabulary) {
  const key = normalizeMoodName(raw);
  if (!key) return null;
  return vocabulary.find(m => m.name === key)
    ?? vocabulary.find(m => normalizeMoodName(m.label) === key)
    ?? null;
}

export function __setClientsFileForTest(file) {
  _paths.file = file;
  _clients = new Map();
  _connected.clear();
  _loaded = false;
}
