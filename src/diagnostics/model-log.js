// model-log.js — every single request to a model, one line each (0.14.177).
//
// Why: providers keep the start of a request in a cache for a few minutes, and a
// miss makes a turn several times as expensive. The turn log only has totals per
// turn, so it couldn't say which request missed, or why. Each line here has what
// is needed to tell the causes apart:
//   - `cached`: tokens served from the cache. null = the provider didn't say,
//     which is not the same as 0.
//   - `sameStart` of `chars`: how much of the request is identical, from the
//     start, to the last one from the same place, and `changedAt`: the first
//     part that differs. A miss although the start is the same is not ours.
//   - `sinceLast`: seconds since that last request ended (caches expire).
//   - `alongside`: other requests to the same provider running at the same time.
//   - `between`: other places that used the same provider since that last request
//     (another conversation, a background check).
//
// logs/model-calls.jsonl, rotated to model-calls.1.jsonl. Sizes and hashes only,
// never any text. Diagnostics: never throws, never touches the request. Hard
// off-switch PROTO_FAMILIAR_MODEL_LOG_DISABLED=1.

import path from 'node:path';
import { createHash } from 'node:crypto';
import { REPO_ROOT } from '../../repo-root.js';
import { appendJsonl, readJsonlTail, rotatedPath } from '../util/jsonl-log.js';

const LOG_FILE = path.join(REPO_ROOT, 'logs', 'model-calls.jsonl');
const MAX_BYTES = 4 * 1024 * 1024;
const CHUNK = 2048;          // a changed part still counts up to the chunk that differs
const PLACES_MAX = 60;       // how many places' last request is remembered
const RECENT_MAX = 300;      // how many requests `between` can look back over
const STALE_MS = 15 * 60_000;

export function modelLogEnabled() {
  // Not while the tests run in-process: their pretend requests would land in the
  // real log. (tests/helpers/boot-server.mjs runs its copy without this.)
  return process.env.PROTO_FAMILIAR_MODEL_LOG_DISABLED !== '1' && !process.env.NODE_TEST_CONTEXT;
}

/** A request in the order a provider reads it (tools, then messages), as hashed chunks. */
export function requestParts({ tools = null, messages = [] } = {}) {
  const parts = [];
  const add = (part, value) => {
    const text = JSON.stringify(value) ?? '';
    for (let i = 0; i < text.length; i += CHUNK) {
      const piece = text.slice(i, i + CHUNK);
      parts.push({ part, len: piece.length, hash: createHash('sha1').update(piece).digest('base64') });
    }
  };
  if (Array.isArray(tools) && tools.length) add('tool list', tools);
  (messages ?? []).forEach((m, i) => add(i === 0 && m?.role === 'system' ? 'system message' : `message ${i + 1} of ${messages.length}`, m));
  return parts;
}

/** How much of `cur` is the same as `prev` from the start, and where it stops being. */
export function sharedStart(prev, cur) {
  let i = 0, chars = 0;
  while (i < prev.length && i < cur.length && prev[i].hash === cur[i].hash) chars += cur[i++].len;
  return { chars, changedAt: cur[i]?.part ?? null };
}

/** The token counts a provider reported. `cached` stays null when it didn't say. */
export function usageCounts(usage) {
  if (!usage || typeof usage !== 'object') return { in: null, cached: null, out: null };
  const n = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    in: n(usage.prompt_tokens),
    cached: n(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens),
    out: n(usage.completion_tokens),
  };
}

const running = new Set();
const recent = [];            // the last requests, oldest first: { place, where, provider, model, start }
const lastFrom = new Map();   // place → { parts, end }
const NOTHING = { done() {} };
let writing = Promise.resolve();   // one line at a time, in the order requests end

/**
 * Call right before a request goes out, and `.done(…)` once when it's over:
 *   done({ resp, text })   a whole response (its usage is read from the text)
 *   done({ resp, usage })  a stream that has ended
 *   done({ error })        it never answered
 */
export function startModelCall({ where = 'background', sessionId = null, provider, model, tools = null, messages = [], stream = false } = {}, { file = LOG_FILE, enabled = modelLogEnabled() } = {}) {
  if (!enabled) return NOTHING;
  try {
    const start = Date.now();
    const place = [where, sessionId ?? '', provider, model].join('|');
    const call = { place, where, provider, model, start, alongside: new Set() };
    const name = (c, seenFrom) => {
      const notes = [c.where === seenFrom.where && c.place !== seenFrom.place ? 'another conversation' : null, c.model !== seenFrom.model ? c.model : null].filter(Boolean);
      return notes.length ? `${c.where} (${notes.join(', ')})` : c.where;
    };
    for (const other of running) {
      if (start - other.start > STALE_MS) { running.delete(other); continue; }
      if (other.provider !== provider) continue;
      call.alongside.add(name(other, call));
      other.alongside.add(name(call, other));
    }
    running.add(call);
    const parts = requestParts({ tools, messages });
    const last = lastFrom.get(place);
    const between = last
      ? [...new Set(recent.slice(recent.findLastIndex((c) => c.place === place) + 1).filter((c) => c.provider === provider).map((c) => name(c, call)))]
      : null;
    recent.push(call);
    if (recent.length > RECENT_MAX) recent.shift();
    const same = last ? sharedStart(last.parts, parts) : null;
    const sinceLast = last?.end ? Math.max(0, Math.round((start - last.end) / 1000)) : null;
    const mine = { parts, end: null };
    lastFrom.delete(place);
    lastFrom.set(place, mine);
    if (lastFrom.size > PLACES_MAX) lastFrom.delete(lastFrom.keys().next().value);
    let over = false;
    return {
      done({ resp = null, text = null, usage = null, error = null } = {}) {
        if (over) return;
        over = true;
        try {
          running.delete(call);
          mine.end = Date.now();
          let counted = usage;
          if (!counted && text) { try { counted = JSON.parse(text)?.usage ?? null; } catch { /* not JSON: no counts */ } }
          const line = {
            at: new Date(start).toISOString(), ms: mine.end - start,
            where, sessionId, provider, model, ...(stream ? { stream: true } : {}),
            status: resp?.status ?? null, ...usageCounts(counted),
            chars: parts.reduce((a, p) => a + p.len, 0),
            sameStart: same?.chars ?? null, changedAt: same?.changedAt ?? null, sinceLast,
            between, alongside: [...call.alongside],
            requestId: resp?.headers?.get?.('x-request-id') ?? null,
            ...(error ? { error: String(error?.message ?? error).slice(0, 200) } : {}),
          };
          writing = writing.then(() => appendJsonl(file, line, { maxBytes: MAX_BYTES }));   // never rejects
        } catch (err) { console.warn('[model-log] could not note a request (non-fatal):', err?.message ?? err); }
      },
    };
  } catch (err) {
    console.warn('[model-log] could not note a request (non-fatal):', err?.message ?? err);
    return NOTHING;
  }
}

/** Most recent requests first, from the rotated file too when the new one has too few. Never throws. */
export async function readModelCalls({ limit = 200, file = LOG_FILE } = {}) {
  const rows = await readJsonlTail(file, { limit });
  if (rows.length >= limit) return rows;
  return rows.concat(await readJsonlTail(rotatedPath(file), { limit: limit - rows.length }));
}
