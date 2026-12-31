// boot-server.mjs — boot the REAL server.js in an isolated copy, for
// route-level tests (/api/chat and friends).
//
// server.js keeps its state beside its code (settings.json, logs/, tomes/,
// media/ under REPO_ROOT), so a test can't point it at a temp folder. Instead
// this copies the code a server needs into a temp folder, links node_modules
// (a directory junction on Windows, a symlink elsewhere), writes a settings
// file with a stub model, and starts `node server.js` there on a free port,
// with every background loop, Discord, Unruh and Phylactery switched off.
// Nothing in the working tree is read or written.
//
//   const srv = await bootServer({ settings, stub });   // or null when it can't
//   await srv.post('/api/chat', body); …; await srv.stop();

import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, symlinkSync, writeFileSync, rmSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// The node_modules this checkout actually resolves (a git worktree has none of
// its own and finds the main checkout's by walking up).
const NODE_MODULES = (() => {
  try { return path.dirname(path.dirname(createRequire(path.join(ROOT, 'server.js')).resolve('express/package.json'))); }
  catch { return path.join(ROOT, 'node_modules'); }
})();

// Tracked code the server needs; docs, tests and the Python services stay out.
const SKIP_DIRS = new Set(['tests', 'docs', 'unruh', 'phylactery', 'Research', 'wiki', 'almanac', '.github', '.claude', 'voicebox', 'voices', 'models']);

const OFF = ['ATTRIBUTION_RESWEEP', 'AUDIO_TAGGING', 'BASELINES', 'BROWSER_CDP', 'BROWSE', 'CONTENT_REGATE', 'DISCORD', 'ELAPSED_STAMP',
  'EVENT_ALERTS', 'FOLLOWUPS', 'GAUGE_ESCALATION', 'GCAL', 'MEDIA_RETENTION', 'MEMORIZE', 'MEMORY_LIFECYCLE', 'MEMORY_SWEEP',
  'NEEDS_TRACKING', 'NEXT_CONTACT', 'NOTICING', 'PAGE_WATCH', 'PHYLACTERY', 'PONDERING', 'PONDER_CONSOLIDATE', 'PONDER_WEB',
  'PROACTIVE_SESSION', 'REDDIT', 'REMINDERS', 'ROUTINE_REVIEW', 'TOME_GRADUATION', 'TOME_TAGGING', 'TRACKER_PROJECTION',
  'TRIAGE', 'UNRUH', 'UPDATE', 'VOICE', 'VOICE_CALL', 'WARMTH', 'WEATHER', 'WEBSEARCH', 'ZAI_VISION', 'PART_LABELS', 'HIPPOCAMPUS'];

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter(Boolean).filter((f) => !SKIP_DIRS.has(f.split('/')[0]) && !/\.md$/i.test(f));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/**
 * A stub OpenAI-shaped model. `respond(payload)` returns
 *   { status, json }            → that HTTP response, or
 *   { content, toolCalls?, finish?, reasoning? } → a completion (SSE when payload.stream).
 * Every request body is kept in `.requests`.
 */
export async function startStubModel(respond) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');   // a chunk can end in the middle of a character
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      let p = {};
      try { p = JSON.parse(body || '{}'); } catch { /* keep {} */ }
      requests.push(p);
      let r;
      try { r = await respond(p, requests.length); } catch (err) { r = { status: 500, json: { error: String(err?.message ?? err) } }; }
      if (r?.status) {
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(r.json ?? {}));
      }
      const content = r?.content ?? null;
      const calls = Array.isArray(r?.toolCalls) ? r.toolCalls : [];
      const finish = r?.finish ?? (calls.length ? 'tool_calls' : 'stop');
      if (p.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const delta = { role: 'assistant', ...(content ? { content } : {}), ...(r?.reasoning ? { reasoning_content: r.reasoning } : {}), ...(calls.length ? { tool_calls: calls.map((c, index) => ({ index, ...c })) } : {}) };
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`);
        // The way providers send counts on a stream: one more event, no choices.
        if (r?.usage) res.write(`data: ${JSON.stringify({ choices: [], usage: r.usage })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content, ...(r?.reasoning ? { reasoning_content: r.reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) } }], ...(r?.usage ? { usage: r.usage } : {}) }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${srv.address().port}/v1`,
    requests,
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

/** Poll for something the server writes just after it replies (a log, the outbox). */
export async function waitForValue(read, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let v = null;
    try { v = await read(); } catch { /* not written yet, or caught half-written */ }
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** A tool call in the shape the stub hands back. */
export const toolCall = (name, args, id = `c-${Math.random().toString(36).slice(2, 8)}`) =>
  ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

/**
 * Boot server.js in an isolated copy. Returns { skip } when the copy or the
 * link can't be made, so a test can skip rather than fail. A server that ends
 * by itself while starting throws. `keepOn` names
 * switches from OFF to leave on (e.g. ['DISCORD'] with a fake Discord).
 */
// `unruh: true` runs a real Unruh from this checkout's own folder (`uv run
// --no-sync`, so its environment is never changed) on a database in the temp copy
// (`dbPath` to hand it a prepared one). Skips when its venv isn't there.
// `phylactery: true` does the same with a real Phylactery.
// `files` ({ 'tomes/.x.json': value }) are written into the copy before it starts.
export async function bootServer({ settings = {}, env = {}, keepOn = [], unruh = false, dbPath = null, phylactery = false, files = {}, bootTimeoutMs = 60_000 } = {}) {
  if (unruh && !existsSync(path.join(ROOT, 'unruh', '.venv'))) return { skip: 'Unruh has no venv here' };
  if (phylactery && !existsSync(path.join(ROOT, 'phylactery', '.venv'))) return { skip: 'Phylactery has no venv here' };
  let root;
  try {
    root = mkdtempSync(path.join(os.tmpdir(), 'pf-boot-'));
    for (const f of trackedFiles()) {
      const dest = path.join(root, f);
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(path.join(ROOT, f), dest);
    }
    symlinkSync(NODE_MODULES, path.join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(path.join(root, 'settings.json'), JSON.stringify(settings, null, 2));
    for (const [f, value] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), JSON.stringify(value));
    }
  } catch (err) {
    if (root) try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
    return { skip: `couldn't build the isolated copy: ${err?.message ?? err}` };
  }
  const port = await freePort();
  const childEnv = { ...process.env, PORT: String(port), ...env };
  delete childEnv.NODE_TEST_CONTEXT;   // the child is a real server, not a test
  if (unruh) {
    childEnv.UNRUH_ROOT = path.join(ROOT, 'unruh');
    childEnv.UNRUH_DB_PATH = dbPath ?? path.join(root, 'unruh-test.db');
  }
  if (phylactery) {
    childEnv.PHYLACTERY_ROOT = path.join(ROOT, 'phylactery');
    childEnv.PHYLACTERY_DB_PATH = path.join(root, 'phylactery-test.db');
  }
  for (const k of OFF) if (!keepOn.includes(k) && !(k === 'UNRUH' && unruh) && !(k === 'PHYLACTERY' && phylactery)) childEnv[`PROTO_FAMILIAR_${k}_DISABLED`] = '1';
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  // A server that ends on its own fails whatever test comes next with a bare
  // ECONNREFUSED. Say what happened, with its last words.
  let stopping = false;
  child.on('exit', (code, signal) => {
    if (!stopping) console.error(`[boot-server] the server ended by itself (code ${code}, signal ${signal}). Its last lines:\n${out.split('\n').slice(-25).join('\n')}`);
  });
  const base = `http://127.0.0.1:${port}`;
  const started = Date.now();
  let up = false;
  while (Date.now() - started < bootTimeoutMs && child.exitCode === null) {
    try { if ((await fetch(`${base}/api/health`)).ok) { up = true; break; } } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  const stop = async () => {
    if (child.exitCode === null) {
      stopping = true; child.kill();
      await new Promise((r) => { child.once('exit', r); setTimeout(r, 5000).unref?.(); });
    }
    // The link goes first, so removing the copy can never reach the real
    // node_modules. If it's somehow still there, the copy is left in temp
    // rather than deleted through it.
    const link = path.join(root, 'node_modules');
    try { unlinkSync(link); } catch { try { rmSync(link, { force: true }); } catch { /* checked below */ } }
    if (existsSync(link)) { console.warn(`[boot-server] left ${root} in place: couldn't remove its node_modules link`); return; }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
  };
  if (!up) {
    const log = out;
    const crashed = child.exitCode !== null;
    await stop();
    const why = log.split('\n').find((l) => /Cannot find|Error:/.test(l)) ?? log.split('\n').slice(-8).join(' | ');
    // A server that dies on startup is a broken server, never a reason to skip
    // (a new source file has to be `git add`ed first: the copy is what git knows).
    if (crashed) throw new Error(`the server ended while starting: ${why.trim()}`);
    return { skip: `the server didn't come up: ${why.trim()}`, log };
  }
  // "fetch failed" alone doesn't say whether the server is still there.
  const call = (p, init) => fetch(`${base}${p}`, init).catch((err) => {
    const state = child.exitCode === null && child.signalCode === null ? 'still running' : `gone (code ${child.exitCode}, signal ${child.signalCode})`;
    throw new Error(`${init?.method ?? 'GET'} ${p} got no answer (${err?.cause?.code ?? err?.message}); the server is ${state}. Its last lines:\n${out.split('\n').slice(-25).join('\n')}`, { cause: err });
  });
  const post = async (p, body) => {
    const r = await call(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* SSE or text */ }
    return { status: r.status, text, json };
  };
  const get = async (p) => { const r = await call(p); return r.json().catch(() => null); };
  return {
    base, port, root, post, get, stop,
    log: () => out,
    readLog: (id) => JSON.parse(readFileSync(path.join(root, 'logs', `${id}.json`), 'utf8')),
    hasLog: (id) => existsSync(path.join(root, 'logs', `${id}.json`)),
  };
}

/** The data events of an SSE body, parsed. */
export function sseEvents(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    try { out.push(JSON.parse(line.slice(6))); } catch { /* skip */ }
  }
  return out;
}
