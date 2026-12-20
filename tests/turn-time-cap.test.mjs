// A turn's time is a budget too (RULE B). When rounds are slow (a thinking
// model on a high effort setting took minutes per round), a Discord turn used to
// keep starting tool rounds until the deadline aborted it, and my human got
// only the "took too long" line. Now the loop stops starting rounds it can't
// finish and gives the model one closing round, tools off, to answer in words.

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROTO_FAMILIAR_NAME_FIELDS_DISABLED = '1';

const { runToolCallLoop, TIME_CAP_NOTE, ROUND_CAP_NOTE } = await import('../cerebellum.js');
const { enqueueTurn } = await import('../src/discord/discord-gateway.js');

const toolCall = (n) => ({
  choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
    tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'schedule_find', arguments: JSON.stringify({ query: `q${n}` }) } }] } }],
});
const words = (text) => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }] });

// A model that always wants one more search, on a fake clock: each call takes
// `roundMs`. The closing round (tools off) answers in words.
function slowSearcher(clock, roundMs) {
  const seen = [];
  const callUpstream = async (msgs, _tools, opts) => {
    clock.t += roundMs;
    seen.push({ forceText: !!opts?.forceText, notes: msgs.filter(m => m.role === 'system').map(m => m.content) });
    return opts?.forceText ? words('I searched twice and it isn\'t there yet.') : toolCall(seen.length);
  };
  return { callUpstream, seen };
}

test('slow rounds: the loop closes in words before the deadline, and says the calls so far ran', async () => {
  const clock = { t: 0 };
  const { callUpstream, seen } = slowSearcher(clock, 150);
  const ran = [];
  const out = await runToolCallLoop({
    callUpstream, baseMessages: [{ role: 'user', content: 'is it on the calendar?' }],
    executeTool: async (name) => { ran.push(name); return 'nothing found'; },
    maxRounds: 12, deadlineAt: 600, now: () => clock.t,
  });
  assert.equal(out.timeCapHit, true);
  assert.equal(out.roundCapHit, false, 'not the round budget');
  assert.equal(out.data.choices[0].message.content, "I searched twice and it isn't there yet.");
  assert.equal(ran.length, 2, 'two rounds ran their tools; a third would not have finished with a reply after it');
  const closing = seen.at(-1);
  assert.equal(closing.forceText, true);
  assert.ok(closing.notes.includes(TIME_CAP_NOTE));
  assert.ok(!closing.notes.includes(ROUND_CAP_NOTE));
  assert.ok(clock.t <= 600, `the reply came by the deadline (t=${clock.t})`);
});

test('fast rounds or no deadline: nothing changes', async () => {
  for (const deadlineAt of [null, 100_000]) {
    const clock = { t: 0 };
    let n = 0;
    const out = await runToolCallLoop({
      callUpstream: async () => { clock.t += 10; n++; return n < 4 ? toolCall(n) : words('Done.'); },
      baseMessages: [{ role: 'user', content: 'go' }], executeTool: async () => 'ok',
      maxRounds: 12, deadlineAt, now: () => clock.t,
    });
    assert.equal(out.timeCapHit, false);
    assert.equal(out.data.choices[0].message.content, 'Done.');
    assert.equal(out.toolRounds.length, 3);
  }
});

test('the round budget still closes with its own note', async () => {
  const clock = { t: 0 };
  const { callUpstream, seen } = slowSearcher(clock, 1);
  const out = await runToolCallLoop({
    callUpstream, baseMessages: [{ role: 'user', content: 'go' }], executeTool: async () => 'ok',
    maxRounds: 2, deadlineAt: 100_000, now: () => clock.t,
  });
  assert.equal(out.roundCapHit, true);
  assert.equal(out.timeCapHit, false);
  assert.ok(seen.at(-1).notes.includes(ROUND_CAP_NOTE));
});

test('pipeline: a Discord turn deadline (enqueueTurn) reaches the loop, and a slow turn ends in words before it', { timeout: 10_000 }, async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  let n = 0;
  const result = await enqueueTurn('test:time-cap', async (turn) => {
    assert.ok(Number.isFinite(turn.deadlineAt), 'the turn carries its deadline');
    return runToolCallLoop({
      callUpstream: async (_msgs, _tools, opts) => {
        await sleep(250);
        if (turn.signal.aborted) throw turn.signal.reason;
        return opts?.forceText ? words('Here is what I found so far.') : toolCall(++n);
      },
      baseMessages: [{ role: 'user', content: 'check it' }], executeTool: async () => 'nothing yet',
      maxRounds: 30, signal: turn.signal, deadlineAt: turn.deadlineAt,
    });
  }, { deadlineMs: 1500, graceMs: 2000 });
  assert.equal(result.timeCapHit, true);
  assert.equal(result.data.choices[0].message.content, 'Here is what I found so far.');
});

// One call past its OWN time limit (the 3-minute per-call bound), after a tool
// round ran: close in words instead of the bare timeout line (0.14.165).
const { CALL_TIMEOUT_NOTE } = await import('../cerebellum.js');
const timeoutErr = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

test('a call that times out after a tool round ran closes in words', async () => {
  let n = 0;
  const seen = [];
  const out = await runToolCallLoop({
    callUpstream: async (msgs, _tools, opts) => {
      n++;
      seen.push({ forceText: !!opts?.forceText, notes: msgs.filter(m => m.role === 'system').map(m => m.content) });
      if (opts?.forceText) return words('I checked the list; the second check was cut off.');
      if (n === 1) return toolCall(1);
      throw timeoutErr();
    },
    baseMessages: [{ role: 'user', content: 'check it' }], executeTool: async () => 'ok',
    maxRounds: 12, closeOnCallTimeout: true,
  });
  assert.equal(out.callTimedOut, true);
  assert.equal(out.roundCapHit, false);
  assert.equal(out.toolRounds.length, 1, 'the round before the timeout ran');
  assert.equal(out.data.choices[0].message.content, 'I checked the list; the second check was cut off.');
  assert.ok(seen.at(-1).notes.includes(CALL_TIMEOUT_NOTE));
});

test('without the option, or before any tool ran, or on another error, it still throws', async () => {
  const run = (opts, failOn = 2, err = timeoutErr) => {
    let n = 0;
    return runToolCallLoop({
      callUpstream: async () => { n++; if (n >= failOn) throw err(); return toolCall(n); },
      baseMessages: [{ role: 'user', content: 'go' }], executeTool: async () => 'ok', maxRounds: 12, ...opts,
    });
  };
  await assert.rejects(run({}), /timeout/, 'noticing and others keep throwing');
  await assert.rejects(run({ closeOnCallTimeout: true }, 1), /timeout/, 'nothing ran yet: nothing to close on');
  await assert.rejects(run({ closeOnCallTimeout: true }, 2, () => new Error('provider returned 500')), /500/, 'only a timeout');
});
