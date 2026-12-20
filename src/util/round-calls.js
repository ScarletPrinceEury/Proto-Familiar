/**
 * round-calls.js — how many of one reply's tool calls actually run.
 *
 * A round's calls all run at once. Nothing limited how many one reply could
 * ask for, and on 2026-12-05 a live test got 990 calls out of GLM-5.4 in a
 * single reply. With a tool that writes, that's 990 memories or messages. The
 * round limit (toolRoundsPerTurn) didn't help: it counts rounds, and all 990
 * were in the first one.
 *
 * So, per reply (ward decision 2026-12-05, reusing the round budget so there's
 * one number to set):
 * - identical calls (same tool, same arguments) run once;
 * - at most `max` calls run, in the order they were asked for;
 * - every call still gets a result (providers need one per call id), so a
 *   call that didn't run is answered with a plain app note saying so.
 *
 * Text I read: plain facts, no verdict.
 */

import { effectiveCall } from './effective-call.js';

/** Same tool and same arguments, whatever key order or spacing they came in.
 *  A use_tool call signs as the tool it runs, so use_tool(x, a) repeats x(a). */
export function callSignature(tc) {
  const { name, args, rawArgs } = effectiveCall(tc);
  if (rawArgs !== undefined) return `${name}\u0000${rawArgs.trim()}`;
  return `${name}\u0000${stableStringify(args)}`;
}

function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export const duplicateCallNote = () =>
  '[App note: this was the same call as one earlier in this reply, so it ran once. Its result is the one above.]';

// Which calls ran, said plainly on every one that didn't (0.14.164): with only
// "this didn't run", working out which of 25 calls landed meant reading files
// back. Numbers count the calls this reply asked for, in order.
export const heldCallNote = (max, { position = null, total = null, ran = null } = {}) =>
  position && total && ran
    ? `[App note: this call didn't run. It was call ${position} of ${total} in this reply, and one reply runs at most ${max}: the ${ran} before it ran (their results are above). If it's still needed, I can make it again in my next reply.]`
    : `[App note: this call didn't run. One reply runs at most ${max} tool calls, and this one asked for more. If it's still needed, I can make it again.]`;

/**
 * Plan a reply's calls. Pure. Works by position, so calls without ids are fine.
 * Returns { runIdx: [i], notes: Map(i → note text), duplicates, held }.
 */
export function planRoundCalls(toolCalls, { max } = {}) {
  const limit = Math.max(1, Math.floor(Number(max) || 1));
  const runIdx = [];
  const notes = new Map();
  const seen = new Set();
  let duplicates = 0, held = 0;
  const list = Array.isArray(toolCalls) ? toolCalls : [];
  list.forEach((tc, i) => {
    const sig = callSignature(tc);
    if (seen.has(sig)) { notes.set(i, duplicateCallNote()); duplicates++; return; }
    seen.add(sig);
    if (runIdx.length >= limit) { notes.set(i, heldCallNote(limit, { position: i + 1, total: list.length, ran: runIdx.length })); held++; return; }
    runIdx.push(i);
  });
  return { runIdx, notes, duplicates, held, limit };
}

/**
 * Run a reply's calls under that plan. `exec(tc)` runs one call and resolves
 * to its result text. Results come back in the order the calls were asked
 * for, one per call: { tool_call_id, name, content }.
 */
export async function runRoundCalls(toolCalls, { max, exec, log = (...a) => console.log(...a) } = {}) {
  const calls = Array.isArray(toolCalls) ? toolCalls : [];
  const plan = planRoundCalls(calls, { max });
  const ran = new Map(await Promise.all(plan.runIdx.map(async i => [i, await exec(calls[i])])));
  const results = calls.map((tc, i) => ({
    tool_call_id: tc?.id,
    name: tc?.function?.name ?? '',
    content: ran.has(i) ? ran.get(i) : plan.notes.get(i),
  }));
  if (plan.duplicates || plan.held) {
    log(`[tools] a reply asked for ${calls.length} calls: ran ${plan.runIdx.length}, ${plan.duplicates} repeated, ${plan.held} held over the limit of ${plan.limit}`);
  }
  return { results, held: plan.held, duplicates: plan.duplicates };
}
