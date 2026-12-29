/**
 * room-presence.js — who talks in which Discord room (0.14.172).
 *
 * The village list knows people and rooms, not who is in which. To say something
 * to someone in a room we share, I need to know there is one. This keeps, per
 * room, when each person I know last wrote there. Filled as messages arrive;
 * the first time, it is filled from the conversations already on disk, which
 * carry their participants. Names and times only, no words.
 */
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { REPO_ROOT } from '../../repo-root.js';
import { readJsonState, writeJsonState, runtimeStatePath } from '../util/json-state.js';

export const SEEN_WITHIN_MS = 60 * 86_400_000;
const WRITE_EVERY_MS = 10 * 60_000;    // one person in one room, at most this often
const FILE = runtimeStatePath(path.join(REPO_ROOT, 'tomes', '.room-presence.json'), 'room-presence.json');
let _queue = Promise.resolve();

export const readRoomPresence = (file = FILE) => readJsonState(file, {});

/** Someone I know wrote in a room. Fire-and-forget; never throws. */
export function noteInRoom({ locationKey, villagerId, nowMs = Date.now() }, file = FILE) {
  if (!locationKey || !villagerId) return Promise.resolve();
  _queue = _queue.then(async () => {
    const all = await readJsonState(file, {});
    const seen = all[locationKey]?.[villagerId];
    if (seen && nowMs - seen < WRITE_EVERY_MS) return;
    await writeJsonState(file, { ...all, [locationKey]: { ...(all[locationKey] ?? {}), [villagerId]: nowMs } });
  }).catch((err) => console.warn('[room-presence] not noted:', err?.message ?? err));
  return _queue;
}

/** Fill it once from recent conversations. Does nothing when it already exists. */
export async function seedRoomPresence({ logsDir = path.join(REPO_ROOT, 'logs'), nowMs = Date.now() } = {}, file = FILE) {
  try {
    await fsp.access(file);
    return { seeded: false };
  } catch { /* first time */ }
  const all = {};
  for (const name of await fsp.readdir(logsDir).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    try {
      const f = path.join(logsDir, name);
      const { mtimeMs } = await fsp.stat(f);
      if (nowMs - mtimeMs > SEEN_WITHIN_MS) continue;
      const log = JSON.parse(await fsp.readFile(f, 'utf8'));
      const key = log?.location?.key;
      if (!key?.startsWith('discord:guild:')) continue;
      for (const p of log.participants ?? []) {
        if (p?.id) (all[key] ??= {})[p.id] = Math.max(all[key][p.id] ?? 0, mtimeMs);
      }
    } catch { /* one unreadable log is skipped */ }
  }
  await writeJsonState(file, all);
  return { seeded: true, rooms: Object.keys(all).length };
}

/** The registered rooms someone has written in lately, latest first. Pure. */
export function roomsWith(villagerId, presence, registry, nowMs = Date.now()) {
  return (registry?.locations ?? [])
    .filter((l) => l?.key?.startsWith('discord:guild:'))
    .map((l) => ({ location: l, seen: Number(presence?.[l.key]?.[villagerId]) || 0 }))
    .filter((r) => r.seen && nowMs - r.seen <= SEEN_WITHIN_MS)
    .sort((a, b) => b.seen - a.seen)
    .map((r) => r.location);
}
