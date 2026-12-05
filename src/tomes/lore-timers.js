/**
 * lore-timers.js — sticky/cooldown timers for tome entries, per conversation.
 *
 * The web chat kept these in the open page (gone on reload, never shared with
 * the Discord DM) and Discord kept none, so a sticky entry lasted one turn
 * there. Now the server keeps them, keyed by the conversation (a session id),
 * so my human's web chat and DM, which share one conversation, share timers
 * too (cache-stable prompts, pass 1, 2026-12-05).
 *
 * File: tomes/.lore-timers.json → { [key]: { at, timers } }, the most recent
 * MAX_KEYS conversations only. Writes are serialised in-process. Best-effort:
 * a read or write failure means no timers this turn, never a failed turn.
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../../repo-root.js';

const MAX_KEYS = 50;
let FILE = path.join(REPO_ROOT, 'tomes', '.lore-timers.json');
let _chain = Promise.resolve();

/** Tests point the store at a temp file. */
export function __setLoreTimersFileForTest(file) { FILE = file; }

async function readAll() {
  try {
    const d = JSON.parse(await fsp.readFile(FILE, 'utf8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch { return {}; }
}

/** The timers for one conversation ({} when none). */
export async function readLoreTimers(key) {
  if (!key) return {};
  await _chain;   // a write still in flight lands first
  const all = await readAll();
  const t = all[String(key)]?.timers;
  return t && typeof t === 'object' ? t : {};
}

/** Save one conversation's timers, keeping only the most recent conversations. */
export function writeLoreTimers(key, timers, { now = () => new Date().toISOString() } = {}) {
  if (!key) return Promise.resolve();
  _chain = _chain.then(async () => {
    try {
      const all = await readAll();
      if (timers && Object.keys(timers).length) all[String(key)] = { at: now(), timers };
      else delete all[String(key)];
      const keep = Object.entries(all).sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? ''))).slice(0, MAX_KEYS);
      const tmp = `${FILE}.tmp`;
      await fsp.mkdir(path.dirname(FILE), { recursive: true });
      await fsp.writeFile(tmp, JSON.stringify(Object.fromEntries(keep)), 'utf8');
      await fsp.rename(tmp, FILE);
    } catch (err) {
      console.warn('[tomes] could not save lore timers (sticky entries reset):', err?.message ?? err);
    }
  });
  return _chain;
}
