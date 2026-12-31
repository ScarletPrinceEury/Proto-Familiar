import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';
const { takeWithoutTimeNote, keepUndated, MISSING_FOR_MS } = await import('../src/schedule/rounds-without-time.js');
const { reflectionWhenSection } = await import('../src/pondering/reflection-when.js');
const { __setUnruhClientForTest } = await import('../thalamus.js');
const { executeToolCall } = await import('../cerebellum.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-rwt-'));
let n = 0;
const fresh = () => path.join(dir, `s${++n}.json`);
const R = [{ id: 'tide-x7', what: 'I sit with them', phase: 'low-tide' }];
const T0 = 1_800_000_000_000, H = MISSING_FOR_MS;

test('said once, after an hour, and again only if it went and came back', async () => {
  const file = fresh();
  assert.equal(await takeWithoutTimeNote(R, { file, now: T0 }), '');
  assert.equal(await takeWithoutTimeNote(R, { file, now: T0 + H - 1 }), '');
  assert.match(await takeWithoutTimeNote(R, { file, now: T0 + H }), /tied to "low-tide", which isn't in the routine/);
  assert.equal(await takeWithoutTimeNote(R, { file, now: T0 + 9 * H }), '');
  assert.equal(await takeWithoutTimeNote([], { file, now: T0 + 10 * H }), '');
  assert.equal(await takeWithoutTimeNote(R, { file, now: T0 + 11 * H }), '');
  assert.match(await takeWithoutTimeNote(R, { file, now: T0 + 12 * H }), /low-tide/);
});

test('moving the routine around for a while says nothing', async () => {
  const file = fresh();
  for (let k = 0; k < 6; k++) {
    assert.equal(await takeWithoutTimeNote(R, { file, now: T0 + k * H / 2 }), '');
    assert.equal(await takeWithoutTimeNote([], { file, now: T0 + k * H / 2 + 60_000 }), '');
  }
});

test("a routine that couldn't be read says nothing, and forgets nothing", async () => {
  const file = fresh();
  await takeWithoutTimeNote(R, { file, now: T0 });
  for (const bad of [null, undefined, {}, 'x']) assert.equal(await takeWithoutTimeNote(bad, { file, now: T0 + 2 * H }), '');
  assert.match(await takeWithoutTimeNote(R, { file, now: T0 + 2 * H }), /low-tide/);
});

test('a broken state file, a clock that jumps back and two chats at once', async () => {
  const file = fresh();
  for (const junk of ['{nope', '[]', '{"missing":[1],"undated":"x"}', '{"missing":{"tide-x7|low-tide":null},"undated":[null,{}]}']) {
    fs.writeFileSync(file, junk);
    assert.equal(await takeWithoutTimeNote(R, { file, now: T0 }), '');
  }
  assert.equal(await takeWithoutTimeNote(R, { file, now: T0 - 90 * H }), '');
  assert.match((await Promise.all([1, 2, 3].map(() => takeWithoutTimeNote(R, { file, now: T0 - 88 * H })))).join(''), /^\[These[^[]*$/);
});

test('a date that could not be read is said once, also when the routine is gone', async () => {
  const file = fresh();
  await Promise.all([keepUndated({ id: 'talk-a1', what: 'I ask', said: 'Mondayish' }, { file }), keepUndated({ id: 'forms-b2', what: 'I bring', said: 'soon' }, { file }), keepUndated({ id: 'talk-a1', what: 'I ask', said: 'Mondayish' }, { file })]);
  const note = await takeWithoutTimeNote(null, { file, now: T0 });
  assert.equal(note.split('· ').length - 1, 2);
  assert.equal(await takeWithoutTimeNote(null, { file, now: T0 }), '');
});

test('a state file that cannot be written never costs the turn', async () => {
  const file = path.join(dir, 'a-folder.json'); fs.mkdirSync(file);
  const t0 = performance.now();
  assert.equal(await takeWithoutTimeNote(R, { file, now: T0 }), '');
  assert.ok(performance.now() - t0 < 1500, 'the turn waits for the save');
});

test('the reflection section holds up with odd or missing data', () => {
  assert.equal(reflectionWhenSection(), '');
  assert.equal(reflectionWhenSection({ now: 'soon' }), '');
  const now = '2027-12-31T23:50:00';
  assert.match(reflectionWhenSection({ now }), /can't see our times of day/);
  assert.match(reflectionWhenSection({ now }), /"at": "2028-01-01T09:00:00"/);
  assert.match(reflectionWhenSection({ now }), /it's Friday 2027-12-31, 23:50/);
  const s = reflectionWhenSection({ now, phases: [{ label: 'The "late" one', when: 'x' }, { label: ' ' }, null, { label: 'Morning', when: '2026-01-01T08:00:00', end: '2026-01-01T09:00:00' }], rounds: [null, {}, { trigger: { kind: 'at' }, what: 'no' }, { trigger: { kind: 'phase', phase: 'Morning' }, what: 'x'.repeat(400) }] });
  const example = /written up there: (\{.*?\})\. That's every day/.exec(s)[1];
  assert.equal(JSON.parse(example).kind, 'phase');
  assert.ok(s.includes('- Morning (08:00–09:00)') && s.includes(`- Morning (once): ${'x'.repeat(400)}\n`) && !/undefined|null/.test(s));
});

test('in chat I hear what was really set', async (t) => {
  let reply;
  __setUnruhClientForTest({ callTool: async ({ name }) => ({ content: [{ type: 'text', text: JSON.stringify(name === 'intention_list' ? { ok: true, intentions: [] } : reply) }] }) });
  t.after(() => __setUnruhClientForTest(null));
  const set = async (trigger, r) => { reply = r; const out = await executeToolCall('intention_set', JSON.stringify({ what: 'I call', trigger }), {}); return typeof out === 'string' ? out : JSON.stringify(out); };
  assert.match(await set({ kind: 'at', at: '2027-01-04' }, { ok: true, id: 'call-x7', trigger: { kind: 'at', at: '2027-01-04T08:00:00' } }), /due 2027-01-04T08:00:00\. It comes back/);
  const lost = await set({ kind: 'at', at: 'soonish' }, { ok: true, id: 'call-x7', trigger: { kind: 'none' }, unreadable: 'soonish', warning: "I couldn't read 'soonish' as a date" });
  assert.match(lost, /couldn't read 'soonish'/); assert.doesNotMatch(lost, /It comes back to me|due soonish/);
  assert.match(await set({ kind: 'phase', phase: 'Morning', recurring: true }, { ok: true, id: 'call-x7' }), /every Morning phase\. It comes back/);
});
