// part-labels.js — what each part of a long log is about (0.14.145).
//
// A long session log is read in parts (file-parts.js). The list of parts is
// only useful if it says what each one is about ("morning greeting and day
// planning", "unexpected issue with the cats"), and that takes a model. So:
//
//   - Labels are written on demand, the first time I open a log, and kept for
//     good in tomes/.part-labels.json, keyed by a hash of the part's text. A
//     part's text never changes once later messages land in a newer part, so
//     each part is labelled once.
//   - Only settled parts get one: an earlier part, or the last part of a log
//     that's gone quiet. The last part of a live conversation is still
//     growing, and labelling it would mean a call on every read.
//   - Parts go to the model in small batches, each part cut to a digest, so a
//     huge log never has to fit in one request.
//   - The read waits a little for them. Whatever isn't back by then shows how
//     the part opens instead, and the labels land in the cache for next time.
//   - A failed call costs nothing but the label: the part keeps its opening
//     line, and that part isn't asked about again for a while.
//
// The model call comes in from the caller (callLLM), so this module has no
// connection or provider code of its own. Off-switch:
// PROTO_FAMILIAR_PART_LABELS_DISABLED=1 (parts still work, without labels).

import path from 'node:path';

import { REPO_ROOT } from '../../repo-root.js';
import { readJsonState, writeJsonState, runtimeStatePath } from '../util/json-state.js';

const DEFAULT_FILE = runtimeStatePath(path.join(REPO_ROOT, 'tomes', '.part-labels.json'), 'part-labels');
/** How long a read waits for new labels before showing what it has. */
export const LABEL_WAIT_MS = 20_000;
/** A log's last part counts as settled once the log has been quiet this long. */
export const SETTLED_AFTER_MS = 6 * 3600_000;
const BATCH_PARTS = 8;
const CONCURRENCY = 3;
const MAX_ENTRIES = 8_000;
const RETRY_AFTER_MS = 10 * 60_000;
const MAX_LABEL_CHARS = 80;

let _file = DEFAULT_FILE;
let _labels = null;          // key → { label, at }
let _writeChain = Promise.resolve();
const _inflight = new Map(); // key → promise of the batch labelling it
const _failedAt = new Map(); // key → epoch ms of the last failed try
let _labelerForTest = null;

/** Tests point the store somewhere else, and can stand in for the model. */
export function __setPartLabelsFileForTest(file) {
  _file = file || DEFAULT_FILE; _labels = null; _loading = null; _inflight.clear(); _failedAt.clear();
}
export function __setPartLabelerForTest(fn) { _labelerForTest = fn || null; }

export function partLabelsDisabled() { return process.env.PROTO_FAMILIAR_PART_LABELS_DISABLED === '1'; }

// One load, however many reads start at once: every reader must hold the same object.
let _loading = null;
function store() {
  if (_labels) return Promise.resolve(_labels);
  _loading ??= readJsonState(_file, {}).then((s) => {
    _labels = s.labels && typeof s.labels === 'object' ? s.labels : {};
    _loading = null;
    return _labels;
  });
  return _loading;
}

function persist() {
  _writeChain = _writeChain.then(async () => {
    // Oldest go first past the cap. In place: readers hold this same object.
    const entries = Object.entries(_labels ?? {});
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? '')));
      for (const [k] of entries.slice(MAX_ENTRIES)) delete _labels[k];
    }
    await writeJsonState(_file, { labels: _labels });
  }).catch(() => {});
  return _writeChain;
}

/** Labels I already have for these keys (null where there's none). */
export async function cachedPartLabels(keys) {
  const s = await store();
  return keys.map((k) => (k && s[k]?.label) || null);
}

/** The prompt for one batch: [{ n, digest }]. */
export function buildLabelPrompt(batch) {
  const body = batch.map((p) => `Part ${p.n}:\n${p.digest}`).join('\n\n');
  return [
    `I'm making a table of contents for one of my conversation logs, so I can find my way around it later. Below are some of its parts, cut down to the start of each line. "me" is me and "my human" is my human.`,
    '',
    `For each part I write what it's mostly about, in a few plain words, the way I'd jot it in a margin: "morning greeting and day planning", "unexpected issue with the cats", "sorting out the cats, and what we learned". No dates or times (the app adds those), no full sentences, ten words at most.`,
    '',
    `I answer with JSON only: {"labels": [{"part": ${batch[0]?.n ?? 1}, "label": "..."}]}`,
    '',
    body,
  ].join('\n');
}

/** Labels from the model's answer, for the part numbers asked about: Map n → label. */
export function parseLabels(raw, wanted) {
  const out = new Map();
  const cleaned = String(raw ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return out;
  let parsed;
  try { parsed = JSON.parse(m[0]); } catch { return out; }
  const ok = new Set(wanted);
  for (const item of Array.isArray(parsed?.labels) ? parsed.labels : []) {
    const n = Number(item?.part);
    let label = String(item?.label ?? '').replace(/\s+/g, ' ').replace(/^["'“”\[\(\s]+|["'“”\]\)\s.]+$/g, '').trim();
    if (!ok.has(n) || !label) continue;
    if (label.length > MAX_LABEL_CHARS) label = `${label.slice(0, MAX_LABEL_CHARS - 1).trimEnd()}…`;
    out.set(n, label);
  }
  return out;
}

async function labelBatch(batch, callLLM) {
  const s = await store();
  try {
    const raw = await callLLM(buildLabelPrompt(batch));
    const got = parseLabels(raw, batch.map((p) => p.n));
    const at = new Date().toISOString();
    for (const p of batch) {
      const label = got.get(p.n);
      if (label) s[p.key] = { label, at };
      else _failedAt.set(p.key, Date.now());
    }
    if (got.size) await persist();
  } catch (err) {
    for (const p of batch) _failedAt.set(p.key, Date.now());
    console.warn(`[read_file] couldn't label ${batch.length} part${batch.length === 1 ? '' : 's'}: ${err?.message ?? err}`);
  }
}

// Run batches a few at a time. Each part's key points at its batch while it runs.
function labelAll(items, callLLM) {
  const batches = [];
  for (let i = 0; i < items.length; i += BATCH_PARTS) batches.push(items.slice(i, i + BATCH_PARTS));
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      const job = labelBatch(batch, callLLM);
      for (const p of batch) _inflight.set(p.key, job);
      try { await job; } finally { for (const p of batch) if (_inflight.get(p.key) === job) _inflight.delete(p.key); }
    }
  };
  return Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
}

/**
 * Labels for a log's parts. `items` are [{ n, key, digest, settled }]. Uses
 * what's cached, asks the model about settled parts that have none (unless one
 * failed recently or is already being asked about), and waits up to `waitMs`.
 * Returns { labels: (string|null)[], pending } where pending means some
 * labels are still being written. Never throws.
 */
export async function labelsForParts(items, { callLLM = null, waitMs = LABEL_WAIT_MS, now = Date.now() } = {}) {
  try {
    const s = await store();
    const call = _labelerForTest ?? callLLM;
    const missing = items.filter((it) => it.settled && !s[it.key]);
    if (!missing.length || partLabelsDisabled() || typeof call !== 'function') {
      return { labels: items.map((it) => s[it.key]?.label ?? null), pending: false };
    }
    const waits = [];
    const fresh = [];
    for (const it of missing) {
      if (_inflight.has(it.key)) waits.push(_inflight.get(it.key));
      else if (now - (_failedAt.get(it.key) ?? -Infinity) >= RETRY_AFTER_MS) fresh.push(it);
    }
    if (fresh.length) waits.push(labelAll(fresh, call));
    if (waits.length) {
      let timer;
      const work = Promise.all(waits).catch(() => {});
      await Promise.race([work, new Promise((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); })]);
      clearTimeout(timer);
    }
    const labels = items.map((it) => s[it.key]?.label ?? null);
    const pending = missing.some((it) => !s[it.key] && _inflight.has(it.key));
    return { labels, pending };
  } catch (err) {
    console.warn(`[read_file] part labels unavailable: ${err?.message ?? err}`);
    return { labels: items.map(() => null), pending: false };
  }
}
