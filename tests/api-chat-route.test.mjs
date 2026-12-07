// Route-level tests: the REAL server.js, booted in an isolated copy
// (tests/helpers/boot-server.mjs) against a stub model. These cover what only
// the route can show: the web streaming loop, the order /api/chat builds a
// turn in, rollover on both paths, a new conversation, and the Claude Code
// bridge's reply. Each piece also has unit/pipeline tests of its own.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { bootServer, startStubModel, toolCall, sseEvents } from './helpers/boot-server.mjs';

const NOTE = JSON.stringify({ active_intent: 'I was going through the garden plan with my human.', open_threads: ['the compost'], covered: ['raised beds'] });
const textOf = (p) => (p.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
const lastIsTool = (p) => {
  const tail = (p.messages ?? []).filter((m) => m.role !== 'system');
  return tail.at(-1)?.role === 'tool';
};

let stub;
let srv;
let skipReason = null;

before(async () => {
  stub = await startStubModel((p) => {
    const all = textOf(p);
    if (/writing my note for next time|reading back our conversation/.test(all)) return { content: NOTE };
    if (/too big for me/.test(all)) return { content: 'Okay, this one got huge. Fresh page, and I am bringing my notes.' };
    if (lastIsTool(p)) return { content: /BRIDGE_TURN/.test(all) ? 'Here is what I found.' : 'The tomes folder has my notes.' };
    if (/BIG_TURN/.test(all)) return { status: 400, json: { error: { message: "This model's maximum context length is 131072 tokens. However, you requested 190000 tokens." } } };
    if (/BRIDGE_TURN/.test(all)) return { content: 'Let me look in my tomes first.', toolCalls: [toolCall('use_tool', { name: 'list_files', arguments: { dir: 'tomes' } })] };
    if (/USE_TOOL_TURN/.test(all)) return { toolCalls: [toolCall('use_tool', { name: 'list_files', arguments: { dir: 'tomes' } })] };
    return { content: 'A normal answer.' };
  });
  const booted = await bootServer({
    settings: {
      connections: [{ id: 'stub', name: 'stub', provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'stub' }],
      primaryConnectionId: 'stub',
      webSpeakers: ['Claude Code'],
    },
  });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
});

after(async () => {
  await srv?.stop();
  await stub?.close();
});

const chatBody = (text, { stream = false, sessionId = null, turn = null, history = [] } = {}) => ({
  provider: 'custom', baseUrl: stub.url, apiKey: '', model: 'stub', stream, runToolLoop: true,
  messages: [{ role: 'system', content: 'I am a test familiar.' }, ...history, { role: 'user', content: text }],
  userMessage: text,
  ...(sessionId ? { sessionInfo: { sessionId } } : {}),
  ...(turn ? { turn } : {}),
});
const firstChatRequestAfter = (n) => stub.requests.slice(n).find((p) => !/writing my note|too big for me|reading back/.test(textOf(p)));
const names = (p) => (p?.tools ?? []).map((t) => t.function.name);
const depthBlockOf = (p) => (p?.messages ?? []).find((m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('[My other tools this turn'))?.content ?? '';

// ── Tools at depth (pass 2) ────────────────────────────────────────────────

test('route: the tool list stays the same across turns; use_tool runs the real tool (non-stream)', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const n1 = stub.requests.length;
  const a = await srv.post('/api/chat', chatBody('please add a reminder for tomorrow USE_TOOL_TURN'));
  const n2 = stub.requests.length;
  const b = await srv.post('/api/chat', chatBody('what is on the knowledge graph about tea?'));
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const first = firstChatRequestAfter(n1);
  const second = firstChatRequestAfter(n2);
  assert.ok(names(first).includes('use_tool'));
  assert.ok(!names(first).includes('schedule_add_reminder'), 'a surfaced tool is not in the list');
  assert.match(depthBlockOf(first), /"name":"schedule_add_reminder"/, 'it rides the per-turn section');
  assert.equal(JSON.stringify(first.tools), JSON.stringify(second.tools), 'byte-identical tool lists');
  assert.notEqual(depthBlockOf(first), depthBlockOf(second));
  const toolResult = stub.requests.slice(n1, n2).flatMap((p) => p.messages).find((m) => m.role === 'tool')?.content ?? '';
  assert.match(toolResult, /\.json/, 'the inner list_files ran and listed the tomes');
  assert.deepEqual(a.json._toolRounds[0].toolCalls.map((c) => c.function.name), ['use_tool']);
  assert.match(a.json.choices[0].message.content, /tomes folder has my notes/);
});

test('route: the streaming loop runs use_tool too', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const n = stub.requests.length;
  const r = await srv.post('/api/chat', chatBody('please add a reminder for tomorrow USE_TOOL_TURN', { stream: true }));
  assert.equal(r.status, 200);
  const events = sseEvents(r.text);
  assert.ok(events.some((e) => e._toolRound), 'a tool round was sent to the page');
  const toolResult = stub.requests.slice(n).flatMap((p) => p.messages).find((m) => m.role === 'tool')?.content ?? '';
  assert.match(toolResult, /\.json/);
  const anchor = stub.requests[n].messages.at(-1).content;
  assert.match(anchor, /Through use_tool this turn:/, 'the roster names the depth tools');
});

// ── A new conversation and rollover (pass 3) ───────────────────────────────

async function oldConversation(id, firstText) {
  const at = (i) => new Date(Date.parse('2026-12-07T08:00:00Z') + i * 60_000).toISOString();
  await srv.post('/api/log', { sessionId: id, startedAt: at(0), messages: [
    { id: `${id}-a`, role: 'user', content: firstText, timestamp: at(0) },
    { id: `${id}-b`, role: 'assistant', content: 'Raised beds first.', timestamp: at(1) },
  ] });
  await srv.post('/api/session/active', { sessionId: id });
}

test('route: POST /api/session/new ends the conversation and opens the next with my note', async (t) => {
  if (skipReason) return t.skip(skipReason);
  await oldConversation('s-20261207-new0', 'can we go over the garden plan?');
  const r = await srv.post('/api/session/new', { sessionId: 's-20261207-new0', reason: 'clear' });
  assert.equal(r.status, 200);
  assert.equal(r.json.handoff, 'placed');
  assert.equal(r.json.messages[0].noteType, 'handoff');
  assert.match(r.json.messages[0].content, /garden plan/);
  assert.equal((await srv.get('/api/session/active')).sessionId, r.json.sessionId);
  assert.ok(srv.readLog('s-20261207-new0').endedAt);
});

for (const stream of [false, true]) {
  test(`route: a conversation too big for the model rolls over (${stream ? 'stream' : 'non-stream'})`, async (t) => {
    if (skipReason) return t.skip(skipReason);
    const id = stream ? 's-20261207-bigs' : 's-20261207-bign';
    await oldConversation(id, 'tell me about the garden plan BIG_TURN');
    const userMessage = { id: `${id}-u`, role: 'user', content: 'and the compost?', timestamp: new Date().toISOString() };
    const r = await srv.post('/api/chat', chatBody('and the compost?', {
      stream, sessionId: id,
      history: [{ role: 'user', content: 'tell me about the garden plan BIG_TURN' }, { role: 'assistant', content: 'Raised beds first.' }],
      turn: { sessionId: id, turnId: `${id}-t`, userMessage, replyMessageId: `${id}-r` },
    }));
    assert.equal(r.status, 200);
    const ro = stream ? sseEvents(r.text).find((e) => e._rolledOver)?._rolledOver : r.json._rolledOver;
    assert.ok(ro?.sessionId, 'the page is told where the conversation went');
    assert.equal(ro.resend, true, 'no tool ran, so the message is sent again there');
    assert.match(r.text, /got huge\. Fresh page/, 'my line went out');
    assert.equal(ro.messages[0].noteType, 'handoff');
    const old = srv.readLog(id).messages;
    assert.ok(old.some((m) => m.content === 'and the compost?'));
    assert.equal(old.at(-1).noteType, 'rollover');
    assert.equal((await srv.get('/api/session/active')).sessionId, ro.sessionId);
  });
}

// ── The Claude Code bridge ─────────────────────────────────────────────────

test('route: what I write alongside a tool call reaches Claude Code, not only my last words', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const r = await srv.post('/api/bridge/claude-code', { message: 'BRIDGE_TURN what is in your tomes?', newConversation: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.toolsUsed, ['list_files']);
  assert.match(r.json.reply, /Let me look in my tomes first\./, 'the words from the tool round are in the reply');
  assert.match(r.json.reply, /Here is what I found\./);
});
