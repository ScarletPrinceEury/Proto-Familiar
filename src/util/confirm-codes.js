/**
 * One-time confirm codes for actions that take two calls (0.14.165).
 *
 * The first call says what would happen and hands back a short code; the
 * action only runs when the second call brings that code, for the same thing.
 * A call that reached a tool by mistake (a provider can bend a tool name onto
 * a different listed one) does nothing. Used by the calendar push
 * (gcal-pushes.js) and the batch deletes (batch-delete.js).
 *
 * A code is bound to a key (what exactly it confirms: an item id, or a set of
 * ids), single use, and good for 30 minutes. In memory: after a restart, the
 * first call just shows the preview again.
 */
import { randomBytes } from 'crypto';

export const CONFIRM_CODE_TTL_MS = 30 * 60_000;
const _codes = new Map();   // code → { key, at }

/** A fresh code for this key. */
export function issueCode(key, now = Date.now()) {
  for (const [c, v] of _codes) if (now - v.at > CONFIRM_CODE_TTL_MS) _codes.delete(c);
  let code;
  do { code = randomBytes(3).toString('hex').slice(0, 4); } while (_codes.has(code));
  _codes.set(code, { key: String(key), at: now });
  return code;
}

/** True once, for a code issued for this exact key in the last 30 minutes. */
export function takeCode(code, key, now = Date.now()) {
  const c = String(code ?? '').trim().toLowerCase();
  const v = _codes.get(c);
  if (!v) return false;
  _codes.delete(c);
  return v.key === String(key) && now - v.at <= CONFIRM_CODE_TTL_MS;
}

export function _resetCodes() { _codes.clear(); }
