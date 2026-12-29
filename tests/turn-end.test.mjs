// How a turn ends when my last message comes back empty (src/util/turn-end.js).
// The incident: I'd answered and filed two notes in one go, had nothing to add,
// and the thinking behind that empty message went out as a second reply.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { emptyEnding, turnWords, FILING_TOOLS, SAY_WHAT_CAME_OF_IT_NOTE } from '../src/util/turn-end.js';
import { toolRoundMessages } from '../src/sessions/turn-record.js';
import { extractTurnReply } from '../llm-call.js';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';
const { runToolCallLoop, BUILTIN_TOOLS } = await import('../cerebellum.js');

const call = (name, id = `c-${name}`, args = {}) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const round = (content, names, result = 'ok: done') => ({
  content, toolCalls: names.map((n) => call(n)), results: names.map((n) => ({ tool_call_id: `c-${n}`, name: n, content: result })),
});

describe('emptyEnding', () => {
  test('words are there, or none went out before: not its business', () => {
    assert.equal(emptyEnding({ content: 'Hello.', toolRounds: [round('Hi.', ['save_memory'])] }), null);
    assert.equal(emptyEnding({ content: '', toolRounds: [] }), null);
    assert.equal(emptyEnding({ content: '', toolRounds: [round(null, ['save_memory'])] }), null, 'no words yet: the parked-answer recovery still applies');
    assert.equal(emptyEnding({}), null);
  });
  test('I answered and only filed things: the turn is done', () => {
    for (const ok of ['ok: Saved.', 'Memory saved.', 'Saved to Tome (entry: tea-x7).', 'Added 920 chars at the end.']) {
      assert.equal(emptyEnding({ content: '', toolRounds: [round('Nice.', ['save_memory', 'save_to_tome'], ok)] }), 'done', ok);
    }
    assert.equal(emptyEnding({ content: ' \n', toolRounds: [round(null, ['recall'], 'notes'), round('Here it is.', ['save_memory'])] }), 'done', 'a lookup BEFORE the answer is answered');
    const wrapped = { content: 'Nice.', toolCalls: [call('use_tool', 'u1', { name: 'intention_done', arguments: {} })], results: [{ tool_call_id: 'u1', content: 'ok: closed' }] };
    assert.equal(emptyEnding({ content: '', toolRounds: [wrapped] }), 'done', 'through use_tool too');
  });
  test('I looked something up after my last words, or a save failed: one more round for words', () => {
    assert.equal(emptyEnding({ content: '', toolRounds: [round('Let me check.', ['list_files'], 'a.md')] }), 'ask');
    assert.equal(emptyEnding({ content: '', toolRounds: [round('Saving.', ['save_memory']), round(null, ['recall'], 'notes')] }), 'ask');
    assert.equal(emptyEnding({ content: '', toolRounds: [round('Saved that.', ['save_memory'], 'Failed to save: the store is down')] }), 'ask');
    assert.equal(emptyEnding({ content: '', toolRounds: [round('Telling them.', ['relay_message'])] }), 'ask', 'a message to someone gets a word');
    assert.equal(emptyEnding({ content: '', toolRounds: [{ content: 'Hm.', toolCalls: [call('save_memory')], results: [] }] }), 'ask', 'no result came back');
  });
  test('every filing tool exists', () => {
    const known = new Set(BUILTIN_TOOLS.map((t) => t.function.name));
    assert.deepEqual([...FILING_TOOLS].filter((n) => !known.has(n)), []);
  });
  test('turnWords joins what went out', () => {
    assert.equal(turnWords([round('One.', ['recall']), round(null, ['recall']), round('Two.', ['save_memory'])]), 'One.\n\nTwo.');
  });
});

const THINKING = 'There is no new message, so I should probably keep it short.';
const empty = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '', reasoning_content: THINKING } }] };
const says = (content) => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });
const calls = (content, name) => ({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content, tool_calls: [call(name)] } }] });

async function run(script, { result = 'ok: saved', ...opts } = {}) {
  const seen = [];
  const out = await runToolCallLoop({
    callUpstream: async (msgs, tools, o) => { seen.push({ msgs, o }); return structuredClone(script[Math.min(seen.length - 1, script.length - 1)]); },
    baseMessages: [{ role: 'user', content: 'hi' }], getTools: () => [], toolCtx: {}, executeTool: async () => result, ...opts,
  });
  return { ...out, seen, reply: extractTurnReply(out.data?.choices?.[0]) };
}

describe('the tool loop', () => {
  test('answer plus a save, then an empty message: my thinking never becomes a reply', async () => {
    const r = await run([calls('That fits.', 'save_memory'), empty]);
    assert.equal(r.reply, '');
    assert.equal(r.emptyEnd, 'done');
    assert.equal(r.seen.length, 2, 'no extra request');
    assert.equal(r.toolRounds[0].content, 'That fits.');
  });
  test('"let me check", a lookup, then nothing: asked once, and those words are the reply', async () => {
    const r = await run([calls('Let me check.', 'list_files'), empty, says('Two files.')], { result: 'a.md b.md' });
    assert.equal(r.reply, 'Two files.');
    assert.equal(r.emptyEnd, null);
    assert.equal(r.seen.length, 3);
    assert.equal(r.seen[2].o?.forceText, true);
    assert.ok(r.seen[2].msgs.some((m) => m.content === SAY_WHAT_CAME_OF_IT_NOTE));
    assert.equal(r.roundCapHit, false);
  });
  test('asked and still nothing: said so to the caller, never the thinking', async () => {
    const r = await run([calls('Let me check.', 'list_files'), empty, empty], { result: 'a.md' });
    assert.equal(r.reply, '');
    assert.equal(r.emptyEnd, 'ask');
    assert.equal(r.seen.length, 3);
  });
  test('an answer parked in the reasoning is still recovered when nothing went out before', async () => {
    const r = await run([calls(null, 'save_memory'), empty]);
    assert.equal(r.reply, THINKING);
    assert.equal(r.emptyEnd, null);
  });
  test('a background turn ends the way it always did', async () => {
    const r = await run([calls('Let me check.', 'list_files'), empty], { result: 'a.md', background: true });
    assert.equal(r.seen.length, 2);
    assert.equal(r.emptyEnd, null);
  });
});

test('a made-up time in front of what I write with a tool call is not kept', () => {
  const [carrier] = toolRoundMessages({ turnId: 't', round: 0, toolCalls: [call('save_memory')], results: [], content: '[23:22] Huh.', timestamp: 'x' });
  assert.equal(carrier.content, 'Huh.');
  assert.equal(toolRoundMessages({ turnId: 't', round: 0, content: null })[0].content, null);
});
