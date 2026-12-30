// read-file-parts.js — read_file, with long files in parts (0.14.145).
//
// Puts the pieces together: the sandboxed read (own-files.js), the parts and
// the read text (file-parts.js), and the labels (part-labels.js). A file that
// fits in one read comes back whole, as before. A longer one comes back as a
// list of its parts plus the parts asked for: the most recent ones of a
// session log, the first ones of anything else, or whichever `part` names.
//
// Also: which part a search hit sits in, so a search result can point at the
// stretch around a line instead of a whole log.

import { REPO_ROOT } from '../../repo-root.js';
import { readOwnFile, loadSessionLog, isSessionLogPath } from '../../own-files.js';
import {
  sessionParts, partOfMessage, renderRows, textParts, parsePartSpec, formatPartsRead,
  SESSION_READ_CHARS, TEXT_READ_CHARS,
} from './file-parts.js';
import { labelsForParts, cachedPartLabels, SETTLED_AFTER_MS, LABEL_WAIT_MS } from './part-labels.js';

/** The biggest file I'll page through (anything past it isn't read). */
const MAX_TEXT_BYTES = 8 * 1024 * 1024;

/**
 * read_file's answer, as the text I get back. `part` is the tool's argument;
 * `callLLM(prompt)` writes part labels (null: no labels this time). `onItems` is
 * told the messages a session log read holds, one by one. Never throws.
 */
export async function readFileInParts(relPath, {
  part = null, root = REPO_ROOT, callLLM = null, waitMs = LABEL_WAIT_MS, now = Date.now(), onItems = null, timeZone = null,
} = {}) {
  try {
    if (isSessionLogPath(relPath)) {
      const s = await loadSessionLog(relPath, { root });
      if (s.ok) return await readSessionInParts(s, { part, callLLM, waitMs, now, onItems, timeZone });
      if (!s.fallback) return `I couldn't read that: ${s.error}.`;
      // not session-shaped (corrupt, or some other JSON): read it as text below
    }
    const got = await readOwnFile(relPath, { root, maxBytes: MAX_TEXT_BYTES });
    if (!got.ok) return `I couldn't read that: ${got.error}.`;
    const r = { ...got, path: got.path.split('\\').join('/') };   // the same path I'd pass back in
    const past = r.truncated ? `\n…(the file goes on past ${MAX_TEXT_BYTES / 1048576} MB, and I don't read further than that)` : '';
    if (r.content.length <= TEXT_READ_CHARS && !r.truncated) {
      return withShortNote(`${r.path}:\n${r.content}`, part);
    }
    const { parts } = textParts(r.content, { markdown: /\.(md|markdown)$/i.test(r.path) });
    if (parts.length < 2) return withShortNote(`${r.path}:\n${r.content}${past}`, part);
    const spec = parsePartSpec(part, parts.length);
    if (spec?.error) return spec.error;
    return formatPartsRead({ path: r.path, parts, spec, recent: false, budget: TEXT_READ_CHARS }) + past;
  } catch (err) {
    return `I couldn't read that: ${err?.message ?? err}.`;
  }
}

function withShortNote(text, part) {
  return part != null && String(part).trim() !== '' ? `${text}\n(It's short enough to read whole, so there are no parts.)` : text;
}

async function readSessionInParts({ path: rel, log }, { part, callLLM, waitMs, now, onItems, timeZone }) {
  const sp = sessionParts(log, { timeZone });
  const itemsOf = (from, to) => sp.rows.slice(from, to + 1).map((r, i) => ({ text: r.text, key: `row:${rel}:${from + i}` }));
  const whole = sp.parts.reduce((n, p) => n + p.text.length + 1, 0);
  if (sp.parts.length < 2 || whole + sp.header.length <= SESSION_READ_CHARS) {
    const text = sp.rows.length ? renderRows(sp.rows, 0, sp.rows.length - 1) : '';
    onItems?.(itemsOf(0, sp.rows.length - 1));
    return withShortNote(`${rel}:\n${sp.header}\n\n${text}`, part);
  }
  const spec = parsePartSpec(part, sp.parts.length);
  if (spec?.error) return spec.error;

  // The last part of a conversation that's still going isn't labelled yet.
  const last = sp.parts[sp.parts.length - 1];
  const quietSince = last.lastT ?? Date.parse(log?.updatedAt ?? '');
  const live = Number.isFinite(quietSince) && now - quietSince < SETTLED_AFTER_MS;
  const items = sp.parts.map((p) => ({ n: p.n, key: p.key, digest: p.digest, settled: !(live && p === last) }));
  const { labels, pending } = await labelsForParts(items, { callLLM, waitMs, now });

  const parts = sp.parts.map((p, i) => ({
    ...p,
    label: labels[i] ? labels[i] + (live && p === last ? ' (still going)' : '') : null,
    opening: `${p.opening}${live && p === last ? ' (still going)' : ''}`,
  }));
  return formatPartsRead({ path: rel, header: sp.header, parts, spec, recent: true, budget: SESSION_READ_CHARS, pending,
    onShown: (ns) => onItems?.(ns.flatMap((n) => itemsOf(sp.parts[n - 1].from, sp.parts[n - 1].to))) });
}

/**
 * Where search hits sit: for each { file, msg } (a log's file name in logsDir
 * and a message index), { path, part, parts, label }. `part` is null when the
 * log fits in one read (there are no parts to name). Never throws.
 */
export async function partsForHits(hits, { root = REPO_ROOT, logsDir = 'logs' } = {}) {
  const byFile = new Map();
  for (const h of hits) if (h?.file && !byFile.has(h.file)) byFile.set(h.file, null);
  for (const file of byFile.keys()) {
    try {
      const s = await loadSessionLog(`${logsDir}/${file}`, { root });
      byFile.set(file, s.ok ? sessionParts(s.log) : null);
    } catch { /* leave it unplaced */ }
  }
  const out = [];
  for (const h of hits) {
    const rel = h?.file ? `${logsDir}/${h.file}` : null;
    const sp = h?.file ? byFile.get(h.file) : null;
    if (!sp) { out.push({ path: rel, part: null, parts: null, label: null }); continue; }
    const whole = sp.parts.reduce((n, p) => n + p.text.length + 1, 0);
    const paged = sp.parts.length > 1 && whole + sp.header.length > SESSION_READ_CHARS;
    const n = paged ? partOfMessage(sp, h.msg) : null;
    out.push({ path: rel, part: n, parts: paged ? sp.parts.length : null, key: n ? sp.parts[n - 1].key : null });
  }
  const labels = await cachedPartLabels(out.map((o) => o.key ?? null));
  return out.map(({ key, ...o }, i) => ({ ...o, label: labels[i] }));
}

/** "part 3 of 6 · the cats" — or '' when the log isn't in parts. */
export function partNote({ part, parts, label } = {}) {
  if (!part) return '';
  return `part ${part} of ${parts}${label ? ` · ${label}` : ''}`;
}
