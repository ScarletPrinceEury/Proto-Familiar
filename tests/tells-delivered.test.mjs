// Tells I've been meaning to say get delivered, not just queued (0.14.164,
// ward-approved). Pondering turned about 27 thoughts a day into "tell my human
// next time" intentions, and almost none closed: the warm reach-out that used
// to carry them stands down at elevated concern, and a quiet moment's
// reach-out couldn't close one. Now:
//  - a reach-out names the tells it says (tell_ids) and those close;
//  - the brief names waiting tells as tells, with their ids;
//  - a new tell from the same pondering thread joins the one already waiting;
//  - an intention needs actual words.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'pf-tells-'));
mkdirSync(path.join(tmp, 'unruh'), { recursive: true });
process.env.UNRUH_DB_PATH = path.join(tmp, 'unruh', 'unruh.db');
process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';

const { tellsToClose } = await import('../src/schedule/next-contact.js');
const { buildSituationReport } = await import('../src/safety/noticing.js');
const { storeTellAsIntention, threadRefFor } = await import('../src/pondering/pondering.js');
const thalamus = await import('../thalamus.js');

after(() => {
  try { thalamus.shutdownUnruh?.(); } catch { /* best-effort */ }
  delete process.env.UNRUH_DB_PATH;
  delete process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const tell = (id, extra = {}) => ({
  id, what: `say ${id}`, status: 'active', source: 'pondering', closes: 'said',
  trigger: { kind: 'on_next_contact' }, created_at: '2030-03-01T09:00:00', ...extra,
});

test('only tells that are really waiting get closed by a reach-out', () => {
  const list = [tell('heron-a1'), tell('rest-b2'), tell('said-c3', { surfaced_at: '2030-03-02T09:00:00' }),
    tell('todo-d4', { closes: 'done' }), tell('chat-e5', { source: 'chat' })];
  assert.deepEqual(tellsToClose(['heron-a1', 'rest-b2', 'heron-a1'], list), { close: ['heron-a1', 'rest-b2'], notWaiting: [] });
  assert.deepEqual(tellsToClose(['said-c3', 'todo-d4', 'chat-e5', 'made-up-z9'], list).close, [], 'already said, a do-item, a chat one, an invented id');
  assert.deepEqual(tellsToClose(undefined, list), { close: [], notWaiting: [] });
  assert.deepEqual(tellsToClose('rest-b2', list).close, ['rest-b2'], 'a single id string counts too');
});

test('the brief names a waiting tell as a tell, with its id', () => {
  const lines = buildSituationReport([{ kind: 'aging_intent', intent: tell('heron-a1', { what: 'the heron came back' }) }]);
  assert.deepEqual(lines, ['- Something I\'ve been meaning to tell my human: the heron came back [id heron-a1]']);
  const other = buildSituationReport([{ kind: 'aging_intent', intent: { id: 'proj-x', what: 'finish the map', trigger: { kind: 'free_time' } } }]);
  assert.match(other[0], /aging: finish the map \[id proj-x\]/);
});

test('same-thread tells join; another thread starts its own (fakes)', async () => {
  const store = [];
  const set = async (a) => { const id = `t${store.length + 1}`; store.push({ id, status: 'active', source: a.source, closes: a.closes, trigger: a.trigger, refs: a.refs ?? [], what: a.what, created_at: `2030-03-01T0${store.length}:00:00` }); return { ok: true, id }; };
  const list = async () => ({ ok: true, intentions: store });
  const update = async ({ id, what }) => { const i = store.find(x => x.id === id); i.what = what; return { ok: true, updated: 1 }; };
  const deps = { set, list, update };
  await storeTellAsIntention({ summary: 'rest needs a holder', about: 'Rest and endings', ...deps });
  const r2 = await storeTellAsIntention({ summary: 'endings can be gentle', about: 'rest and  endings', ...deps });
  assert.equal(r2.joined, true);
  await storeTellAsIntention({ summary: 'the heron came back', about: 'Herons', ...deps });
  assert.equal(store.length, 2);
  assert.equal(store[0].what, 'rest needs a holder\n+ endings can be gentle');
  assert.deepEqual(store[0].refs, [threadRefFor('Rest and endings')]);
});

test('pipeline: through a real Unruh, a same-thread tell joins, "..." is refused, and a full one starts fresh', async (t) => {
  await thalamus.startThalamus();
  const probe = await thalamus.listRecurring();
  if (probe?.ok === false) { t.skip(`Unruh not connected (${probe.error ?? 'uv/venv absent'})`); return; }
  const a = await storeTellAsIntention({ summary: 'rest needs a holder', about: 'Rest and endings' });
  const b = await storeTellAsIntention({ summary: 'endings can be gentle', about: 'Rest and endings' });
  assert.equal(b.id, a.id);
  const dots = await thalamus.setIntention({ what: '...', why: '...', trigger: { kind: 'on_next_contact' } });
  assert.equal(dots.ok, false);
  const long = await storeTellAsIntention({ summary: 'x'.repeat(390), about: 'Rest and endings' });
  assert.notEqual(long.id, a.id, 'past the length limit a new one starts');
  const all = (await thalamus.listIntentions({ limit: 50 })).intentions.filter(i => i.source === 'pondering');
  assert.equal(all.find(i => i.id === a.id).what, 'rest needs a holder\n+ endings can be gentle');
  assert.equal(all.length, 2);
});
