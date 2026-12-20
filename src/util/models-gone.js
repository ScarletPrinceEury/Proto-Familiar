/**
 * Models a provider has retired or removed (0.14.164).
 *
 * A Discord room was set to a connection whose model the provider retired
 * (HTTP 410, "… is retired and is no longer available"). Every message in that
 * room failed the same way for days, with nothing telling my human. Now:
 *   - the first call that gets a "model is gone" answer records that provider
 *     + model here (tomes/.models-gone.json) and tells my human once;
 *   - wherever a connection is chosen for something specific (a room's own,
 *     a feature's own), a gone one is passed over for the main connection.
 * The main connection itself is never swapped out: if that one is gone, there
 * is nothing better to fall back to, and the failure stays visible as it is.
 * Never throws.
 */
import path from 'path';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs';
import { REPO_ROOT } from '../../repo-root.js';

const DEFAULT_FILE = path.join(REPO_ROOT, 'tomes', '.models-gone.json');
let _file = DEFAULT_FILE;
let _cache = null;

/** Tests only: point the record somewhere else. */
export function __setModelsGoneFileForTest(file) { _file = file || DEFAULT_FILE; _cache = null; }

/** A provider answer that means the model itself is gone, not a passing failure. */
export function isModelGoneError(err) {
  const status = Number(err?.status);
  const text = String(err?.message ?? err ?? '');
  if (status === 410) return true;
  if (/\b(retired|no longer available|has been (deprecated and )?removed|decommissioned|model_not_found)\b/i.test(text)) return true;
  if (status === 404 && /model/i.test(text) && /(not found|does not exist|unknown)/i.test(text)) return true;
  return false;
}

const keyOf = (provider, model) => `${String(provider ?? '').trim()}|${String(model ?? '').trim()}`;

function readAll() {
  if (_cache) return _cache;
  try { _cache = JSON.parse(readFileSync(_file, 'utf8')) || {}; } catch { _cache = {}; }
  return _cache;
}

/** Whether this connection's model is recorded as gone. */
export function isModelGone(conn) {
  if (!conn?.provider || !conn?.model) return false;
  return Object.prototype.hasOwnProperty.call(readAll(), keyOf(conn.provider, conn.model));
}

/**
 * Record a gone model. Returns true the first time (the caller tells my human
 * then), false when it was already known.
 */
export function markModelGone({ provider, model, error = '', where = '' } = {}) {
  const key = keyOf(provider, model);
  if (key === '|') return false;
  const all = { ...readAll() };
  if (all[key]) return false;
  all[key] = { provider, model, at: new Date().toISOString(), where: String(where).slice(0, 120), error: String(error).slice(0, 300) };
  try {
    mkdirSync(path.dirname(_file), { recursive: true });
    writeFileSync(`${_file}.tmp`, JSON.stringify(all, null, 2), 'utf8');
    renameSync(`${_file}.tmp`, _file);
    _cache = all;
  } catch (err) {
    console.error('[models-gone] recording failed:', err?.message ?? err);
    _cache = all;   // still skip it for this run
  }
  return true;
}

/**
 * The connection to use when `chosen` was picked for something specific: the
 * chosen one, or the main one if the chosen one's model is gone.
 */
export function usableConnection(chosen, primary) {
  if (chosen && primary && chosen !== primary && chosen.id !== primary.id && isModelGone(chosen)) return primary;
  return chosen ?? primary ?? null;
}

/** The note my human gets the first time. Plain, and says what to do. */
export function modelGoneNotice({ provider, model, where }) {
  return {
    kind: 'notice',
    originId: `model-gone:${keyOf(provider, model)}`,
    onceForOrigin: true,
    title: `A model I was set to use is gone: ${model}`,
    body: `${provider} says ${model} is no longer available${where ? ` (it was used for ${where})` : ''}. Until you pick another connection for that, I'm using your main connection there. You can change it in Village (for a room) or Connections (for a feature).`,
  };
}

/**
 * Record a gone model and, the first time, tell my human (outbox, once per
 * model). Fire-and-forget safe; never throws.
 */
export async function noteModelGone({ provider, model, error = '', where = '' } = {}) {
  try {
    if (!markModelGone({ provider, model, error, where })) return false;
    console.warn(`[models-gone] ${provider} says ${model} is gone (${where || 'a call'}); using the main connection there from now on`);
    const { enqueueOutbox } = await import('../safety/outbox.js');
    await enqueueOutbox(modelGoneNotice({ provider, model, where }));
    return true;
  } catch (err) {
    console.error('[models-gone] notice failed:', err?.message ?? err);
    return false;
  }
}
