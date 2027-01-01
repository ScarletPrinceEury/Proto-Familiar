// What I expected to follow from something, end to end (0.14.199): a real server
// with a real schedule behind it that holds more than fifty links. A new forecast
// still reaches me in the chat, a reflection sees which ones it can answer, and
// "it didn't happen" closes one.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-forecasts-'));
const dbPath = path.join(tmp, 'unruh.db');
process.env.UNRUH_DB_PATH = dbPath;
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
const thalamus = await import('../thalamus.js');
const { bootServer, startStubModel, waitForValue } = await import('./helpers/boot-server.mjs');
const { wardLocalNowISO } = await import('../relative-time.js');

const inHours = (h) => wardLocalNowISO(null, Date.now() + h * 3600_000);
const textOf = (p) => (p.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
const links = {};
let model, srv, skipReason = null, reflection = null, letItAnswer;
const chatsDone = new Promise((r) => { letItAnswer = r; });
const chats = [];

const add = async (key, node, payload, settle) => {
  const src = (await thalamus.addScheduleNode(node)).id;
  const dst = (await thalamus.addScheduleNode({ type: 'state', label: `${key} after-effect` })).id;
  const made = await thalamus.addScheduleEdge({ src, dst, kind: 'causes', payload });
  links[key] = made.id;
  if (settle) assert.ok((await thalamus.resolveScheduleNode({ id: src, resolution: settle }))?.ok);
};

before(async () => {
  await thalamus.startThalamus();
  const first = await thalamus.addScheduleNode({ type: 'task', label: 'old chore' });
  if (!first?.ok) { skipReason = `Unruh not connected (${first?.error})`; return; }
  // Sixty older links, so the new ones are past the fifty the briefing used to get.
  const second = await thalamus.addScheduleNode({ type: 'task', label: 'older chore' });
  for (let k = 0; k < 60; k++) await thalamus.addScheduleEdge({ src: first.id, dst: second.id, kind: 'co_occurs_with', payload: { note: `n${k}` } });
  const help = { condition: 'on_resolve', valence: 'help', certainty: 'medium' };
  const harm = { condition: 'on_lapse', valence: 'harm', certainty: 'medium' };
  await add('laundry', { type: 'task', label: 'the laundry' }, help, 'done');
  await add('soup', { type: 'task', label: 'the soup', when: inHours(-20) }, harm, 'done');   // eaten: never came up
  await add('concert', { type: 'event', label: 'the concert', when: inHours(-5) }, help);
  await add('exam', { type: 'event', label: 'the exam', when: inHours(30) }, help);           // still to come
  await thalamus.setIntention({ what: 'I draw a map of the pond', trigger: { kind: 'free_time' }, source: 'pondering' });
  await add('walk', { type: 'task', label: 'the walk' }, { ...help, outcome: 'happened', observed: true }, 'done');
  await thalamus.shutdownUnruh?.();

  model = await startStubModel(async (p) => {
    const text = textOf(p);
    if (/I'm reflecting on how my recent surfacings landed/.test(text)) {
      reflection ??= text;
      await chatsDone;   // so the chats below see the schedule as it was set up
      return { content: JSON.stringify({ title: 'How it went', content: 'Fine, mostly.', edge_calibrations: [
        { edge_id: links.concert, outcome: "didn't happen", note: 'they came home grumpy' },
        { edge_id: links.exam, outcome: 'didnt_happen', certainty: 'low' },
      ] }) };
    }
    chats.push(text);
    if (/grade it/.test(text) && p.messages.at(-1)?.role !== 'tool') {
      return { toolCalls: [{ id: 'c1', type: 'function', function: { name: 'schedule_calibrate_link', arguments: JSON.stringify({ id: links.laundry, outcome: 'happened' }) } }] };
    }
    return { content: 'Hello you.' };
  });
  const at = Date.now() - 60_000;
  const booted = await bootServer({
    unruh: true, dbPath, keepOn: ['PONDERING'],
    files: { 'tomes/.surface-events.json': { last_reflection_at: 0, events: [1, 2, 3, 4, 5].map((k) => ({
      id: `e${k}`, task_id: `t${k}`, task_label: `Thing ${k}`, task_type: 'task', offered_at: at - k, raised: true, outcome: 'unresponded', outcome_at: at + k,
    })) } },
    settings: { connections: [{ id: 's', name: 's', provider: 'custom', baseUrl: model.url, apiKey: 'test', model: 'stub' }], primaryConnectionId: 's', charName: 'Robin' },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
});
after(async () => {
  letItAnswer();
  await srv?.stop(); await model?.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const say = async (text, over = {}) => {
  const r = await srv.post('/api/chat', {
    provider: 'custom', apiKey: '', model: 'stub', baseUrl: model.url, stream: false, enrich: true, runToolLoop: true,
    messages: [{ role: 'user', content: text }], userMessage: text, ...over,
  });
  assert.equal(r.status, 200, r.text);
  return chats.at(-1);
};
const linkPayload = async (id) => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return JSON.parse(db.prepare('SELECT payload_json p FROM edges WHERE id = ?').get(id).p); } finally { db.close(); }
};

test('a new forecast is asked about, however many links there are', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const seen = await say('hey');
  assert.match(seen, new RegExp(`the laundry got done .*Did that follow\\? \\(edge: ${links.laundry}\\)`));
  assert.match(seen, new RegExp(`the concert was .*\\(edge: ${links.concert}\\)`));
  assert.ok(!seen.includes(`(edge: ${links.soup})`), 'the soup got eaten, so "if they skip it" never came up');
  assert.ok(!seen.includes(`(edge: ${links.exam})`), 'not over yet');
});

test('with somebody else there, how my human\'s own chores went stays out', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const seen = await say('hi all', { sessionAudience: { participants: [{ name: 'Sam' }] } });
  assert.doesNotMatch(seen, /the laundry got done|Did that follow/);
});

test('grading one says how my forecasts did, and the question is gone', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const seen = await say('grade it');
  assert.match(seen, /Graded link .* \(it happened\)\. So far 2 of my forecasts came true and 0 didn't\./);
  const p = await linkPayload(links.laundry);
  assert.deepEqual([p.outcome, p.observed, p.certainty], ['happened', true, 'medium']);
  assert.match(p.checked_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
  assert.ok(!(await say('hey')).includes(`(edge: ${links.laundry})`));
});

test('a reflection sees what it can answer, and its "didn\'t" counts only once the time has come', async (t) => {
  if (skipReason) return t.skip(skipReason);
  letItAnswer();
  const concert = await waitForValue(async () => { const p = await linkPayload(links.concert); return p.outcome ? p : null; }, 90_000);
  assert.ok(concert, srv.log().split('\n').filter((l) => /ponder|reflect/i.test(l)).slice(-8).join(' | '));
  assert.deepEqual([concert.outcome, concert.observed, concert.note], ['didnt_happen', false, 'they came home grumpy']);
  const exam = await waitForValue(async () => { const p = await linkPayload(links.exam); return p.certainty === 'low' ? p : null; });
  assert.ok(exam && !('outcome' in exam), 'tomorrow\'s exam can\'t have gone wrong yet');

  const shown = JSON.parse(`[${reflection.split('"edge_id"').slice(1).map((s) => `{"edge_id"${s.slice(0, s.indexOf('}') + 1)}`).filter((s) => /time_has_come/.test(s)).join(',')}]`);
  assert.deepEqual(Object.fromEntries(shown.map((e) => [e.edge_id, e.time_has_come])), { [links.laundry]: true, [links.concert]: true, [links.exam]: false });
  assert.match(reflection, /So far 1 of my forecasts came true and 0 didn't\./);
  assert.ok(!(await say('hey')).includes(`(edge: ${links.concert})`));
});
