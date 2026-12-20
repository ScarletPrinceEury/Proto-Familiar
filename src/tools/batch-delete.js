/**
 * Removing several things at once: schedule items, intentions, memories
 * (0.14.165, ward-approved).
 *
 * One id at a time meant a weekly rebuild of nine reminders was nine calls, and
 * a pile of near-duplicate intentions was a round each. The Familiar can now name
 * a set: exact ids, or filters (a label or text pattern, a type, a date range, a
 * pondering thread). Every batch takes two calls, the same as the calendar push:
 *   1. the first call removes nothing; it lists exactly what matches and hands
 *      back a one-time code bound to that exact set;
 *   2. the second call, with the same filters and that code, removes exactly
 *      those items. If the set changed in between, the code doesn't fit and the
 *      new list comes back instead.
 * Everything removed is written to logs/batch-deletes.jsonl first (memories also
 * get Phylactery's own snapshot), so nothing is lost for good by mistake.
 *
 * Patterns: "/regex/" is a regular expression (case-insensitive); anything else
 * is plain text matched anywhere, case-insensitive. A batch always needs
 * something that narrows it (ids, a pattern, a date range, a thread): never
 * "everything of a type".
 *
 * Ward decisions built in: reminders with a set time are only removed in a
 * conversation with my human (not from a quiet moment), because my human often
 * relies on several reminders for one thing; memories in bulk the same.
 * The calls to Unruh / Phylactery are injected (tests use fakes).
 */
import path from 'path';
import { promises as fsp } from 'fs';
import { REPO_ROOT } from '../../repo-root.js';
import { issueCode, takeCode } from '../util/confirm-codes.js';
import { threadRefFor } from '../pondering/thread-ref.js';

export const MAX_BATCH = 100;
const ARCHIVE_FILE = path.join(REPO_ROOT, 'logs', 'batch-deletes.jsonl');

/** Write what's about to go, before it goes. Never throws. */
export async function archiveRemoved(entry, file = ARCHIVE_FILE) {
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.appendFile(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
    return true;
  } catch (err) {
    console.error('[batch-delete] archiving failed:', err?.message ?? err);
    return false;
  }
}

/**
 * A matcher for a pattern: "/…/flags" is a regex, anything else plain text.
 * Returns { test(str) } or { error }. Empty → null (no filter).
 */
export function compilePattern(p) {
  const raw = String(p ?? '').trim();
  if (!raw) return null;
  if (raw.length > 300) return { error: 'that pattern is too long' };
  const m = /^\/(.+)\/([a-z]*)$/s.exec(raw);
  if (m) {
    try {
      const flags = m[2].includes('i') ? m[2] : `${m[2]}i`;
      const re = new RegExp(m[1], flags.replace(/[^gimsuy]/g, ''));
      return { test: (s) => { re.lastIndex = 0; return re.test(String(s ?? '')); }, regex: true };
    } catch (err) {
      return { error: `"${raw}" isn't a pattern I can read: ${err.message}` };
    }
  }
  const needle = raw.toLowerCase();
  return { test: (s) => String(s ?? '').toLowerCase().includes(needle), regex: false };
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** Local-naive bounds: a date-only "to" includes that whole day. */
export function normalizeSpan(from, to) {
  const f = String(from ?? '').trim();
  const t = String(to ?? '').trim();
  return {
    from: f ? (DATE_ONLY.test(f) ? `${f}T00:00:00` : f.replace('Z', '').slice(0, 19)) : null,
    to:   t ? (DATE_ONLY.test(t) ? `${t}T23:59:59` : t.replace('Z', '').slice(0, 19)) : null,
  };
}
export function inSpan(when, span) {
  const w = String(when ?? '').replace('Z', '').slice(0, 19);
  if (!w) return false;
  const full = w.length === 10 ? `${w}T00:00:00` : w;
  return (!span.from || full >= span.from) && (!span.to || full <= span.to);
}

/**
 * The shared two-call flow. `items` are what match (each with `id`); `describe`
 * makes one line per item; `exec(item)` removes one and resolves truthy on
 * success. Returns the text for the Familiar.
 */
export async function runBatch({ kind, tool, noun, items, describe, confirm, exec, notes = [], archive = archiveRemoved, max = MAX_BATCH }) {
  const byId = new Map();
  for (const it of items) if (it?.id && !byId.has(it.id)) byId.set(it.id, it);
  const list = [...byId.values()];
  const tail = notes.length ? `\n${notes.join('\n')}` : '';
  if (!list.length) return `Nothing matches, so nothing was removed.${tail}`;
  if (list.length > max) return `${list.length} ${noun} match, more than I remove in one go (${max}). Nothing was removed; I narrow it down (a date range, a pattern, a type).${tail}`;
  const key = `${kind}:${list.map(i => i.id).sort().join(',')}`;
  if (!takeCode(confirm, key)) {
    const code = issueCode(key);
    return `Nothing was removed yet. These ${list.length} ${noun} match:\n${list.map(describe).join('\n')}\nTo remove exactly these, I call ${tool} again with the same filters and confirm: "${code}" (good for 30 minutes). If the list isn't what I meant, I change the filters instead.${tail}`;
  }
  await archive({ kind, items: list });
  const done = [], failed = [];
  for (const it of list) {
    let ok = false;
    try { ok = !!(await exec(it)); } catch { ok = false; }
    (ok ? done : failed).push(it.id);
  }
  return `Removed ${done.length} ${noun}${done.length ? `: ${done.join(', ')}` : ''}.`
    + (failed.length ? ` These didn't go: ${failed.join(', ')}.` : '')
    + ' (A copy of each is in logs/batch-deletes.jsonl.)';
}

const ROOM_ONLY = "This is something I only do in my human's own room, so nothing was removed.";
const hhmmDate = (w) => {
  const s = String(w ?? '').replace('Z', '');
  return s.length >= 16 ? `${s.slice(0, 10)} ${s.slice(11, 16)}` : s.slice(0, 10);
};

// ── Schedule items ─────────────────────────────────────────────────────────

const BATCH_TYPES = new Set(['event', 'task', 'reminder', 'hold']);

/**
 * deps: { getNode({id}) → {ok,node}, getWindow({from_ts,to_ts,limit}) → {nodes},
 *         deleteNode({id}) → {ok,deleted}, nowIso() → local-naive now, archive? }
 * ctx: the tool context (wardPrivate, noticing).
 */
export async function scheduleBatch(args = {}, ctx = {}, deps) {
  if (ctx?.wardPrivate !== true) return ROOM_ONLY;
  const ids = (Array.isArray(args.ids) ? args.ids : []).map(x => String(x ?? '').trim()).filter(Boolean);
  const label = compilePattern(args.label);
  if (label?.error) return `Nothing was removed: ${label.error}.`;
  const type = String(args.type ?? '').trim().toLowerCase() || null;
  if (type && !BATCH_TYPES.has(type)) return `Nothing was removed: type is one of ${[...BATCH_TYPES].join(', ')}.`;
  const span = normalizeSpan(args.from, args.to);
  if (!ids.length && !label && !span.from && !span.to) {
    return 'Nothing was removed: I need ids, a label pattern, or a date range (from/to) to know what to remove.';
  }
  let nodes = [];
  if (ids.length) {
    for (const id of ids) {
      const got = await deps.getNode({ id }).catch(() => null);
      if (got?.node) nodes.push(got.node);
    }
  } else {
    const from = span.from ?? deps.nowIso();
    const to = span.to ?? `${String(Number(from.slice(0, 4)) + 1)}${from.slice(4)}`;
    const win = await deps.getWindow({ from_ts: from, to_ts: to, limit: 500 });
    if (win?.ok === false) return `I couldn't read the schedule: ${win.error ?? 'Unruh unavailable'}.`;
    nodes = (Array.isArray(win?.nodes) ? win.nodes : []).filter(n => inSpan(n.when, { from, to }));
  }
  const liveWithWard = ctx?.noticing !== true;
  const skipped = { done: 0, synced: 0, series: 0, other: 0, reminders: 0 };
  const items = nodes.filter((n) => {
    if (type && n.type !== type) return false;
    if (label && !label.test(n.label)) return false;
    if (!BATCH_TYPES.has(n.type)) { skipped.other++; return false; }
    if (n.resolution) { skipped.done++; return false; }
    if (n.payload?.source === 'gcal') { skipped.synced++; return false; }
    if (n.payload?.recurrence) { skipped.series++; return false; }
    if (n.type === 'reminder' && n.when && !liveWithWard) { skipped.reminders++; return false; }
    return true;
  });
  const notes = [];
  if (skipped.synced) notes.push(`${skipped.synced} from the calendar sync (📅) were left alone: those I resolve, or they're deleted in Google Calendar.`);
  if (skipped.series) notes.push(`${skipped.series} repeating ones were left alone: a series ends with schedule_resolve and scope:'series'.`);
  if (skipped.reminders) notes.push(`${skipped.reminders} reminders with a set time were left alone: I only remove those when my human asks me to, in a conversation with them.`);
  if (skipped.done) notes.push(`${skipped.done} already finished ones were left as they are.`);
  return runBatch({
    kind: 'schedule', tool: 'schedule_delete_many', noun: 'schedule items', items, notes,
    describe: (n) => `- ${n.label ?? '(untitled)'} [${n.type}] ${hhmmDate(n.when) || 'no time'} (id ${n.id})`,
    confirm: args.confirm,
    exec: async (n) => { const r = await deps.deleteNode({ id: n.id }); return r?.ok && r.deleted !== false; },
    ...(deps.archive ? { archive: deps.archive } : {}),
  });
}

// ── Intentions ─────────────────────────────────────────────────────────────

/** deps: { list({limit}) → {intentions}, drop({id}) → {ok}, archive? } */
export async function intentionBatch(args = {}, ctx = {}, deps) {
  const ids = (Array.isArray(args.ids) ? args.ids : []).map(x => String(x ?? '').trim()).filter(Boolean);
  const what = compilePattern(args.what);
  if (what?.error) return `Nothing was dropped: ${what.error}.`;
  const thread = String(args.thread ?? '').trim();
  const source = String(args.source ?? '').trim();
  const trigger = String(args.trigger ?? '').trim();
  if (!ids.length && !what && !thread && !source) {
    return 'Nothing was dropped: I need ids, a what pattern, a thread, or a source to know which ones.';
  }
  const data = await deps.list({ limit: 500 });
  if (data?.ok === false) return `I couldn't read my intentions: ${data.error ?? 'Unruh unavailable'}.`;
  const ref = thread ? threadRefFor(thread) : null;
  const threadText = thread.toLowerCase();
  const items = (Array.isArray(data?.intentions) ? data.intentions : []).filter((i) => {
    if ((i.status ?? 'active') !== 'active') return false;
    if (ids.length && !ids.includes(i.id)) return false;
    if (what && !what.test(i.what)) return false;
    if (source && i.source !== source) return false;
    if (trigger && i.trigger?.kind !== trigger) return false;
    if (thread && !((Array.isArray(i.refs) && i.refs.includes(ref)) || String(i.why ?? '').toLowerCase().includes(threadText))) return false;
    return true;
  });
  return runBatch({
    kind: 'intention', tool: 'intention_drop_many', noun: 'intentions', items,
    describe: (i) => `- (${i.id}) ${String(i.what).replace(/\s+/g, ' ').slice(0, 90)} · ${i.trigger?.kind ?? 'none'}${i.source ? `, from ${i.source}` : ''}`,
    confirm: args.confirm,
    exec: async (i) => { const r = await deps.drop({ id: i.id }); return r?.ok !== false; },
    ...(deps.archive ? { archive: deps.archive } : {}),
  });
}

// ── Memories ───────────────────────────────────────────────────────────────

/**
 * deps: { readById({id}) → {ok,id,date,content}, search({query,maxResults}),
 *         list({limit,offset}) → {memories}, del({id}) → {ok}, archive? }
 */
export async function memoryBatch(args = {}, ctx = {}, deps) {
  if (ctx?.wardPrivate !== true) return ROOM_ONLY;
  if (ctx?.noticing === true) return 'I clear memories in bulk only in a conversation with my human, so nothing was removed.';
  const ids = (Array.isArray(args.ids) ? args.ids : []).map(x => String(x ?? '').trim()).filter(Boolean);
  const content = compilePattern(args.content);
  if (content?.error) return `Nothing was removed: ${content.error}.`;
  const query = String(args.query ?? '').trim();
  const span = normalizeSpan(args.from, args.to);
  if (!ids.length && !content && !query && !span.from && !span.to) {
    return 'Nothing was removed: I need ids, a search, a content pattern, or a date range to know which memories.';
  }
  let rows = [];
  if (ids.length) {
    for (const id of ids) {
      const r = await deps.readById({ id }).catch(() => null);
      if (r?.ok !== false && r?.id) rows.push({ id: r.id, date: r.date ?? '', content: r.content ?? '' });
    }
  } else if (query) {
    const r = await deps.search({ query, maxResults: 50 });
    const list = Array.isArray(r) ? r : (r?.results ?? r?.memories ?? []);
    rows = list.map(m => ({ id: m.id, date: m.date ?? m.key ?? '', content: m.content ?? m.excerpt ?? m.text ?? '' }));
  } else {
    for (let page = 0; page < 5; page++) {
      const r = await deps.list({ limit: 200, offset: page * 200 });
      const list = Array.isArray(r?.memories) ? r.memories : [];
      rows.push(...list.map(m => ({ id: m.id, date: m.key ?? m.date ?? '', content: m.content ?? '' })));
      if (list.length < 200) break;
    }
  }
  const items = rows.filter(m => m.id
    && (!content || content.test(m.content))
    && ((!span.from && !span.to) || inSpan(String(m.date).slice(0, 10), span)));
  return runBatch({
    kind: 'memory', tool: 'memory_delete_many', noun: 'memories', items,
    describe: (m) => `- (${m.id}) ${String(m.date).slice(0, 10)} ${String(m.content).split('\n')[0].replace(/\s+/g, ' ').slice(0, 90)}`,
    confirm: args.confirm,
    exec: async (m) => { const r = await deps.del({ id: m.id }); return r?.ok !== false; },
    ...(deps.archive ? { archive: deps.archive } : {}),
  });
}
