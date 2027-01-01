// Waiting on a long turn over the bridge (0.14.195). Node's fetch gives up after
// five minutes without headers, whatever the caller's own limit is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { patientFetch } from '../src/util/patient-fetch.js';
import { createClaudeCodeBridge } from '../src/bridge/claude-code-bridge.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serve = (handler) => new Promise((resolve) => {
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => handler(b, res, req)); });
  srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, url: `http://127.0.0.1:${srv.address().port}/x`, close: () => { srv.closeAllConnections(); srv.close(); } }));
});
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', 'X-Test': 'yes' }); res.end(JSON.stringify(body)); };

test('sends the body as it is and hands back status, headers and answer', async () => {
  let got;
  const s = await serve((b, res, req) => { got = [req.method, req.headers['content-type'], b]; json(res, 403, { no: 'ünd 🦝' }); });
  try {
    const r = await patientFetch(s.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":"ö 🦝"}' });
    assert.deepEqual(got, ['POST', 'application/json', '{"a":"ö 🦝"}']);
    assert.deepEqual([r.ok, r.status, r.headers.get('X-Test'), r.headers.get('nope'), await r.json()], [false, 403, 'yes', null, { no: 'ünd 🦝' }]);
  } finally { s.close(); }
});

test('its signal ends the wait, before and during, and the other side sees it leave', async () => {
  let left;
  const gone = new Promise((r) => { left = r; });
  const s = await serve((_b, res) => { res.on('close', () => left(true)); });
  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 50);
    await assert.rejects(patientFetch(s.url, { method: 'POST', body: '{}', signal: ctrl.signal }), { name: 'AbortError' });
    assert.equal(await gone, true);
    await assert.rejects(patientFetch(s.url, { signal: ctrl.signal }), { name: 'AbortError' });
  } finally { s.close(); }
});

test('an answer that breaks off, or nobody there, is an error and not half an answer', async () => {
  const s = await serve((_b, res) => { res.writeHead(200, { 'Content-Length': 100 }); res.write('{"ok":'); setTimeout(() => res.destroy(), 20); });
  await assert.rejects(patientFetch(s.url));
  s.close();
  await assert.rejects(patientFetch(s.url), /ECONNREFUSED/);
});

// What Node's fetch does to a turn that takes longer than five minutes.
const GIVES_UP = 'globalThis.fetch = async () => { throw new TypeError("fetch failed"); };';

test('the bridge waits for its turn without Node\'s five-minute limit', async () => {
  const s = await serve((_b, res) => json(res, 200, { choices: [{ finish_reason: 'stop', message: { content: 'Took my time.' } }] }));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-patient-'));
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
    const bridge = createClaudeCodeBridge({
      port: s.port, readSettings: () => ({ userName: 'Robin', webSpeakers: ['Claude Code'] }), connectionForFeature: () => ({ provider: 'openai', apiKey: 'test-key', model: 'm' }),
      logsDir: path.join(dir, 'logs'), stateFile: path.join(dir, 'bridge.json'), log: () => {},
    });
    const out = await bridge.send({ message: 'hey' });
    assert.equal(out.reply, 'Took my time.', JSON.stringify(out));
  } finally { globalThis.fetch = real; s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('so does the script that sends for Claude Code', async () => {
  const s = await serve((_b, res) => json(res, 200, { ok: true, reply: 'Took my time.', toolsUsed: [] }));
  try {
    const { code, out } = await new Promise((resolve) => {
      const p = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(GIVES_UP)}`, path.join(REPO, 'scripts', 'claude-code-bridge.mjs'), '--message', 'hey'], { env: { ...process.env, PROTO_FAMILIAR_PORT: String(s.port) } });
      let o = '';
      p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; });
      p.on('close', (c) => resolve({ code: c, out: o }));
    });
    assert.equal(code, 0, out);
    assert.match(out, /^Took my time\./);
  } finally { s.close(); }
});
