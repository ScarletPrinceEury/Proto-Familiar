// cache-rates.js: how well each provider's cache works. The rate to compare
// providers by must only count what a provider could have had.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { cacheRates, readCacheRates, repeatedTokens } from '../src/diagnostics/cache-rates.js';
import { readModelCalls } from '../src/diagnostics/model-log.js';

const line = (over = {}) => ({ at: '2026-01-05T12:00:00Z', provider: 'one', in: 1000, cached: 800, chars: 4000, sameStart: 4000, sinceLast: 10, ...over });

test('only what the provider had just seen counts as repeated', () => {
  assert.equal(repeatedTokens(line()), 1000);
  assert.equal(repeatedTokens(line({ sameStart: 1000 })), 250, 'the part that is the same');
  assert.equal(repeatedTokens(line({ sinceLast: 300 })), 1000);
  assert.equal(repeatedTokens(line({ sinceLast: 301 })), 0, 'too long ago');
  assert.equal(repeatedTokens(line({ sinceLast: 0 })), 1000, 'right after');
  assert.equal(repeatedTokens(line({ sinceLast: null })), 0, 'the last one was still running');
  assert.equal(repeatedTokens(line({ sameStart: null, sinceLast: null })), 0, 'the first one from there');
});

test('a new request lowers the plain rate, not the one to compare by', () => {
  const { providers: [p] } = cacheRates([line(), line({ cached: 0, sameStart: null, sinceLast: null })]);
  assert.deepEqual([p.requests, p.input, p.share, p.kept], [2, 2000, 40, 80]);
});

test('a hit on more than the last request had never lifts the rate over 100', () => {
  const { providers: [p] } = cacheRates([line({ cached: 900, sameStart: 400 }), line({ cached: 1200 })]);
  assert.deepEqual([p.share, p.kept], [95, 100]);
});

test('"did not say" is counted apart, and failed requests not at all', () => {
  const { providers } = cacheRates([line({ provider: 'quiet', cached: null }), line({ in: null, cached: null, status: 429 }), line()]);
  assert.deepEqual(providers.map((p) => [p.provider, p.requests, p.unsaid, p.share, p.kept]), [['one', 1, 0, 80, 80], ['quiet', 0, 1, null, null]]);
});

test('per day on my human\'s clock, newest first, the biggest provider first', () => {
  const { days, providers } = cacheRates([
    line({ at: '2026-01-04T23:30:00Z', cached: 0 }), line({ at: '2026-01-04T22:30:00Z' }), line({ provider: 'two', in: 5000, cached: 0 }), line({ provider: 'three', in: 3000, cached: 0 }),
  ], { timeZone: 'Europe/Berlin' });
  assert.deepEqual(days.map((d) => [d.day, d.provider, d.kept]), [['2026-01-05', 'two', 0], ['2026-01-05', 'three', 0], ['2026-01-05', 'one', 0], ['2026-01-04', 'one', 80]]);
  assert.deepEqual(providers.map((p) => p.provider), ['two', 'three', 'one']);
});

test('it reads past the point where the log started a new file, and stops at the days asked for', async () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'pf-cacherates-')), 'model-calls.jsonl');
  assert.deepEqual(await readCacheRates({ file }), { providers: [], days: [] }, 'no log yet');
  const put = (f, rows) => writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  put(file.replace('.jsonl', '.1.jsonl'), [line({ at: '2026-01-01T00:00:00Z', provider: 'long ago' }), line({ at: '2026-01-04T12:00:00Z' })]);
  put(file, [line({ at: '2026-01-05T12:00:00Z' })]);
  const { providers } = await readCacheRates({ file, days: 2, now: Date.parse('2026-01-05T13:00:00Z') });
  assert.deepEqual(providers.map((p) => [p.provider, p.requests]), [['one', 2]]);
  assert.deepEqual((await readModelCalls({ file, limit: 2 })).map((r) => r.at), ['2026-01-05T12:00:00Z', '2026-01-04T12:00:00Z'], 'the list too, newest first');
  assert.equal((await readModelCalls({ file, limit: 1 })).length, 1);
});

test('the page shows it as a table, with the names my human knows', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const from = src.indexOf('function cacheRatesHtml(');
  const html = vm.runInNewContext(`${src.slice(from, src.indexOf('\n}\n', from) + 2)}; cacheRatesHtml`, { teEscapeHtml: (s) => String(s).replace(/</g, '&lt;') });
  assert.equal(html({ providers: [], days: [] }), '', 'nothing yet, nothing shown');
  assert.equal(html(null), '');
  const out = html(cacheRates([line({ in: 2_500_000, cached: 2_000_000 }), line({ provider: 'quiet', cached: null }), line({ provider: '<b>', sinceLast: null })]), (p) => (p === 'one' ? 'Provider One' : p));
  assert.match(out, /Provider One<\/th><td>2\.5 M<\/td><td>80%<\/td><td>80%<\/td>/);
  assert.match(out, /quiet<\/th><td colspan="3">doesn’t say/);
  assert.match(out, /&lt;b><\/th><td>1 K<\/td><td>80%<\/td><td>–<\/td>/);
  assert.match(out, /<td>2026-01-05<\/td>/);
});
