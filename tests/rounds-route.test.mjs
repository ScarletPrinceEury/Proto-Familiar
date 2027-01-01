// Rounds and their times of day, end to end: a real server with a real schedule
// behind it. A reflection sees the times that exist, what it sets is kept the way
// it was meant, and my next chat with my human says once what has no time.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-rounds-'));
const dbPath = path.join(tmp, 'unruh.db');
process.env.UNRUH_DB_PATH = dbPath;
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
const thalamus = await import('../thalamus.js');
const { bootServer, startStubModel, waitForValue } = await import('./helpers/boot-server.mjs');

const p2 = (n) => String(n).padStart(2, '0');
const local = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:00`;
const inHours = (h) => local(new Date(Date.now() + h * 3600_000));
const textOf = (p) => (p.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
const isReflection = (p) => /I'm reflecting on how my recent surfacings landed/.test(textOf(p));
const day = inHours(72).slice(0, 10);
let model, srv, skipReason = null, sweepId;
const reflections = [], chats = [];

before(async () => {
  await thalamus.startThalamus();
  // Entered in this order: "Little sweep" is the newer one, so it's the only
  // time "I am here" names while both are on.
  const ok = await thalamus.addScheduleNode({ type: 'phase', label: 'Long stretch', when: inHours(-3), end: inHours(3) });
  if (!ok?.ok) { skipReason = `Unruh not connected (${ok?.error})`; return; }
  sweepId = (await thalamus.addScheduleNode({ type: 'phase', label: 'Little sweep', when: inHours(-2), end: inHours(2) })).id;
  await thalamus.setIntention({ what: 'I look at the plants', trigger: { kind: 'phase', phase: 'long-stretch', recurring: true } });
  await thalamus.setIntention({ what: 'I ask about the dishes', trigger: { kind: 'phase', phase: 'Little sweep', recurring: true } });
  // The loop only ticks when there's something of mine to think about.
  await thalamus.setIntention({ what: 'I draw a map of the pond', trigger: { kind: 'free_time' }, source: 'pondering' });
  await thalamus.shutdownUnruh?.();
  model = await startStubModel((p) => {
    if (isReflection(p)) {
      reflections.push(textOf(p));
      return { content: JSON.stringify({ title: 'How it went', content: 'Fine, mostly.', intentions: [
        { what: 'I ask how the talk went', trigger: { kind: 'at', at: 'next Monday 9ish' } },
        { what: 'I bring the forms up', trigger: { kind: 'at', at: day } },
        { what: 'I sit with them for a bit', trigger: { kind: 'phase', phase: 'low-tide', recurring: true } },
      ] }) };
    }
    chats.push(textOf(p));
    return { content: 'Hello you.' };
  });
  const booted = await bootServer({
    unruh: true, dbPath, keepOn: ['PONDERING'],
    settings: { connections: [{ id: 's', name: 's', provider: 'custom', baseUrl: model.url, apiKey: 'test', model: 'stub' }], primaryConnectionId: 's', charName: 'Robin' },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
  const at = Date.now() - 60_000;
  const events = [1, 2, 3, 4, 5].map((k) => ({ id: `e${k}`, task_id: `t${k}`, task_label: `Thing ${k}`, task_type: 'task', offered_at: at - k, raised: true, outcome: 'unresponded', outcome_at: at + k }));
  fs.mkdirSync(path.join(srv.root, 'tomes'), { recursive: true });
  fs.writeFileSync(path.join(srv.root, 'tomes', '.surface-events.json'), JSON.stringify({ events }));
});
after(async () => {
  await srv?.stop(); await model?.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const say = async (over = {}) => {
  const r = await srv.post('/api/chat', {
    provider: 'custom', apiKey: '', model: 'stub', baseUrl: model.url, stream: false, enrich: true, runToolLoop: false,
    messages: [{ role: 'user', content: 'hey' }], userMessage: 'hey', ...over,
  });
  assert.equal(r.status, 200, r.text);
  return chats.at(-1);
};
const state = () => path.join(srv.root, 'tomes', '.rounds-without-time.json');

test('a reflection sees today, the times there are and what already comes round', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const seen = await waitForValue(() => reflections[0], 50_000);
  assert.ok(seen, `it reflected: ${srv.log().split('\n').filter((l) => /ponder|reflect|Unruh/i.test(l)).slice(-8).join(' | ')}`);
  assert.ok(seen.includes(local(new Date()).slice(0, 10)));
  assert.match(seen, /- Long stretch \(\d\d:\d\d–\d\d:\d\d\)/);
  // Set in the same second or not, so either can be first.
  const round = seen.split('What already comes round:\n')[1]?.split('\n').slice(0, 2).sort();
  assert.deepEqual(round, ['- Little sweep: I ask about the dishes', '- Long stretch: I look at the plants']);
  assert.match(seen, /"kind": "phase", "phase": "L/);
});

test('both overlapping rounds come up, under a name written differently', async (t) => {
  if (skipReason) return t.skip(skipReason);
  // With someone else here first: nothing of this is said, and nothing is used up.
  assert.doesNotMatch(await say({ sessionAudience: { participants: [{ name: 'Sam' }] } }), /9ish|come up on their own|I look at the plants/);
  const seen = await say();
  assert.match(seen, /\[Intentions coming due\]/);
  assert.match(seen, /I look at the plants/); assert.match(seen, /I ask about the dishes/);
});

test('what the reflection set: a bare day is that morning, an unreadable date is said once', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = Object.fromEntries(db.prepare("SELECT what, trigger_kind k, trigger_at a FROM intentions WHERE source='reflection'").all().map((r) => [r.what, `${r.k} ${r.a}`]));
  db.close();
  assert.deepEqual(rows, { 'I ask how the talk went': 'none null', 'I bring the forms up': `at ${day}T08:00:00`, 'I sit with them for a bit': 'phase null' });
  const all = chats.join('\n');
  assert.equal(all.split(`the app couldn't read "next Monday 9ish" as a date`).length - 1, 1);
  assert.doesNotMatch(all, /low-tide/);                       // missing for less than an hour: not yet
  assert.doesNotMatch(await say(), /next Monday 9ish/);
});

test("a time that isn't there is said once, after an hour, and never with someone else present", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const s = JSON.parse(fs.readFileSync(state(), 'utf8'));
  for (const k of Object.keys(s.missing)) s.missing[k].since -= 2 * 3600_000;
  fs.writeFileSync(state(), JSON.stringify(s));
  assert.doesNotMatch(await say({ sessionAudience: { participants: [{ name: 'Sam' }] } }), /low-tide|come up on their own/);
  assert.match(await say(), /· I sit with them for a bit \(id [\w-]+\): tied to "low-tide", which isn't in the routine/);
  assert.doesNotMatch(await say(), /low-tide/);
});

test('a renamed time of day keeps its rounds', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const r = await fetch(`${srv.base ?? srv.url}/api/temporal/schedule/${sweepId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'Dish o\'clock' }) });
  assert.equal(r.status, 200);
  const seen = await say();
  assert.match(seen, /I ask about the dishes/); assert.match(seen, /I look at the plants/);
});
