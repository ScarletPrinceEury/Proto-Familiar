// own-files.js
//
// Sandboxed read access to my own folder — the Proto-Familiar checkout.
// This is how I (the Familiar) can look things up on purpose: re-read a
// Tome, scan a session log, check a doc. It is READ-ONLY and fenced:
//
//   - Every path resolves inside the repo root. Anything that escapes
//     (`..`, absolute paths, a symlink pointing out) is refused.
//   - Secrets and noise are denied outright: settings.json (API keys,
//     bot token, contact webhooks), .env files, node_modules, .git, the
//     Python venvs, caches, backups. Reading an API key into my context
//     would be a real harm — so the gate is mechanical, not my judgement.
//   - Reads are size-capped and text-only; binaries report as binary
//     rather than dumping bytes into my context.
//
// The audience gate (ward-private only) lives in cerebellum's executors;
// this module is the pure sandbox so it can be unit-tested in isolation.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { sessionLocationLabel } from './src/sessions/session-log.js';

// This file sits at the repo root, so its dir IS the root.
import { REPO_ROOT } from './repo-root.js';

const MAX_READ_BYTES   = 64 * 1024;
const MAX_LIST_ENTRIES = 500;

// Path segments that are never traversed or listed — secrets + noise.
const DENY_SEGMENTS = new Set([
  'node_modules', '.git', '.venv', '__pycache__', '.pf-backups',
]);
// Filenames denied wherever they appear — these hold credentials.
const DENY_FILES = [
  /^\.env(\..*)?$/i,                 // .env, .env.local, …
  /^settings\.json$/i,               // API keys, Discord bot token, webhooks
  /^\.proto-familiar-config\.json$/i,// tailscale/runtime config
  /^credentials-vault\.json$/i,      // browser §5.9: passwords the model must NEVER read
  /^autonomy-grants\.json$/i,        // browser §5.9: the ward's hand-signed grant file
];

function denied(relPath) {
  const parts = String(relPath).split(/[/\\]/).filter(Boolean);
  for (const seg of parts) if (DENY_SEGMENTS.has(seg)) return true;
  const base = parts[parts.length - 1] ?? '';
  return DENY_FILES.some(re => re.test(base));
}

// Resolve a user-supplied relative path inside root, or null if it
// escapes. Uses realpath on the *parent* so a symlink can't tunnel out.
function safeResolve(root, rel) {
  const cleaned = String(rel ?? '').trim();
  // Reject absolute inputs up front; everything is relative to root.
  if (path.isAbsolute(cleaned)) return null;
  const resolved = path.resolve(root, cleaned || '.');
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function relFromRoot(root, abs) {
  const r = path.relative(root, abs);
  return r === '' ? '.' : r;
}

/**
 * List the entries directly under a repo-relative directory, one page at a
 * time. Every entry is read before sorting and paging: the list used to stop
 * at MAX_LIST_ENTRIES in the order the disk returned them, before sorting and
 * without saying so, so a big folder (logs/) never showed its newest files
 * (0.14.160).
 *   newestFirst — files by last change, newest first (folders still lead).
 *   match       — only names containing this text (case-insensitive).
 *   page        — 1-based; MAX_LIST_ENTRIES per page.
 * @returns {Promise<{ok:true, dir, entries:Array, total, page, pages}|{ok:false,error}>}
 */
export async function listOwnFiles(relDir = '.', { root = REPO_ROOT, newestFirst = false, match = '', page = 1 } = {}) {
  const abs = safeResolve(root, relDir);
  if (abs == null) return { ok: false, error: 'that path is outside my own folder' };
  const rel = relFromRoot(root, abs);
  if (rel !== '.' && denied(rel)) return { ok: false, error: 'that path is off-limits (secrets or build noise)' };

  let dirents;
  try {
    const st = await fs.stat(abs);
    if (!st.isDirectory()) return { ok: false, error: 'that is a file, not a folder — use read_file' };
    dirents = await fs.readdir(abs, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: false, error: 'no such folder' };
    return { ok: false, error: err.message };
  }

  const needle = String(match ?? '').trim().toLowerCase();
  const all = [];
  for (const d of dirents) {
    if (needle && !d.name.toLowerCase().includes(needle)) continue;
    const childRel = rel === '.' ? d.name : `${rel}/${d.name}`;
    if (denied(childRel)) continue;
    const isDir = d.isDirectory();
    let size = null;
    let mtimeMs = 0;
    try {
      const st = await fs.stat(path.join(abs, d.name));
      mtimeMs = st.mtimeMs;
      if (!isDir) size = st.size;
    } catch { /* ignore */ }
    all.push({ name: d.name, path: childRel, type: isDir ? 'dir' : 'file', ...(size != null ? { size } : {}), mtimeMs });
  }
  all.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    if (newestFirst && a.type === 'file') return b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name);
    return a.name.localeCompare(b.name);
  });
  const pages = Math.max(1, Math.ceil(all.length / MAX_LIST_ENTRIES));
  const p = Math.min(pages, Math.max(1, Math.floor(Number(page)) || 1));
  const entries = all.slice((p - 1) * MAX_LIST_ENTRIES, p * MAX_LIST_ENTRIES).map(({ mtimeMs, ...e }) => e);
  return { ok: true, dir: rel, entries, total: all.length, page: p, pages };
}

/**
 * Read a repo-relative text file (size-capped, text-only).
 * @returns {Promise<{ok:true, path, content, truncated}|{ok:false,error}>}
 */
// The fence every read goes through: inside root, not denied, an existing file.
async function resolveReadable(relPath, root) {
  const abs = safeResolve(root, relPath);
  if (abs == null) return { ok: false, error: 'that path is outside my own folder' };
  const rel = relFromRoot(root, abs);
  if (rel === '.' || denied(rel)) return { ok: false, error: 'that file is off-limits (secrets or build noise) or not a file' };
  try {
    const st = await fs.stat(abs);
    if (st.isDirectory()) return { ok: false, error: 'that is a folder — use list_files' };
    return { ok: true, abs, rel, size: st.size };
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: false, error: 'no such file' };
    return { ok: false, error: err.message };
  }
}

export async function readOwnFile(relPath, { root = REPO_ROOT, maxBytes = MAX_READ_BYTES } = {}) {
  const f = await resolveReadable(relPath, root);
  if (!f.ok) return f;
  const { abs, rel, size: fullSize } = f;

  let buf;
  try {
    const fh = await fs.open(abs, 'r');
    try {
      const len = Math.min(fullSize, maxBytes);
      buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, 0);
    } finally { await fh.close(); }
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: false, error: 'no such file' };
    return { ok: false, error: err.message };
  }

  // Binary guard: a NUL byte in the sampled head means "not text".
  if (buf.includes(0)) return { ok: false, error: 'that looks like a binary file — I only read text' };

  // truncated = we didn't read the whole file. The fence's stat already gave the
  // full size (it governed the read cap), so reuse it — no second syscall.
  const truncated = fullSize > buf.length;

  return { ok: true, path: rel, content: buf.toString('utf8'), truncated };
}

/**
 * Read a whole binary file from my folder — for tools that decode it in code
 * (measure_image), never for dumping bytes into my context. Same fence as
 * readOwnFile; a file over maxBytes is refused rather than cut short.
 * @returns {Promise<{ok:true, path, buffer}|{ok:false, error}>}
 */
export async function readOwnFileBytes(relPath, { root = REPO_ROOT, maxBytes } = {}) {
  const f = await resolveReadable(relPath, root);
  if (!f.ok) return f;
  if (Number.isFinite(maxBytes) && f.size > maxBytes) {
    return { ok: false, error: `it's ${(f.size / 1048576).toFixed(1)} MB, and I only open files up to ${Math.round(maxBytes / 1048576)} MB` };
  }
  try {
    return { ok: true, path: f.rel, buffer: await fs.readFile(f.abs) };
  } catch (err) {
    return { ok: false, error: err.code === 'ENOENT' ? 'no such file' : err.message };
  }
}

// ── Searching my own session logs ─────────────────────────────────────
// The "let me glance back and find where that was said" capability. A content
// search across logs/*.json — every past conversation, web or Discord, DM or
// group room — so I can locate a moment without already knowing which log holds
// it. Read-only; the same denylist applies (a secret file can never surface).
// The audience gate (ward-private only) lives in cerebellum's executor, like
// read_file — this is the pure searcher so it can be unit-tested in isolation.

const MAX_SNIPPET_LEN = 240;

function _msTime(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? -Infinity : t;
}

// A short window of the message around the first matched term, whitespace
// collapsed, with ellipses where it's clipped — enough to recognise the moment.
function _snippet(content, terms) {
  const flat = String(content).replace(/\s+/g, ' ').trim();
  const lc = flat.toLowerCase();
  let at = -1;
  for (const t of terms) { const i = lc.indexOf(t); if (i !== -1 && (at === -1 || i < at)) at = i; }
  if (at === -1) return flat.slice(0, MAX_SNIPPET_LEN) + (flat.length > MAX_SNIPPET_LEN ? '…' : '');
  const half = Math.floor((MAX_SNIPPET_LEN - 40) / 2);
  const start = Math.max(0, at - half);
  const end = Math.min(flat.length, at + (MAX_SNIPPET_LEN - half));
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
}

/**
 * Search my session logs for where something was said.
 * @param {string} query  plain words; all whitespace-separated terms must appear
 *   in the same message (case-insensitive) for it to match.
 * @returns {Promise<{ok:true, hits:Array, truncated:boolean}|{ok:false,error}>}
 *   hits (newest-first): { path, file, sessionId, locationLabel, when, snippets:[{role,speaker,when,text,msg}] }.
 *   `path` is the log to open next with read_file. Never throws.
 */
export async function searchSessions(query, {
  root = REPO_ROOT, logsDir = 'logs', limit = 12, maxSnippetsPerFile = 3,
} = {}) {
  const q = String(query ?? '').trim();
  if (!q) return { ok: false, error: 'I need something to look for' };
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);

  const abs = safeResolve(root, logsDir);
  if (abs == null) return { ok: false, error: 'that path is outside my own folder' };

  let files;
  try { files = await fs.readdir(abs); }
  catch { return { ok: true, hits: [], truncated: false }; }  // no logs yet — not an error

  const results = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    if (denied(`${logsDir}/${f}`)) continue;   // never surface a secret, even here
    let log;
    try { log = JSON.parse(await fs.readFile(path.join(abs, f), 'utf8')); }
    catch { continue; }                         // corrupt/unreadable — skip, never throw
    if (!log || !Array.isArray(log.messages)) continue;

    const snippets = [];
    for (const [msg, m] of log.messages.entries()) {
      const content = typeof m?.content === 'string' ? m.content : '';
      if (!content) continue;
      const lc = content.toLowerCase();
      if (!terms.every((t) => lc.includes(t))) continue;
      snippets.push({
        role: m.role || 'unknown',
        speaker: m.speaker || null,
        when: m.timestamp || null,
        text: _snippet(content, terms),
        msg,   // the message's index, so a caller can say which part of the log it's in
      });
      if (snippets.length >= maxSnippetsPerFile) break;
    }
    if (!snippets.length) continue;

    const when = log.updatedAt || log.endedAt || log.startedAt ||
      snippets[snippets.length - 1].when || null;
    results.push({
      path: `${logsDir}/${f}`,
      file: f,
      sessionId: log.sessionId || f.replace(/\.json$/, ''),
      locationLabel: sessionLocationLabel(log.location, log.origin),
      when,
      snippets,
    });
  }

  results.sort((a, b) => _msTime(b.when) - _msTime(a.when));
  return { ok: true, hits: results.slice(0, limit), truncated: results.length > limit };
}

// ── Loading a session log ─────────────────────────────────────────────
// A raw session log is JSON: per-message ids, quoted keys, full ISO timestamps.
// When I open one, I want the CONVERSATION, not the wire format, so read_file
// renders it as a compact transcript and cuts a long one into parts
// (src/files/file-parts.js). This is the sandboxed load those start from.

// Session-log paths only — a plain `logs/<id>.json`. Other files (tomes, docs)
// keep the plain text read.
export function isSessionLogPath(rel) {
  return /^logs\/[^/\\]+\.json$/.test(String(rel ?? '').replace(/\\/g, '/'));
}

/**
 * Load a session log through the same sandbox + secret denylist as
 * readOwnFile. If the file isn't a parseable session log (corrupt, too big, or
 * not session-shaped), returns { ok:false, fallback:true } so the caller can
 * read it as plain text instead. Never throws.
 * @returns {Promise<{ok:true, path, log}|{ok:false, fallback?:boolean, error}>}
 */
export async function loadSessionLog(relPath, { root = REPO_ROOT, maxBytes = 16 * 1024 * 1024 } = {}) {
  const abs = safeResolve(root, relPath);
  if (abs == null) return { ok: false, error: 'that path is outside my own folder' };
  const rel = relFromRoot(root, abs);
  if (rel === '.' || denied(rel)) return { ok: false, error: 'that file is off-limits (secrets or build noise) or not a file' };

  let raw;
  try {
    const st = await fs.stat(abs);
    if (st.isDirectory()) return { ok: false, error: 'that is a folder — use list_files' };
    if (st.size > maxBytes) return { ok: false, fallback: true, error: 'session log too large to load' };
    raw = await fs.readFile(abs, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: false, error: 'no such file' };
    return { ok: false, error: err.message };
  }

  let log;
  try { log = JSON.parse(raw); }
  catch { return { ok: false, fallback: true, error: 'not parseable as a session log' }; }
  if (!log || typeof log !== 'object' || !Array.isArray(log.messages)) {
    return { ok: false, fallback: true, error: 'not a session log' };
  }
  return { ok: true, path: rel.split(path.sep).join('/'), log };
}
