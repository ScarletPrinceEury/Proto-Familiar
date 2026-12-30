// read_file in parts (0.14.145).
//
// The Familiar could find a line in the front half of a long log with
// search_sessions, but read_file only ever showed the newest 48k characters,
// so the stretch around that line was out of reach. Now a long file is cut
// into numbered parts, the read starts with a list of them (when each was,
// what it's about), and `part` opens any of them. These pin the cutting, the
// part numbers, the labels, and the tools end to end.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fp = await import('../src/files/file-parts.js');
const pl = await import('../src/files/part-labels.js');
const { readFileInParts, partsForHits, partNote } = await import('../src/files/read-file-parts.js');

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-read-parts-'));
let fileN = 0;
const freshLabels = () => pl.__setPartLabelsFileForTest(path.join(tmp, `labels-${++fileN}.json`));

// A long conversation: `stretches` runs of `per` messages a minute apart, with
// an hour's pause between runs. Each run is ~13k characters, so each one is a
// part of its own, and six of them are well past one read.
function longLog({ id = 's-long', stretches = 6, per = 40, start = '2026-06-16T10:00:00Z', extra = {} } = {}) {
  const messages = [];
  let t = Date.parse(start);
  for (let s = 0; s < stretches; s++) {
    for (let i = 0; i < per; i++) {
      messages.push({
        role: i % 2 ? 'assistant' : 'user',
        content: `stretch ${s} line ${i}${extra[`${s}:${i}`] ? ` ${extra[`${s}:${i}`]}` : ''} ${'word '.repeat(60)}`,
        timestamp: new Date(t).toISOString(),
      });
      t += 60_000;
    }
    t += 60 * 60_000;
  }
  return { sessionId: id, location: { platform: 'web', label: 'Web chat' }, messages };
}

// A stand-in for the model: labels every part it's asked about, and counts calls.
function fakeLabeler({ delayMs = 0, fail = false } = {}) {
  const calls = [];
  const fn = async (prompt) => {
    calls.push(prompt);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (fail) throw new Error('provider down');
    const ns = [...prompt.matchAll(/^Part (\d+):$/gm)].map((m) => Number(m[1]));
    return JSON.stringify({ labels: ns.map((n) => ({ part: n, label: `topic of part ${n}` })) });
  };
  fn.calls = calls;
  return fn;
}

// ── the transcript ──────────────────────────────────────────────────

test('rows: a compact transcript with speakers, no JSON scaffolding', () => {
  const log = {
    sessionId: 's-1', location: { platform: 'discord', kind: 'guild', label: '#general' },
    messages: [
      { id: 'uuid-aaaa-bbbb', role: 'user', speaker: 'Rowan', content: 'hi there', timestamp: '2026-06-14T14:03:00Z' },
      { id: 'uuid-cccc-dddd', role: 'assistant', content: 'hello Rowan', timestamp: '2026-06-14T14:04:00Z' },
      { role: 'user', content: [{ type: 'text', text: 'look at this' }], attachments: [{ kind: 'image' }], timestamp: '2026-06-15T09:00:00Z' },
      { role: 'assistant', content: null, tool_calls: [{}], timestamp: '2026-06-15T09:01:00Z' },
    ],
  };
  const sp = fp.sessionParts(log);
  const text = fp.renderRows(sp.rows, 0, sp.rows.length - 1);
  assert.match(sp.header, /Session s-1 · #general · 2026-06-14 → 2026-06-15 · 4 messages/);
  assert.match(text, /^— 2026-06-14 —\n\[14:03\] Rowan: hi there\n\[14:04\] me: hello Rowan\n— 2026-06-15 —/);
  assert.match(text, /\[09:00\] my human: look at this \[image\]/, 'picture-era content and attachments read too');
  assert.equal(sp.rows.length, 3, 'a turn with no words of its own is not a row');
  assert.ok(!text.includes('uuid-aaaa') && !text.includes('{'), 'no ids, no JSON');
});

// ── cutting into parts ──────────────────────────────────────────────

test('parts: a long log breaks at its pauses, front to back', () => {
  const sp = fp.sessionParts(longLog());
  assert.equal(sp.parts.length, 6);
  sp.parts.forEach((p, k) => {
    assert.match(p.text, new RegExp(`^— 2026-06-16 —\\n\\[\\d\\d:\\d\\d\\] my human: stretch ${k} line 0 `));
    assert.ok(!p.text.includes(`stretch ${k + 1} line 0 `));
    assert.ok(p.text.length <= fp.PART_TARGET_CHARS + 20);
  });
  assert.equal(sp.parts[0].span, 'Jun 16 10:00–10:39');
  assert.match(sp.parts[0].opening, /^opens with my human: "stretch 0 line 0 word/);
});

test('parts: without pauses a part still ends before its size, and one huge message is cut into pieces', () => {
  const messages = [];
  for (let i = 0; i < 200; i++) messages.push({ role: 'user', content: `steady ${i} ${'x'.repeat(300)}`, timestamp: `2026-06-16T10:${String(i % 60).padStart(2, '0')}:00Z` });
  messages.push({ role: 'user', content: 'paste '.repeat(9000), timestamp: '2026-06-16T11:00:00Z' });
  const sp = fp.sessionParts({ sessionId: 's', messages });
  for (const p of sp.parts) assert.ok(p.chars <= fp.PART_TARGET_CHARS, `part ${p.n} is ${p.chars}`);
  assert.ok(sp.rows.some((r) => /^\[11:00\] my human \(cont\.\): paste/.test(r.text)), 'the paste carries on across rows');
});

test('parts: new messages only ever change the last part', () => {
  const before = fp.sessionParts(longLog({ stretches: 4 }));
  const after_ = fp.sessionParts(longLog({ stretches: 5 }));
  assert.deepEqual(after_.parts.slice(0, 3).map((p) => p.key), before.parts.slice(0, 3).map((p) => p.key));
  assert.equal(after_.parts.length, 5);
});

test('partOfMessage: the part a message sits in', () => {
  const sp = fp.sessionParts(longLog());
  assert.equal(fp.partOfMessage(sp, 0), 1);
  assert.equal(fp.partOfMessage(sp, 41), 2);
  assert.equal(fp.partOfMessage(sp, 239), 6);
  assert.equal(fp.partOfMessage(sp, 9999), null);
});

test('sessionSpan: a part across midnight names both days', () => {
  const sp = fp.sessionParts({ messages: [
    { role: 'user', content: 'late', timestamp: '2026-06-16T23:50:00Z' },
    { role: 'assistant', content: 'later', timestamp: '2026-06-17T00:10:00Z' },
  ] });
  assert.equal(sp.parts[0].span, 'Jun 16 23:50–Jun 17 00:10');
});

test('parsePartSpec: numbers, ranges, words, and plain refusals', () => {
  assert.equal(fp.parsePartSpec(undefined, 6), null);
  assert.equal(fp.parsePartSpec('', 6), null);
  assert.deepEqual(fp.parsePartSpec(3, 6), { from: 3, to: 3 });
  assert.deepEqual(fp.parsePartSpec('2-4', 6), { from: 2, to: 4 });
  assert.deepEqual(fp.parsePartSpec('4–2', 6), { from: 2, to: 4 });
  assert.deepEqual(fp.parsePartSpec('part 5', 6), { from: 5, to: 5 });
  assert.deepEqual(fp.parsePartSpec('last', 6), { from: 6, to: 6 });
  assert.match(fp.parsePartSpec(7, 6).error, /It has 6 parts, so part 7 isn't there/);
  assert.match(fp.parsePartSpec('the cats', 6).error, /isn't a part number/);
});

test('textParts: a markdown doc is cut at headings, and a part with none carries its section on', () => {
  const big = (n) => `${'lorem ipsum '.repeat(n)}\n`;
  const md = `# Title\n${big(600)}## Second\n${big(1500)}${big(1500)}## Third\n${big(10)}`;
  const { parts } = fp.textParts(md, { markdown: true });
  assert.equal(parts[0].label, 'Title');
  assert.equal(parts[1].label, 'Second');
  assert.equal(parts[2].label, 'Second (cont.)');
  assert.match(parts[0].span, /^lines 1–\d+$/);
  assert.match(fp.textParts('plain first line\nmore', {}).parts[0].label, /^"plain first line"$/);
});

// ── the read text ───────────────────────────────────────────────────

test('formatPartsRead: a first look shows the list and the newest parts, whole, within one read', () => {
  const sp = fp.sessionParts(longLog());
  const out = fp.formatPartsRead({ path: 'logs/s-long.json', header: sp.header, parts: sp.parts, recent: true, budget: fp.SESSION_READ_CHARS });
  assert.match(out, /It's long, so it's in 6 parts:/);
  assert.match(out, /^ {2}1\. Jun 16 10:00–10:39 · opens with my human/m, 'parts not shown have no mark');
  assert.match(out, /^▸ 6\. /m, 'the newest part is shown');
  assert.match(out, /Below: parts \d–6, the most recent\. I open others with part/);
  assert.ok(out.includes('— part 6 of 6') && out.includes('stretch 5 line 39'));
  assert.ok(!out.includes('— part 1 of 6'), 'the oldest part is listed, not shown');
  assert.ok(out.length <= fp.SESSION_READ_CHARS);
});

test('formatPartsRead: a range stops at what one read holds, and says where to go on', () => {
  const sp = fp.sessionParts(longLog());
  const out = fp.formatPartsRead({ path: 'p', parts: sp.parts, spec: { from: 1, to: 6 }, budget: 30_000 });
  assert.match(out, /Below: parts 1–2\./, 'two ~13k parts fit in 30k');
  assert.match(out, /stops after part 2; part 3 is next/);
  const tight = fp.formatPartsRead({ path: 'p', parts: sp.parts, spec: { from: 3, to: 4 }, budget: 1_000 });
  assert.match(tight, /Below: part 3\./, 'a part bigger than the budget still comes whole');
});

// ── labels ──────────────────────────────────────────────────────────

const itemsOf = (sp, { liveLast = false } = {}) =>
  sp.parts.map((p, i) => ({ n: p.n, key: p.key, digest: p.digest, settled: !(liveLast && i === sp.parts.length - 1) }));

test('labels: settled parts are labelled once and kept; a live last part waits', async () => {
  freshLabels();
  const sp = fp.sessionParts(longLog({ stretches: 10 }));
  const call = fakeLabeler();
  const first = await pl.labelsForParts(itemsOf(sp, { liveLast: true }), { callLLM: call });
  assert.equal(call.calls.length, 2, 'nine settled parts go in two batches of at most 8');
  assert.deepEqual(first.labels.slice(0, 3), ['topic of part 1', 'topic of part 2', 'topic of part 3']);
  assert.equal(first.labels[9], null, 'the still-growing last part has no label');
  assert.ok(!call.calls.join('\n').includes('Part 10:'), 'and is never sent');
  assert.match(call.calls[0], /stretch 0 line 0/, 'each part goes as its digest');

  const again = await pl.labelsForParts(itemsOf(sp, { liveLast: true }), { callLLM: call });
  assert.equal(call.calls.length, 2, 'kept labels need no call');
  assert.equal(again.labels[8], 'topic of part 9');
});

test('labels: two reads at once ask once', async () => {
  freshLabels();
  const sp = fp.sessionParts(longLog());
  const call = fakeLabeler({ delayMs: 30 });
  const [a, b] = await Promise.all([pl.labelsForParts(itemsOf(sp), { callLLM: call }), pl.labelsForParts(itemsOf(sp), { callLLM: call })]);
  assert.equal(call.calls.length, 1);
  assert.equal(a.labels[0], 'topic of part 1');
  assert.equal(b.labels[0], 'topic of part 1');
});

test('labels: a slow model doesn\'t hold the read, and its labels land for next time', async () => {
  freshLabels();
  const sp = fp.sessionParts(longLog());
  const call = fakeLabeler({ delayMs: 150 });
  const r = await pl.labelsForParts(itemsOf(sp), { callLLM: call, waitMs: 10 });
  assert.equal(r.labels[0], null);
  assert.equal(r.pending, true);
  await new Promise((res) => setTimeout(res, 300));
  assert.deepEqual(await pl.cachedPartLabels([sp.parts[0].key]), ['topic of part 1']);
});

test('labels: a failed call leaves the openings, and isn\'t retried right away', async () => {
  freshLabels();
  const sp = fp.sessionParts(longLog());
  const call = fakeLabeler({ fail: true });
  const r = await pl.labelsForParts(itemsOf(sp), { callLLM: call });
  assert.deepEqual(r, { labels: sp.parts.map(() => null), pending: false });
  await pl.labelsForParts(itemsOf(sp), { callLLM: call });
  assert.equal(call.calls.length, 1);
});

test('parseLabels: only the parts asked about, one line each, cut to length', () => {
  const got = pl.parseLabels('```json\n{"labels":[{"part":2,"label":"  \\"the cats\\"  "},{"part":9,"label":"stray"},{"part":3,"label":"' + 'long '.repeat(40) + '"}]}\n```', [2, 3]);
  assert.equal(got.get(2), 'the cats');
  assert.equal(got.has(9), false);
  assert.ok(got.get(3).length <= 80 && got.get(3).endsWith('…'));
  assert.equal(pl.parseLabels('no json here', [1]).size, 0);
});

// ── read_file, end to end over a folder ─────────────────────────────

async function rootWith(logs) {
  const root = await fsp.mkdtemp(path.join(tmp, 'root-'));
  await fsp.mkdir(path.join(root, 'logs'));
  for (const [name, log] of Object.entries(logs)) await fsp.writeFile(path.join(root, 'logs', name), JSON.stringify(log));
  await fsp.mkdir(path.join(root, 'docs'));
  return root;
}

test('readFileInParts: the start of a long log is reachable by part, with the list on every read', async () => {
  freshLabels();
  const root = await rootWith({ 's-long.json': longLog() });
  const call = fakeLabeler();
  const first = await readFileInParts('logs/s-long.json', { root, callLLM: call });
  assert.match(first, /^logs\/s-long\.json — Session s-long · Web chat/);
  assert.match(first, /^ {2}1\. Jun 16 10:00–10:39 · topic of part 1$/m);
  assert.ok(!first.includes('stretch 0 line 0 '), 'a first look is the newest parts');

  const one = await readFileInParts('logs/s-long.json', { root, part: '1', callLLM: call });
  assert.match(one, /^▸ 1\. Jun 16 10:00–10:39 · topic of part 1$/m);
  assert.match(one, /— part 1 of 6 · Jun 16 10:00–10:39 —\n— 2026-06-16 —\n\[10:00\] my human: stretch 0 line 0 /);
  assert.ok(!one.includes('stretch 1 line 0 '));

  assert.match(await readFileInParts('logs/s-long.json', { root, part: 9 }), /It has 6 parts, so part 9 isn't there/);
});

test('readFileInParts: a short log comes back whole, as before', async () => {
  const root = await rootWith({ 's-short.json': longLog({ id: 's-short', stretches: 1, per: 4 }) });
  const out = await readFileInParts('logs/s-short.json', { root });
  assert.match(out, /^logs\/s-short\.json:\nSession s-short · Web chat · 2026-06-16 · 4 messages\n\n— 2026-06-16 —\n\[10:00\] my human: stretch 0 line 0/);
  assert.ok(!out.includes('parts:'));
  assert.match(await readFileInParts('logs/s-short.json', { root, part: 2 }), /short enough to read whole/);
});

test('readFileInParts: a long doc opens from the top, labelled by its headings', async () => {
  const root = await rootWith({});
  const md = Array.from({ length: 12 }, (_, i) => `## Section ${i}\n${'some words here '.repeat(500)}`).join('\n');
  await fsp.writeFile(path.join(root, 'docs', 'long.md'), md);
  const out = await readFileInParts('docs/long.md', { root });
  assert.match(out, /^docs\/long\.md\nIt's long, so it's in \d+ parts:\n▸ 1\. lines 1–\d+ · Section 0/);
  assert.match(out, /Below: parts 1–\d+, from the top\./);
  const later = await readFileInParts('docs/long.md', { root, part: 'last' });
  assert.match(later, /## Section 11/);
});

test('partsForHits: which part of a long log a message is in', async () => {
  freshLabels();
  const root = await rootWith({ 's-long.json': longLog(), 's-short.json': longLog({ id: 's-short', stretches: 1, per: 4 }) });
  const placed = await partsForHits([{ file: 's-long.json', msg: 45 }, { file: 's-short.json', msg: 1 }, { file: 'gone.json', msg: 0 }], { root });
  assert.deepEqual(placed[0], { path: 'logs/s-long.json', part: 2, parts: 6, label: null });
  assert.deepEqual(placed[1], { path: 'logs/s-short.json', part: null, parts: null, label: null });
  assert.equal(placed[2].part, null);
  assert.equal(partNote({ part: 2, parts: 6, label: 'the cats' }), 'part 2 of 6 · the cats');
  assert.equal(partNote(placed[1]), '');
});

// ── the tools, through the real executor ────────────────────────────

const { executeToolCall, readSettingsSync } = await import('../cerebellum.js');
const { REPO_ROOT } = await import('../repo-root.js');
const logName = `.read-parts-test-${process.pid}.json`;
after(async () => {
  pl.__setPartLabelerForTest(null);
  await fsp.rm(path.join(REPO_ROOT, 'logs', logName), { force: true });
  await fsp.rm(tmp, { recursive: true, force: true });
});

test('pipeline: read_file opens any part of a long log, and both searches point at the part', async () => {
  freshLabels();
  pl.__setPartLabelerForTest(fakeLabeler());
  await fsp.mkdir(path.join(REPO_ROOT, 'logs'), { recursive: true });
  await fsp.writeFile(path.join(REPO_ROOT, 'logs', logName), JSON.stringify(longLog({ id: 's-pipe', extra: { '0:3': 'zanzibarquokka' } })));
  const run = (name, args, ctx = {}) => executeToolCall(name, JSON.stringify(args), ctx);

  const first = await run('read_file', { path: `logs/${logName}` });
  assert.match(first, /It's long, so it's in 6 parts:/);
  // Times are on my human's clock, whatever zone this machine's settings name.
  const { span } = fp.sessionParts(longLog({ id: 's-pipe' }), { timeZone: readSettingsSync()?.wardTimeZone }).parts[0];
  assert.ok(first.includes(`  1. ${span} · topic of part 1\n`), first.slice(0, 400));

  const one = await run('read_file', { path: `logs/${logName}`, part: '1' });
  assert.match(one, /stretch 0 line 3 zanzibarquokka/, 'the front of the log is readable');

  const found = await run('search_sessions', { query: 'zanzibarquokka' });
  assert.match(found, /\bme \(part 1 of 6 · topic of part 1\): .*zanzibarquokka/);
  assert.match(found, /a part number opens just the stretch around a line/);

  const conv = await run('search_conversation', { query: 'zanzibarquokka' });
  assert.match(conv, new RegExp(`zanzibarquokka.*\\(logs/${logName.replace(/\./g, '\\.')}, part 1 of 6\\)`));

  assert.match(await run('read_file', { path: `logs/${logName}`, part: '1' }, { wardPrivate: false }), /Someone else is here/);
});
