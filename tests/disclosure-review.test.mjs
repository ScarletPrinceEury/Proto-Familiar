// Opened for sharing (ward + Familiar decision 2026-12-05): the facts the
// re-tag pass opened to my human's sharing rules are reviewed in Knowledge,
// and my turn carries one line instead of the whole list. These pin the review
// list's order and dates, that "fine" settles many notices in one write, that
// "keep private" only settles a notice once the fact really went back, the
// line (counts, and what's new since my last turn by name), and, through the
// real enrich() and executeToolCall, that the line replaced the list and my
// list_opened_facts tool stays out of a room someone else is in.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';

const cr = await import('../src/memory/content-regate.js');
const { executeToolCall } = await import('../cerebellum.js');
const { __setPhylacteryClientForTest, enrich } = await import('../thalamus.js');
const { TOOL_MODULES } = await import('../tool-surfacing.js');
__setPhylacteryClientForTest({
  callTool: async () => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true, items: [], results: [] }) }] }),
});

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-disclosure-'));
let file;
let n = 0;
beforeEach(async () => {
  file = path.join(tmp, `notices-${++n}.json`);
  cr.__setDisclosureFileForTest(file);
  await fsp.writeFile(file, JSON.stringify([
    { id: 'tea-x7', brief: 'tea', topic: 'general:open', date: '2026-11-02', openedAt: '2026-11-02T10:00:00Z' },
    { id: 'money-k2', brief: 'budget', topic: 'finances:sensitive', date: '2026-10-01', openedAt: '2026-10-01T10:00:00Z' },
    { id: 'garden-q9', brief: 'basil', topic: 'general:open', date: '2026-10-15_garden-beds-on-the-balcony', openedAt: '2026-10-16T10:00:00Z' },
    { id: 'mixed-p1', brief: 'both', topic: 'general:open+medical:sensitive', openedAt: '2026-12-01T10:00:00Z' },
  ]));
});
const ids = async () => (await cr.readDisclosureNotices()).map(x => x.id);

test('the day is a plain date, even from an old composite memory key', () => {
  assert.equal(cr.noticeDay({ date: '2026-10-15_garden-beds-on-the-balcony' }), '2026-10-15');
  assert.equal(cr.noticeDay({ date: null, openedAt: '2026-12-05T11:04:25Z' }), '2026-12-05');
  assert.equal(cr.noticeDay({}), null);
});

test('a topic is sensitive unless every part of it is open; untagged counts as sensitive', () => {
  assert.equal(cr.isSensitiveTopic('general:open'), false);
  assert.equal(cr.isSensitiveTopic('finances:sensitive'), true);
  assert.equal(cr.isSensitiveTopic('general:open+medical:sensitive'), true);
  assert.equal(cr.isSensitiveTopic(undefined), true);
});

test('the review list puts sensitive facts first, then the newest', async () => {
  const list = cr.disclosureReviewList(await cr.readDisclosureNotices());
  assert.deepEqual(list.map(i => i.id), ['mixed-p1', 'money-k2', 'tea-x7', 'garden-q9']);
  assert.deepEqual(list.map(i => i.sensitive), [true, true, false, false]);
  assert.equal(list.find(i => i.id === 'garden-q9').day, '2026-10-15');
});

test('"fine" settles several notices in one go and leaves the rest', async () => {
  const r = await cr.markDisclosuresFine(['tea-x7', 'garden-q9', 'not-there']);
  assert.equal(r.failed, 0);
  assert.deepEqual(await ids(), ['money-k2', 'mixed-p1']);
});

test('"keep private" sets the fact back to ward-private, then settles its notice', async () => {
  const calls = [];
  const r = await cr.keepFactPrivate('money-k2', { updateMemory: async (a) => { calls.push(a); return { ok: true }; } });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(calls, [{ id: 'money-k2', audience: 'ward-private' }]);
  assert.ok(!(await ids()).includes('money-k2'));
});

test('"keep private" that couldn\'t reach the memory store leaves the notice in place', async () => {
  const r = await cr.keepFactPrivate('money-k2', { updateMemory: async () => ({ ok: false, error: 'phylactery not connected' }) });
  assert.deepEqual(r, { ok: false, error: 'phylactery not connected' });
  assert.ok((await ids()).includes('money-k2'), 'still waiting for my human');
});

// ── the line I read, and what's new ─────────────────────────────────

test('the line counts what is open, how much is sensitive, and names what is new', async () => {
  const notices = await cr.readDisclosureNotices();
  const line = cr.formatDisclosureLine(notices, { seenThrough: '2026-11-15T00:00:00Z' });
  assert.match(line, /^\[Opened for sharing\] I've opened 4 facts about my human to their sharing rules, 2 of them on sensitive topics\./);
  assert.match(line, /Knowledge → Opened for sharing/);
  assert.match(line, /New since my last turn with them \(1\):\n- both \[general:open\+medical:sensitive\] \[id: mixed-p1\]/);
  assert.ok(!line.includes('tea-x7'), 'old ones are only a count');
  assert.equal(cr.formatDisclosureLine([], {}), '');
});

test('what is new moves on with each live turn, and the first turn starts from "all seen"', async () => {
  assert.ok(!(await cr.takeDisclosureLine({ markSeen: true })).includes('New since'), 'first turn: I had been reading the full list');
  const list = await cr.readDisclosureNotices();
  list.push({ id: 'walk-m4', brief: 'river walk', topic: 'general:open', openedAt: '2026-12-05T12:00:00Z' });
  await fsp.writeFile(file, JSON.stringify(list));
  assert.match(await cr.takeDisclosureLine({ markSeen: false }), /New since my last turn with them \(1\):\n- river walk/);
  assert.match(await cr.takeDisclosureLine({ markSeen: false }), /river walk/, 'a background read never moves the mark');
  assert.match(await cr.takeDisclosureLine({ markSeen: true }), /river walk/, 'shown on the live turn…');
  assert.ok(!(await cr.takeDisclosureLine({ markSeen: true })).includes('New since'), '…and not again after');
});

test('list_opened_facts lists them sensitive first with ids, or only the sensitive ones', async () => {
  const all = cr.formatOpenedFactsList(await cr.readDisclosureNotices());
  assert.ok(all.indexOf('Sensitive topics:') < all.indexOf('Everyday:'));
  for (const id of ['tea-x7', 'money-k2', 'garden-q9', 'mixed-p1']) assert.ok(all.includes(`[id: ${id}]`));
  const sens = cr.formatOpenedFactsList(await cr.readDisclosureNotices(), { which: 'sensitive' });
  assert.ok(sens.includes('money-k2') && !sens.includes('tea-x7'));
});

// ── pipeline: the real enrich() and tool path ───────────────────────

test('pipeline: a turn with my human carries the line, not the list; a room someone else is in carries neither', async () => {
  const mine = await enrich('hello', { liveTurn: true });
  assert.ok(mine.dynamic.includes("[Opened for sharing] I've opened 4 facts"), 'ward turn shows the line');
  assert.ok(!mine.dynamic.includes('DISCLOSURE NOTICE') && !mine.dynamic.includes('[id: tea-x7]'), 'the old list is gone');
  const room = await enrich('hello', { liveTurn: true, audience: 'friends', audiences: ['friends'], topicGrants: {} });
  assert.ok(!room.dynamic.includes('Opened for sharing'));
});

test('pipeline: list_opened_facts answers my human and holds off when someone else is here', async () => {
  const out = await executeToolCall('list_opened_facts', JSON.stringify({ which: 'sensitive' }), { wardPrivate: true });
  assert.ok(String(out).includes('[id: money-k2]') && !String(out).includes('tea-x7'));
  const held = await executeToolCall('list_opened_facts', '{}', { wardPrivate: false });
  assert.ok(!String(held).includes('money-k2'), 'never lists them in a shared room');
  assert.equal(TOOL_MODULES.list_opened_facts, 'acks');
});
