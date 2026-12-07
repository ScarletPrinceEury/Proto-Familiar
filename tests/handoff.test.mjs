// Cache-stable prompts, pass 3, Parts F + C: the handoff note and one way to
// start a new conversation. docs/cache-stable-prompts-build-spec.md §6a, §5.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';

import {
  parseHandoffJSON, worthAHandoff, writeHandoff, formatHandoffNote, handoffFailureNote,
  chunkParts, handoffTranscript, SINGLE_READ_CHARS, HANDOFF_NOTE_TYPE, HANDOFF_FAILED_NOTE_TYPE,
} from '../src/sessions/handoff.js';
import { startNewConversation } from '../src/sessions/new-conversation.js';
import { writeSessionLog, appendSessionMessages } from '../src/sessions/session-log.js';
import { isNewCommand } from '../src/discord/discord-gateway.js';
import { appendWardProactiveTurn } from '../src/sessions/proactive-session.js';

const T0 = Date.parse('2026-12-07T09:00:00Z');
const at = (i) => new Date(T0 + i * 60_000).toISOString();
function convo(n, text = (i) => (i % 2 ? `reply ${i}` : `question ${i} about the cats`)) {
  return Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: text(i), timestamp: at(i) }));
}
const NOTE_JSON = JSON.stringify({ active_intent: 'I was helping my human plan the week.', open_threads: ['the vet appointment'], covered: ['the cat food order', 'the week plan'] });

// ── The note ───────────────────────────────────────────────────────────────

test('parseHandoffJSON reads fenced or bare JSON and drops an empty one', () => {
  assert.deepEqual(parseHandoffJSON('```json\n' + NOTE_JSON + '\n```'), JSON.parse(NOTE_JSON));
  assert.equal(parseHandoffJSON('{"active_intent":"","open_threads":[],"covered":[]}'), null);
  assert.equal(parseHandoffJSON('no json here'), null);
  assert.equal(parseHandoffJSON(''), null);
});

test('a conversation needs one exchange to be worth a note', () => {
  assert.equal(worthAHandoff(convo(2)), true);
  assert.equal(worthAHandoff(convo(1)), false);
  assert.equal(worthAHandoff([]), false);
});

test('writeHandoff reads the whole conversation in one call when it fits', async () => {
  const calls = [];
  const r = await writeHandoff({
    session: { sessionId: 's-a', messages: convo(40) },
    callLLM: async ({ body, cue }) => { calls.push({ body, cue }); return NOTE_JSON; },
    store: async (h) => ({ ok: true, id: 'h-1', h }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.storeId, 'h-1');
  assert.equal(calls.length, 1);
  assert.match(calls[0].body, /question 0 about the cats/, 'the very start of the conversation is read');
  assert.match(calls[0].body, /reply 39/, 'and its end');
  assert.match(calls[0].body, /JSON only/);
});

test('a conversation too big for one call is read in parts, in order, then once more for the note', async () => {
  const long = convo(400, (i) => `${i % 2 ? 'reply' : 'question'} ${i} ${'x'.repeat(400)}`);
  const { parts } = handoffTranscript({ sessionId: 's-b', messages: long });
  assert.ok(parts.reduce((n, p) => n + p.text.length, 0) > SINGLE_READ_CHARS);
  const chunks = chunkParts(parts);
  assert.ok(chunks.length >= 3);
  const bodies = [];
  const r = await writeHandoff({
    session: { sessionId: 's-b', messages: long },
    callLLM: async ({ body }) => {
      bodies.push(body);
      const piece = body.match(/This is piece (\d+) of (\d+)/);
      return piece ? `summary of piece ${piece[1]}` : NOTE_JSON;
    },
  });
  assert.equal(r.ok, true);
  assert.equal(bodies.length, chunks.length + 1);
  const final = bodies.at(-1);
  const order = [...final.matchAll(/summary of piece (\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(order, chunks.map((_, i) => i + 1), 'summaries in order');
});

test('writeHandoff never throws: an empty answer or a thrown call is a plain failure', async () => {
  const empty = await writeHandoff({ session: { messages: convo(4) }, callLLM: async () => '' });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /empty or unreadable/);
  const thrown = await writeHandoff({ session: { messages: convo(4) }, callLLM: async () => { throw new Error('429 rate limited'); } });
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /429/);
  const noModel = await writeHandoff({ session: { messages: convo(4) }, callLLM: null });
  assert.match(noModel.error, /no model/);
});

test('the note reads as mine, and a cut-off last turn says what ran', () => {
  const session = { endedAt: '2026-12-07T09:40:00Z', messages: [
    ...convo(2),
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'schedule_find', arguments: '{}' } }], timestamp: at(2) },
    { role: 'tool', tool_call_id: 'c1', content: 'nothing found', timestamp: at(2) },
    { role: 'system', kind: 'app-note', noteType: 'cut-off', content: '[App note: that turn got cut off before my reply finished.]', timestamp: at(3) },
  ] };
  const note = formatHandoffNote({ handoff: JSON.parse(NOTE_JSON), session, timeZone: 'Europe/Berlin' });
  assert.match(note, /^\[My note from our last conversation \(it ended 7 Dec, 10:40\):/);
  assert.match(note, /What I was in the middle of: I was helping my human plan the week\./);
  assert.match(note, /Still open:\n- the vet appointment/);
  assert.match(note, /What we went through:\n- the cat food order\n- the week plan/);
  assert.match(note, /The last turn got cut off\..*schedule_find/s);
  assert.match(note, /\]$/);
  assert.match(handoffFailureNote('429 rate limited'), /^\[App note: I couldn't write my note about our last conversation \(429 rate limited\)\. It's still in our history and going to memory\.\]$/);
});

// ── One new conversation (pipeline: real log writer, real handoff, stub model) ─

function harness({ callLLM = async () => NOTE_JSON, waitMs = 5000, handoffOn = true } = {}) {
  const logsDir = mkdtempSync(path.join(os.tmpdir(), 'pf-newconv-'));
  const pointer = { id: null };
  const memorized = [];
  const consumed = [];
  let n = 0;
  return {
    logsDir, pointer, memorized, consumed,
    read: (id) => JSON.parse(readFileSync(path.join(logsDir, `${id}.json`), 'utf8')),
    run: (oldSession) => startNewConversation({
      oldSession, reason: 'clear', waitMs, handoffOn, timeZone: 'Europe/Berlin',
      makeFresh: () => ({ sessionId: `s-new-${++n}`, startedAt: new Date().toISOString(), location: null }),
      bind: async (fresh) => { pointer.id = fresh.sessionId; },
      writeLog: (log, { merge }) => writeSessionLog(log, { logsDir, merge }),
      appendNote: (sid, msg) => appendSessionMessages(sid, [msg], { logsDir }),
      memorize: async (s) => { memorized.push(s.sessionId); },
      callLLM: callLLM ? async ({ body }) => callLLM(body) : null,
      store: async () => ({ ok: true, id: 'unruh-7' }),
      consume: async (id) => { consumed.push(id); },
    }),
  };
}

async function oldSessionIn(h, messages = convo(6)) {
  const old = { sessionId: 's-old', startedAt: at(0), endedAt: null, messages };
  await writeSessionLog(old, { logsDir: h.logsDir });
  return old;
}

test('pipeline: the old conversation ends and goes to memory; the new one opens with my note', async () => {
  const h = harness();
  const old = await oldSessionIn(h);
  const r = await h.run(old);
  assert.equal(r.ok, true);
  assert.equal(r.handoff, 'placed');
  assert.equal(h.pointer.id, r.session.sessionId, 'the pointer moved to the new conversation');
  assert.ok(h.read('s-old').endedAt, 'the old conversation has its end stamp');
  assert.equal(h.read('s-old').endedAt, at(5), 'stamped at its last message, not "now"');
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(h.memorized, ['s-old']);
  const fresh = h.read(r.session.sessionId);
  assert.equal(fresh.messages.length, 1);
  assert.equal(fresh.messages[0].noteType, HANDOFF_NOTE_TYPE);
  assert.equal(fresh.messages[0].kind, 'app-note');
  assert.match(fresh.messages[0].content, /^\[My note from our last conversation/);
  assert.deepEqual(r.session.messages, fresh.messages, 'the caller gets the note back to show');
  assert.deepEqual(h.consumed, ['unruh-7'], 'the stored copy is consumed, so it doesn\'t also ride the per-turn section');
});

test('pipeline: a slow note doesn\'t hold up the new conversation; it lands when written', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = harness({ callLLM: async () => { await gate; return NOTE_JSON; }, waitMs: 20 });
  const old = await oldSessionIn(h);
  const r = await h.run(old);
  assert.equal(r.handoff, 'pending');
  assert.equal(h.pointer.id, r.session.sessionId, 'the pointer moved before the note was written');
  assert.deepEqual(h.read(r.session.sessionId).messages, []);
  // My human says something in the meantime; the note lands after it.
  await appendSessionMessages(r.session.sessionId, [{ id: 'u1', role: 'user', content: 'hi again', timestamp: new Date().toISOString() }], { logsDir: h.logsDir });
  release();
  assert.equal(await r.settled, 'placed');
  const msgs = h.read(r.session.sessionId).messages;
  assert.deepEqual(msgs.map((m) => m.id === 'u1' ? 'user' : m.noteType), ['user', HANDOFF_NOTE_TYPE]);
});

test('pipeline: a note that can\'t be written leaves the plain failure note, never silence', async () => {
  const h = harness({ callLLM: async () => '' });
  const old = await oldSessionIn(h);
  const r = await h.run(old);
  assert.equal(r.handoff, 'failed');
  const [note] = h.read(r.session.sessionId).messages;
  assert.equal(note.noteType, HANDOFF_FAILED_NOTE_TYPE);
  assert.match(note.content, /couldn't write my note about our last conversation \(the note came back empty or unreadable\)/);
  assert.deepEqual(h.consumed, []);
});

test('pipeline: handoffs switched off → a new conversation with no note; an empty old one gets none either', async () => {
  const off = harness({ handoffOn: false });
  const r1 = await off.run(await oldSessionIn(off));
  assert.equal(r1.handoff, 'off');
  assert.deepEqual(off.read(r1.session.sessionId).messages, []);
  const quiet = harness();
  const r2 = await quiet.run(await oldSessionIn(quiet, convo(1)));
  assert.equal(r2.handoff, 'none');
  const r3 = await quiet.run(null);
  assert.equal(r3.ok, true);
  assert.equal(r3.handoff, 'none');
  assert.ok(!existsSync(path.join(quiet.logsDir, 'undefined.json')));
});

// ── Surfaces ───────────────────────────────────────────────────────────────

test('`!new` is exactly the command, nothing more', () => {
  assert.equal(isNewCommand('!new'), true);
  assert.equal(isNewCommand('  !NEW  '), true);
  assert.equal(isNewCommand('!new please'), false);
  assert.equal(isNewCommand('what\'s new'), false);
});

test('a proactive message after the idle gap ends the old conversation through the shared rotation', async () => {
  const logsDir = mkdtempSync(path.join(os.tmpdir(), 'pf-proactive-rot-'));
  const bindingsFile = path.join(logsDir, 'bindings.json');
  const { setSessionBinding } = await import('../src/sessions/session-bindings.js');
  await writeSessionLog({ sessionId: 's-stale', messages: convo(4) }, { logsDir });
  await setSessionBinding('ward-private', 's-stale', { bindingsFile, at: '2026-12-06T00:00:00Z' });
  const rotations = [];
  const r = await appendWardProactiveTurn({
    text: 'Morning! Your reminder.', logsDir, bindingsFile, now: () => Date.parse('2026-12-07T09:00:00Z'),
    rotate: async ({ oldSessionId, makeFresh }) => {
      rotations.push(oldSessionId);
      const fresh = { ...makeFresh(), sessionId: 's-rotated' };
      await writeSessionLog(fresh, { logsDir });
      return { ok: true, session: fresh };
    },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(rotations, ['s-stale']);
  assert.equal(r.sessionId, 's-rotated');
  const log = JSON.parse(readFileSync(path.join(logsDir, 's-rotated.json'), 'utf8'));
  assert.equal(log.messages.at(-1).content, 'Morning! Your reminder.');
});
