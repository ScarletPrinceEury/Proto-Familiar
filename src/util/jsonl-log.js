// jsonl-log.js — append one JSON line to a log file that rotates to `<name>.1`
// past a size cap, so a diagnostics log can't grow without bound. Best-effort:
// never throws into the caller (a log must never take down what it records).

import path from 'node:path';
import { mkdirSync, promises as fsp } from 'node:fs';

/** The rotated copy's path: `turn-tools.jsonl` → `turn-tools.1.jsonl`. */
export function rotatedPath(file) {
  const ext = path.extname(file);
  return path.join(path.dirname(file), `${path.basename(file, ext)}.1${ext}`);
}

/**
 * @param {string} file     the log file
 * @param {object} entry    one record; `at` (ISO now) is added unless present
 * @param {{maxBytes?: number}} [opts]
 * @returns {Promise<boolean>} whether the line was written
 */
export async function appendJsonl(file, entry, { maxBytes = 2 * 1024 * 1024 } = {}) {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      const st = await fsp.stat(file);
      if (st.size > maxBytes) await fsp.rename(file, rotatedPath(file));
    } catch { /* no file yet */ }
    await fsp.appendFile(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
    return true;
  } catch (err) {
    console.warn(`[log] append to ${path.basename(file)} failed (non-fatal):`, err?.message ?? err);
    return false;
  }
}

/** The newest `limit` records, newest first. Missing or unreadable → []. */
export async function readJsonlTail(file, { limit = 200 } = {}) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const rows = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* a torn line */ }
    }
    return rows.slice(-Math.max(1, limit)).reverse();
  } catch { return []; }
}
