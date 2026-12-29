// model-log.js: one line per request to a model. What the line says has to let
// someone tell "our request changed" from "the provider dropped it".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { startModelCall, readModelCalls, requestParts, sharedStart, usageCounts, modelLogEnabled } from '../src/diagnostics/model-log.js';
import { streamUsageField, isUsageOnlyEvent } from '../src/util/stream-usage.js';

const newFile = () => path.join(mkdtempSync(path.join(os.tmpdir(), 'pf-modellog-')), 'model-calls.jsonl');
const msg = (role, content) => ({ role, content });
const long = (s) => s.repeat(400);
const answer = (usage) => ({ resp: { status: 200, headers: new Headers({ 'x-request-id': 'req-1' }) }, text: JSON.stringify({ choices: [], usage }) });
const written = async (file, n) => {
  for (let i = 0; i < 200; i++) {
    const rows = await readModelCalls({ file });
    if (rows.length >= n) return rows;
    await new Promise((r) => setTimeout(r, 10));
  }
  return readModelCalls({ file });
};

test('0 from the cache and "the provider did not say" are different things', () => {
  assert.equal(usageCounts({ prompt_tokens: 10, completion_tokens: 2 }).cached, null);
  assert.equal(usageCounts({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } }).cached, 0);
  assert.equal(usageCounts({ prompt_tokens: 10, cached_tokens: 7 }).cached, 7);
  assert.deepEqual(usageCounts(null), { in: null, cached: null, out: null });
});

test('the shared start stops at the first part that changed, and names it', () => {
  const tools = [{ type: 'function', function: { name: 'look', description: long('x') } }];
  const base = [msg('system', long('me ')), msg('user', 'hi'), msg('assistant', 'hey')];
  const a = requestParts({ tools, messages: base });
  const grown = requestParts({ tools, messages: [...base, msg('user', 'more')] });
  assert.deepEqual(sharedStart(a, grown), { chars: a.reduce((n, p) => n + p.len, 0), changedAt: 'message 4 of 4' });
  assert.equal(sharedStart(a, requestParts({ tools, messages: [msg('system', long('you ')), ...base.slice(1)] })).changedAt, 'system message');
  assert.deepEqual(sharedStart(a, requestParts({ tools: [], messages: base })).chars, 0, 'the tool list comes first, so losing it changes everything');
  assert.equal(sharedStart(a, a).changedAt, null);
});

test('a line per request: what else ran at the same time, who came in between, and no text', async () => {
  const file = newFile();
  const on = { file, enabled: true };
  const messages = [msg('system', 'MY_PRIVATE_WORDS'), msg('user', 'hello')];
  const ask = (over = {}) => startModelCall({ where: 'web', sessionId: 's-one', provider: 'nanogpt', model: 'big', messages, ...over }, on);

  ask().done(answer({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } }));
  ask({ where: 'noticing', sessionId: null }).done(answer(null));
  ask({ where: 'web', sessionId: 's-two' }).done(answer(null));
  ask({ where: 'memory', sessionId: null, provider: 'zai-coding' }).done(answer(null));
  const second = ask({ messages: [...messages, msg('user', 'again')] });
  const beside = ask({ where: 'triage', sessionId: null, model: 'small' });
  second.done(answer({ prompt_tokens: 120, prompt_tokens_details: { cached_tokens: 96 } }));
  second.done({ error: new Error('called twice') });
  beside.done({ error: new Error('no answer') });

  const rows = (await written(file, 6)).reverse();
  assert.equal(rows.length, 6, 'done twice is still one line');
  const [first, , , , again, triage] = rows;
  assert.equal(first.cached, 0);
  assert.equal(first.sameStart, null);
  assert.equal(first.between, null);
  assert.equal(first.requestId, 'req-1');
  assert.equal(again.cached, 96);
  assert.equal(again.changedAt, 'message 3 of 3');
  assert.equal(again.sameStart, first.chars);
  assert.deepEqual(again.between, ['noticing', 'web (another conversation)'], 'same provider only');
  assert.deepEqual(again.alongside, ['triage (small)']);
  assert.deepEqual(triage.alongside, ['web (big)']);
  assert.equal(triage.status, null);
  assert.match(triage.error, /no answer/);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /MY_PRIVATE_WORDS|hello/);
});

test('requests that end together are written in the order they ended', async () => {
  const file = newFile();
  const calls = Array.from({ length: 40 }, (_, i) => startModelCall({ where: `w${i}`, provider: 'p', model: 'm', messages: [msg('user', String(i))] }, { file, enabled: true }));
  for (const c of calls) c.done(answer(null));
  const rows = (await written(file, 40)).reverse();
  assert.deepEqual(rows.map((r) => r.where), calls.map((_, i) => `w${i}`));
});

test('it can be switched off, stays out of test runs, and never throws into a turn', async () => {
  const file = newFile();
  startModelCall({ provider: 'p', model: 'm', messages: [msg('user', 'x')] }, { file, enabled: false }).done(answer(null));
  assert.equal(existsSync(file), false);
  assert.equal(modelLogEnabled(), false, 'this is a test run');
  const kept = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    assert.equal(modelLogEnabled(), true);
    process.env.PROTO_FAMILIAR_MODEL_LOG_DISABLED = '1';
    assert.equal(modelLogEnabled(), false);
  } finally {
    delete process.env.PROTO_FAMILIAR_MODEL_LOG_DISABLED;
    if (kept !== undefined) process.env.NODE_TEST_CONTEXT = kept;
  }
  const loop = {}; loop.self = loop;
  assert.doesNotThrow(() => startModelCall({ provider: 'p', model: 'm', messages: [loop] }, { file, enabled: true }).done(answer(null)));
});

test('token counts on a stream are only asked for where the provider documents it', () => {
  assert.deepEqual(streamUsageField('nanogpt'), { stream_options: { include_usage: true } });
  for (const p of ['zai', 'zai-coding', 'custom', undefined]) assert.deepEqual(streamUsageField(p), {});
  assert.equal(isUsageOnlyEvent({ choices: [], usage: { prompt_tokens: 1 } }), true);
  assert.equal(isUsageOnlyEvent({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1 } }), false, 'z.ai puts them on the last real event');
  assert.equal(isUsageOnlyEvent({ choices: [] }), false);
});

test('the page says it in words', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const from = src.indexOf('function modelCallRow(');
  const row = vm.runInNewContext(`${src.slice(from, src.indexOf('\n}\n', from) + 2)}; modelCallRow`);
  const base = { at: '2026-01-01T00:00:00Z', where: 'web', model: 'big', ms: 1200, status: 200, in: 1000, chars: 200, sameStart: 180, changedAt: 'message 4 of 5', sinceLast: 40, between: ['noticing'], alongside: [] };
  assert.match(row({ ...base, cached: 0 }).label, /^web: nothing from cache/);
  assert.match(row({ ...base, cached: 900 }).label, /90% of 1.000 tokens from cache/);
  assert.match(row({ ...base, cached: null }).label, /didn't say/);
  assert.match(row({ ...base, status: 429 }).label, /refused \(429\)/);
  assert.match(row({ ...base, status: null, in: null }).label, /no answer/);
  assert.equal(row({ ...base, cached: 0 }).reason, '40 s after the last one from here · 90% the same as that one, then different from message 4 of 5 · in between: noticing');
  assert.match(row({ ...base, sameStart: null }).reason, /first request from here/);
});
