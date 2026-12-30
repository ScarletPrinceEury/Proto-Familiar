// file-parts.js — reading a long file of mine in parts (0.14.145).
//
// read_file used to show only the most recent 48k characters of a session log
// (and the first 64 KB of anything else). The front half of a long conversation
// was out of reach: search_sessions could find a line in it, but I could never
// read the stretch around that line. Now a long file is cut into numbered parts
// in code, the read starts with a list of them (when each part was, and what
// it's about), and read_file opens any part by number.
//
// Pure: rows, parts, part numbers, digests and the read text. The "what it's
// about" labels come from part-labels.js, the sandboxed reads from
// own-files.js, and read-file-parts.js puts them together.
//
// Parts are cut forward from the start, so adding messages to a log only ever
// changes its LAST part: an earlier part keeps its text, its number, and the
// label written for it.

import crypto from 'node:crypto';

import { sessionLocationLabel } from '../sessions/session-log.js';
import { wardLocalNowISO } from '../../relative-time.js';
import { messageText } from '../sessions/session-search.js';

/** A part ends before it would pass this many characters. */
export const PART_TARGET_CHARS = 16_000;
/** Once a part is this long, a pause in the conversation ends it. */
export const PAUSE_BREAK_MIN_CHARS = 6_000;
/** A gap this long between two messages counts as a pause. */
export const PAUSE_MS = 30 * 60_000;
/** What one read of a session log holds (the same amount as before parts). */
export const SESSION_READ_CHARS = 48 * 1024;
/** What one read of any other file holds (the same amount as before parts). */
export const TEXT_READ_CHARS = 64 * 1024;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Wall-clock fields straight from the ISO string, with no timezone maths: the
// same value the raw JSON shows. Tolerant of legacy forms; null when there's
// nothing clock-like.
function isoDate(ts) { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(ts ?? '')); return m ? m[1] : null; }
function isoHM(ts)   { const m = /[T ](\d{2}:\d{2})/.exec(String(ts ?? ''));    return m ? m[1] : null; }

/** A stored time (UTC) as my human's clock shows it. Without a zone, or without one in the stamp, as it stands. */
function onClock(ts, timeZone) {
  if (!timeZone || !/(Z|[+-]\d{2}:?\d{2})$/.test(String(ts ?? ''))) return ts;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? wardLocalNowISO(timeZone, ms) : ts;
}

function speakerFor(m) {
  if (m?.speaker) return m.speaker;
  if (m?.role === 'assistant') return 'me';
  if (m?.role === 'user') return 'my human';
  return m?.role || 'unknown';
}

/** Split text longer than `max` at a line break or space near the end of each piece. */
export function splitLong(text, max) {
  const s = String(text ?? '');
  if (!(max > 0) || s.length <= max) return [s];
  const out = [];
  let rest = s;
  while (rest.length > max) {
    let cut = Math.max(rest.lastIndexOf('\n', max), rest.lastIndexOf(' ', max));
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

// ── Session logs ─────────────────────────────────────────────────────

/** The one-line header of a session log: id, room, date range, message count. */
export function sessionHeader(log, { timeZone = null } = {}) {
  const msgs = Array.isArray(log?.messages) ? log.messages : [];
  const dates = msgs.map((m) => isoDate(onClock(m?.timestamp, timeZone))).filter(Boolean);
  const first = dates[0], last = dates[dates.length - 1];
  const range = !first ? '' : (first === last ? first : `${first} → ${last}`);
  const loc = sessionLocationLabel(log?.location, log?.origin);
  return ['Session', log?.sessionId || '', '·', loc, range ? `· ${range}` : '',
    `· ${msgs.length} message${msgs.length === 1 ? '' : 's'}`,
    timeZone ? `· times are local (${timeZone})` : ''].filter(Boolean).join(' ');
}

/**
 * One transcript row per message: `[HH:MM] speaker: text`. A message too long
 * for one part becomes several rows ("speaker (cont.)"), so every row fits in a
 * part. Each row keeps its message index (`msg`) and time (`t`, epoch ms).
 */
export function sessionRows(log, { pieceChars = PART_TARGET_CHARS, timeZone = null } = {}) {
  const msgs = Array.isArray(log?.messages) ? log.messages : [];
  const rows = [];
  msgs.forEach((m, i) => {
    const content = messageText(m).trim();
    const attach = Array.isArray(m?.attachments) && m.attachments.length
      ? m.attachments.map((a) => `[${a?.kind || 'file'}]`).join(' ')
      : '';
    if (!content && !attach) return;
    const stamp = onClock(m?.timestamp, timeZone);
    const hm = isoHM(stamp);
    const t = Date.parse(String(m?.timestamp ?? ''));
    const who = speakerFor(m);
    const prefix = `${hm ? `[${hm}] ` : ''}${who}`;
    const body = [content, attach].filter(Boolean).join(' ');
    splitLong(body, pieceChars - prefix.length - 16).forEach((piece, k) => rows.push({
      msg: i, date: isoDate(stamp), hm, t: Number.isFinite(t) ? t : null, who,
      text: `${prefix}${k ? ' (cont.)' : ''}: ${piece}`,
    }));
  });
  return rows;
}

/**
 * Cut rows into parts, front to back. A part ends before it would pass
 * `target` characters, or at a pause in the conversation once it's at least
 * `pauseMin` long. Returns [{ from, to, chars }] (row indexes, inclusive).
 */
export function splitRowsIntoParts(rows, {
  target = PART_TARGET_CHARS, pauseMin = PAUSE_BREAK_MIN_CHARS, pauseMs = PAUSE_MS,
} = {}) {
  const parts = [];
  let cur = null;
  rows.forEach((r, i) => {
    const cost = r.text.length + 1;
    if (cur) {
      const prev = rows[i - 1];
      const paused = prev?.t != null && r.t != null && r.t - prev.t >= pauseMs;
      if (cur.chars + cost > target || (paused && cur.chars >= pauseMin)) { parts.push(cur); cur = null; }
    }
    if (!cur) cur = { from: i, to: i, chars: 0 };
    cur.to = i;
    cur.chars += cost;
  });
  if (cur) parts.push(cur);
  return parts;
}

/** Rows from..to as transcript text, with a date line wherever the day changes (and at the start). */
export function renderRows(rows, from, to) {
  const lines = [];
  let day = null;
  for (let i = from; i <= to; i++) {
    const r = rows[i];
    if (r.date && r.date !== day) { lines.push(`— ${r.date} —`); day = r.date; }
    lines.push(r.text);
  }
  return lines.join('\n');
}

function dayLabel(date) {
  const [, mo, d] = String(date).split('-');
  return `${MONTHS[Number(mo) - 1] ?? mo} ${Number(d)}`;
}

/** "Jun 16 14:02–16:40", or "Jun 16 23:10–Jun 17 00:40" across midnight. '' with no times. */
export function sessionSpan(rows, from, to) {
  let a = null, b = null;
  for (let i = from; i <= to; i++) if (rows[i].date) { a = rows[i]; break; }
  for (let i = to; i >= from; i--) if (rows[i].date) { b = rows[i]; break; }
  if (!a) return '';
  const start = `${dayLabel(a.date)}${a.hm ? ` ${a.hm}` : ''}`;
  const end = b.date === a.date ? (b.hm ?? '') : `${dayLabel(b.date)}${b.hm ? ` ${b.hm}` : ''}`;
  return end && !(b.date === a.date && b.hm === a.hm) ? `${start}–${end}` : start;
}

/** How a part opens, for when it has no label yet: `opens with my human: "did you see…"`. */
function openingOf(row) {
  const words = row.text.replace(/^\[\d{2}:\d{2}\] /, '').slice(row.who.length).replace(/^( \(cont\.\))?: /, '')
    .replace(/\s+/g, ' ').trim();
  const clip = words.length > 60 ? `${words.slice(0, 60).trimEnd()}…` : words;
  return `opens with ${row.who}: "${clip}"`;
}

/** A stable key for a part's text (the label cache's key). */
export function partKey(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 20);
}

/**
 * A short digest of a part for whoever labels it: each row cut to its opening
 * `rowClip` characters, and only every k-th row once the whole would pass
 * `maxChars` (spread evenly, first and last kept).
 */
export function partDigest(rows, from, to, { rowClip = 200, maxChars = 4_000 } = {}) {
  const lines = [];
  for (let i = from; i <= to; i++) {
    const s = rows[i].text.replace(/\s+/g, ' ');
    lines.push(s.length > rowClip ? `${s.slice(0, rowClip)}…` : s);
  }
  const total = lines.reduce((n, l) => n + l.length + 1, 0);
  if (total <= maxChars) return lines.join('\n');
  const keep = Math.max(2, Math.floor(lines.length * maxChars / total));
  const step = (lines.length - 1) / (keep - 1);
  const picked = [];
  for (let k = 0; k < keep; k++) picked.push(lines[Math.round(k * step)]);
  return [...new Set(picked)].join('\n');
}

/**
 * A session log cut into parts: { header, rows, parts }, where each part is
 * { n, from, to, chars, span, text, key, digest, opening, lastT }.
 */
export function sessionParts(log, opts = {}) {
  const rows = sessionRows(log, opts);
  // Labels are kept under the text as stored, so they outlast a change of clock.
  const stored = opts.timeZone ? sessionRows(log, { ...opts, timeZone: null }) : rows;
  const parts = splitRowsIntoParts(rows, opts).map((p, k) => {
    const text = renderRows(rows, p.from, p.to);
    let lastT = null;
    for (let i = p.to; i >= p.from; i--) if (rows[i].t != null) { lastT = rows[i].t; break; }
    return {
      ...p, n: k + 1, span: sessionSpan(rows, p.from, p.to), text,
      key: partKey(stored === rows ? text : renderRows(stored, p.from, p.to)),
      digest: partDigest(rows, p.from, p.to), opening: openingOf(rows[p.from]), lastT,
    };
  });
  return { header: sessionHeader(log, opts), rows, parts };
}

/** The number of the part holding message `msgIndex` (1-based), or null. */
export function partOfMessage(sp, msgIndex) {
  const row = sp.rows.findIndex((r) => r.msg === msgIndex);
  if (row < 0) return null;
  return sp.parts.find((p) => row >= p.from && row <= p.to)?.n ?? null;
}

// ── Any other text file ──────────────────────────────────────────────

const HEADING_RE = /^#{1,3}\s+(.+?)\s*#*\s*$/;

/**
 * A text file cut into parts by lines: { parts }, each { n, from, to (line
 * numbers, 1-based), text, span ("lines a–b"), label }. A markdown file starts
 * a new part at a heading once the part is long enough, and labels each part
 * with its headings; anything else is labelled with its first line.
 */
export function textParts(content, {
  markdown = false, target = PART_TARGET_CHARS, pauseMin = PAUSE_BREAK_MIN_CHARS,
} = {}) {
  const rows = [];
  String(content ?? '').split('\n').forEach((line, i) => {
    for (const piece of splitLong(line, target - 1)) rows.push({ line: i + 1, text: piece });
  });
  const parts = [];
  let cur = null;
  for (const r of rows) {
    const cost = r.text.length + 1;
    const heading = markdown && HEADING_RE.test(r.text);
    if (cur && (cur.chars + cost > target || (heading && cur.chars >= pauseMin))) { parts.push(cur); cur = null; }
    if (!cur) cur = { rows: [], chars: 0 };
    cur.rows.push(r);
    cur.chars += cost;
  }
  if (cur) parts.push(cur);
  const clip = (h) => (h.length > 50 ? `${h.slice(0, 50)}…` : h);
  let section = null;   // the heading a part without its own carries on from
  return {
    parts: parts.map((p, k) => {
      const from = p.rows[0].line, to = p.rows[p.rows.length - 1].line;
      const headings = markdown ? p.rows.map((r) => HEADING_RE.exec(r.text)?.[1]).filter(Boolean) : [];
      const first = p.rows.find((r) => r.text.trim())?.text.trim() ?? '';
      const label = headings.length
        ? headings.slice(0, 2).map(clip).join(' · ') + (headings.length > 2 ? ` (+${headings.length - 2} more)` : '')
        : section ? `${clip(section)} (cont.)`
        : (first ? `"${first.length > 60 ? `${first.slice(0, 60)}…` : first}"` : '');
      if (headings.length) section = headings[headings.length - 1];
      return { n: k + 1, from, to, chars: p.chars, span: from === to ? `line ${from}` : `lines ${from}–${to}`,
        text: p.rows.map((r) => r.text).join('\n'), label };
    }),
  };
}

// ── Which parts to open ──────────────────────────────────────────────

/**
 * Read a `part` argument: "3", 3, "3-5", "3–5", "3 to 5", "first", "last".
 * Returns null when none was given, { from, to } for a valid one, or
 * { error } in my own words.
 */
export function parsePartSpec(spec, total) {
  if (spec == null || String(spec).trim() === '') return null;
  const s = String(spec).trim().toLowerCase().replace(/^parts?\s*/, '');
  let from, to;
  if (s === 'first') from = to = 1;
  else if (s === 'last' || s === 'latest') from = to = total;
  else {
    const m = /^(\d+)(?:\s*(?:-|–|—|to|\.\.)\s*(\d+))?$/.exec(s);
    if (!m) return { error: `"${spec}" isn't a part number. It has ${total} parts; I pass one number, like 3, or a few in a row, like "3-5".` };
    from = Number(m[1]);
    to = m[2] != null ? Number(m[2]) : from;
  }
  if (from > to) [from, to] = [to, from];
  if (from < 1 || to > total) {
    return { error: `It has ${total} part${total === 1 ? '' : 's'}, so part ${from === to ? from : `${from}-${to}`} isn't there.` };
  }
  return { from, to };
}

// ── The read ─────────────────────────────────────────────────────────

/**
 * The text of a read of a long file: the header, the list of parts (▸ marks the
 * ones shown), how to open others, then the parts themselves.
 *
 *   parts   — [{ n, span, text, label?, opening? }]; `label` is "what it's about"
 *   spec    — parsePartSpec's { from, to }, or null for a first look
 *   recent  — on a first look, show the newest parts (a log) instead of the first
 *   budget  — characters one read holds; whole parts only, always at least one
 *   pending — some labels are still being written
 *   onShown — told which part numbers the read holds
 */
export function formatPartsRead({ path, header = '', parts, spec = null, recent = false, budget, pending = false, onShown = null }) {
  const total = parts.length;
  const indexLine = (p, shown) => {
    const what = p.label || p.opening || '';
    return `${shown ? '▸' : ' '} ${p.n}. ${[p.span, what].filter(Boolean).join(' · ')}`;
  };
  const block = (p) => `— part ${p.n} of ${total}${p.span ? ` · ${p.span}` : ''} —\n${p.text}`;

  // Measure the list once (marks don't change its length), then fill what's left.
  const head = `${path}${header ? ` — ${header}` : ''}`;
  const listLen = parts.reduce((n, p) => n + indexLine(p, false).length + 1, 0) + 200;
  const room = Math.max(0, budget - head.length - listLen);

  let shown = [];
  let used = 0;
  const fits = (p) => used + p.text.length + 40 <= room || shown.length === 0;
  if (!spec && recent) {
    for (let i = total - 1; i >= 0 && fits(parts[i]); i--) { shown.unshift(parts[i]); used += parts[i].text.length + 40; }
  } else {
    const from = spec ? spec.from : 1, to = spec ? spec.to : total;
    for (let n = from; n <= to && fits(parts[n - 1]); n++) { shown.push(parts[n - 1]); used += parts[n - 1].text.length + 40; }
  }
  const showing = new Set(shown.map((p) => p.n));
  onShown?.([...showing]);
  const a = shown[0].n, b = shown[shown.length - 1].n;
  const range = a === b ? `part ${a}` : `parts ${a}–${b}`;

  const lines = [head, `It's long, so it's in ${total} parts:`, ...parts.map((p) => indexLine(p, showing.has(p.n)))];
  if (!spec) lines.push(`Below: ${range}, ${recent ? 'the most recent' : 'from the top'}. I open others with part (e.g. 2, or "2-3").`);
  else lines.push(`Below: ${range}. I open others with part (e.g. 2, or "2-3").`);
  if (pending) lines.push(`(Some parts don't have a label yet; it'll be there next time I open this.)`);
  lines.push('', shown.map(block).join('\n\n'));
  if (spec && b < spec.to) lines.push('', `(That's all one read holds, so it stops after part ${b}; part ${b + 1} is next.)`);
  return lines.join('\n');
}
