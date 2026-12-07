// Cache-stable prompts, pass 3b, Part D: a conversation too big for the model
// rolls over to a fresh one, in his voice first, never silently.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readFileSync } from 'node:fs';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';

const {
  isContextOverflow, rolloverLine, ROLLOVER_DEFAULT_LINE, rolloverAppNote, rolloverFailedText, approxTokens, ROLLOVER_NOTE_TYPE,
} = await import('../src/sessions/rollover.js');
const { rollOverConversation } = await import('../src/sessions/conversation-endings.js');
const { createTurnRecorder } = await import('../src/sessions/turn-record.js');
const { writeSessionLog, appendSessionMessages } = await import('../src/sessions/session-log.js');

// ── Telling "too big" apart ────────────────────────────────────────────────

test('context-length rejections are recognised, whatever the provider calls them', () => {
  const yes = [
    [400, '{"error":{"message":"This model\'s maximum context length is 131072 tokens. However, you requested 190000 tokens."}}'],
    [400, '{"error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}'],
    [400, '{"error":{"code":"1210","message":"The input token length exceeds the model limit"}}'],
    [413, 'Request too large for model'],
    [400, 'context_length_exceeded'],
    [400, 'Please reduce the length of the messages or completion.'],
  ];
  for (const [status, body] of yes) assert.equal(isContextOverflow(status, body), true, body);
  const no = [
    [400, '{"error":"Invalid value for name: must match ^[a-zA-Z0-9_-]+$"}'],
    [400, '{"error":"image_url is not supported by this model"}'],
    [429, 'maximum context length is 131072 tokens'],
    [500, 'context length'],
    [401, 'invalid api key'],
  ];
  for (const [status, body] of no) assert.equal(isContextOverflow(status, body), false, `${status} ${body}`);
});

test('approxTokens gives the log line a rough size', () => {
  assert.equal(approxTokens([{ content: 'x'.repeat(400) }, { content: [{ type: 'text', text: 'y'.repeat(400) }] }]), 200);
});

// ── His line ───────────────────────────────────────────────────────────────

test('the line is his, and falls back to the plain default when slow, empty or failed', async () => {
  assert.equal(await rolloverLine({ callLLM: async () => '"Whoa, this got huge. Fresh page, I\'m bringing notes."' }), "Whoa, this got huge. Fresh page, I'm bringing notes.");
  assert.equal(await rolloverLine({ callLLM: async () => '' }), ROLLOVER_DEFAULT_LINE);
  assert.equal(await rolloverLine({ callLLM: async () => { throw new Error('500'); } }), ROLLOVER_DEFAULT_LINE);
  assert.equal(await rolloverLine({ callLLM: () => new Promise(() => {}), timeoutMs: 20 }), ROLLOVER_DEFAULT_LINE);
  assert.equal(await rolloverLine({ callLLM: null }), ROLLOVER_DEFAULT_LINE);
});

test('the notes say plainly what happened', () => {
  assert.match(rolloverAppNote({ model: 'glm-x' }), /^\[App note: this conversation got too big for the model \(glm-x\) to read at once, so it carries on in a fresh one\./);
  assert.match(rolloverFailedText('disk full'), /didn't work \(disk full\)\. Clear chat \(or !new on Discord\) starts a fresh one by hand/);
});

// ── The rollover (pipeline: real recorder, real log writer) ────────────────

function oldConversation() {
  const logsDir = mkdtempSync(path.join(os.tmpdir(), 'pf-rollover-'));
  const sessionId = 's-20261207-big1';
  const at = (i) => new Date(Date.parse('2026-12-07T08:00:00Z') + i * 60_000).toISOString();
  const messages = [
    { id: 'm1', role: 'user', content: 'tell me about the garden plan', timestamp: at(0) },
    { id: 'm2', role: 'assistant', content: 'Raised beds first.', timestamp: at(1) },
  ];
  return { logsDir, sessionId, messages, at };
}

function recorderFor({ logsDir, sessionId, at }, text) {
  return createTurnRecorder({
    envelope: { sessionId, turnId: 't-roll', userMessage: { id: 'u-roll', role: 'user', content: text, timestamp: at(5) }, replyMessageId: 'r-roll' },
    meta: { surface: 'web', audienceTag: 'ward-private' },
    write: (msgs, opts) => appendSessionMessages(sessionId, msgs, { logsDir, ...opts }),
    onActivity: () => {}, onReply: () => {}, onMood: () => {},
  });
}

const read = (logsDir, id) => JSON.parse(readFileSync(path.join(logsDir, `${id}.json`), 'utf8'));

test('pipeline: no tool ran → my line is the turn\'s reply, the old conversation ends with the note, the next one starts', async () => {
  const c = oldConversation();
  await writeSessionLog({ sessionId: c.sessionId, messages: c.messages }, { logsDir: c.logsDir });
  const rec = recorderFor(c, 'and the compost?');
  await rec.begin();
  let started = 0;
  const ro = await rollOverConversation({
    oldSessionId: c.sessionId, rec, model: 'stub-model', provider: 'custom', wardOwn: false, logsDir: c.logsDir,
    sizeTokens: 190000, messageCount: 3,
    startNext: async () => { started++; return { ok: true, session: { sessionId: 's-20261207-new1', messages: [] }, handoff: 'placed' }; },
  });
  assert.equal(ro.ok, true);
  assert.equal(ro.toolsRan, false, 'so the message is answered again in the fresh conversation');
  assert.equal(ro.line, ROLLOVER_DEFAULT_LINE, 'a shared-room line is the plain default');
  assert.equal(started, 1);
  const msgs = read(c.logsDir, c.sessionId).messages;
  const tail = msgs.slice(-3);
  assert.equal(tail[0].content, 'and the compost?', 'my human\'s message is kept');
  assert.equal(tail[1].role, 'assistant');
  assert.equal(tail[1].content, ROLLOVER_DEFAULT_LINE);
  assert.equal(tail[2].noteType, ROLLOVER_NOTE_TYPE);
  assert.match(tail[2].content, /too big for the model \(stub-model\)/);
});

test('pipeline: tools already ran → the turn ends as a cut-off with its record, and no re-send', async () => {
  const c = oldConversation();
  await writeSessionLog({ sessionId: c.sessionId, messages: c.messages }, { logsDir: c.logsDir });
  const rec = recorderFor(c, 'file that for me');
  await rec.begin();
  await rec.round({ round: 0, toolCalls: [{ id: 'c1', type: 'function', function: { name: 'save_memory', arguments: '{}' } }], results: [{ tool_call_id: 'c1', content: 'ok: saved' }], content: null });
  const ro = await rollOverConversation({
    oldSessionId: c.sessionId, rec, model: 'stub-model', wardOwn: false, logsDir: c.logsDir,
    startNext: async () => ({ ok: true, session: { sessionId: 's-20261207-new2', messages: [] }, handoff: 'pending' }),
  });
  assert.equal(ro.ok, true);
  assert.equal(ro.toolsRan, true);
  const msgs = read(c.logsDir, c.sessionId).messages;
  assert.ok(msgs.some((m) => m.role === 'tool' && m.content === 'ok: saved'), 'the tool round is kept');
  assert.ok(msgs.some((m) => m.noteType === 'cut-off' && m.toolsRan === true), 'the turn is a cut-off that ran tools');
  assert.ok(msgs.some((m) => m.cutOff && m.content === ROLLOVER_DEFAULT_LINE), 'my line is its words');
  assert.equal(msgs.at(-1).noteType, ROLLOVER_NOTE_TYPE);
});

test('pipeline: the fresh conversation failing to start is never silent', async () => {
  const c = oldConversation();
  await writeSessionLog({ sessionId: c.sessionId, messages: c.messages }, { logsDir: c.logsDir });
  const ro = await rollOverConversation({
    oldSessionId: c.sessionId, rec: null, wardOwn: false, logsDir: c.logsDir,
    startNext: async () => ({ ok: false, error: 'disk full' }),
  });
  assert.equal(ro.ok, false);
  assert.match(ro.text, /disk full/);
  const msgs = read(c.logsDir, c.sessionId).messages;
  assert.equal(msgs.at(-1).noteType, 'rollover-failed');
  assert.ok(msgs.some((m) => m.role === 'assistant' && m.content === ROLLOVER_DEFAULT_LINE), 'with no recorder, the line is still kept');
});
