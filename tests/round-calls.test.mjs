// One reply's tool calls (ward decision 2026-12-05). A live test got 990 calls
// out of one GLM reply; the round limit counts rounds, so all of them would
// have run at once. Now repeats run once, at most the round budget's worth
// run per reply, and every call still gets a result, a held one an app note.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { planRoundCalls, runRoundCalls, callSignature, heldCallNote, duplicateCallNote } = await import('../src/util/round-calls.js');
const { runToolCallLoop } = await import('../cerebellum.js');

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });

test('the same tool with the same arguments is one call, whatever the key order', () => {
  assert.equal(callSignature(call('a', 'recall', { q: 'tea', n: 2 })), callSignature(call('b', 'recall', '{"n":2, "q":"tea"}')));
  assert.notEqual(callSignature(call('a', 'recall', { q: 'tea' })), callSignature(call('b', 'recall', { q: 'coffee' })));
});

test('repeats run once, the rest run up to the limit, and every call gets a result in order', async () => {
  const calls = [
    call('1', 'get_datetime', {}), call('2', 'get_datetime', '{}'), call('3', 'recall', { q: 'a' }),
    call('4', 'recall', { q: 'b' }), call('5', 'recall', { q: 'c' }), call('6', 'get_datetime', {}),
  ];
  const ran = [];
  const logs = [];
  const { results, held, duplicates } = await runRoundCalls(calls, {
    max: 3, exec: async (tc) => { ran.push(tc.id); return `ran ${tc.id}`; }, log: (m) => logs.push(m),
  });
  assert.deepEqual(ran.sort(), ['1', '3', '4']);
  assert.deepEqual(results.map(r => r.tool_call_id), ['1', '2', '3', '4', '5', '6']);
  assert.equal(results[1].content, duplicateCallNote());
  assert.equal(results[4].content, heldCallNote(3, { position: 5, total: 6, ran: 3 }));
  assert.match(results[4].content, /call 5 of 6 in this reply, and one reply runs at most 3: the 3 before it ran/);
  assert.equal(results[5].content, duplicateCallNote());
  assert.deepEqual([held, duplicates], [1, 2]);
  assert.match(logs[0], /asked for 6 calls: ran 3, 2 repeated, 1 held over the limit of 3/);
});

test('calls without ids are planned by position', () => {
  const p = planRoundCalls([{ function: { name: 'a', arguments: '{}' } }, { function: { name: 'b', arguments: '{}' } }], { max: 1 });
  assert.deepEqual(p.runIdx, [0]);
  assert.equal(p.notes.get(1), heldCallNote(1, { position: 2, total: 2, ran: 1 }));
});

test('pipeline: a runaway reply through the real tool loop runs at most the round budget', async () => {
  const runaway = { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
    tool_calls: [
      ...Array.from({ length: 50 }, (_, i) => call(`d${i}`, 'get_datetime', {})),
      ...Array.from({ length: 20 }, (_, i) => call(`s${i}`, 'save_memory', { content: `fact ${i}` })),
    ] } }] };
  const done = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done.' } }] };
  const answers = [runaway, done];
  const ran = [];
  const sent = [];
  const { toolRounds, callCapHit } = await runToolCallLoop({
    callUpstream: async (msgs) => { sent.push(msgs); return answers.shift(); },
    baseMessages: [{ role: 'user', content: 'go' }],
    executeTool: async (name, args) => { ran.push([name, JSON.parse(args)]); return 'ok'; },
    maxRounds: 5,
  });
  assert.equal(ran.length, 5, 'one get_datetime and four save_memory, nothing more');
  assert.equal(ran.filter(([n]) => n === 'get_datetime').length, 1);
  assert.equal(callCapHit, true);
  assert.equal(toolRounds[0].results.length, 70, 'every call id still answered');
  const back = sent[1].filter(m => m.role === 'tool');
  assert.equal(back.length, 70);
  assert.ok(back.some(m => m.content === heldCallNote(5, { position: 55, total: 70, ran: 5 })), 'the first held call says which ones ran');
});

test('the tool roster says the per-reply limit up front', async () => {
  const { formatToolRoster } = await import('../tool-surfacing.js');
  const tools = [{ type: 'function', function: { name: 'recall' } }];
  assert.match(formatToolRoster(tools, [], { perReply: 12 }), /One reply runs at most 12 calls/);
  assert.doesNotMatch(formatToolRoster(tools), /One reply runs at most/);
});
