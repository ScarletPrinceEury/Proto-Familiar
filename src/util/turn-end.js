/**
 * How a turn ends when my last message came back empty.
 *
 * Some models leave a finished answer in their reasoning field, so an empty
 * message falls back to that (extractTurnReply). Once I've already written
 * something this turn, that's wrong: there's no missing answer, only my
 * thinking. It went out once as a second reply, after I'd answered and filed
 * two notes in the same go.
 *
 * So, when words of mine already went out this turn and the last message is
 * empty, the reasoning is never read as a reply, and the turn is either
 *   'done'  everything I called with or after those words was filing, and it
 *           worked. There's nothing left to say.
 *   'ask'   I looked something up, sent something, or a save failed. "Let me
 *           check" can't be where it ends, so I get one round for words.
 * Both loops use this: runToolCallLoop and the web chat's streaming loop.
 *
 * And the other way round (0.14.182): a turn that ends before that last message is
 * even asked for. When I hand my butler things to put away and say that what I wrote
 * beside it is my whole answer (`answered`), and it all went in, there's nothing left
 * to ask me (answeredWhileFiling). I say so myself: going by the text alone would
 * cut off turns that still have something to do.
 */

import { effectiveCall, effectiveName } from './effective-call.js';
import { toolsIn } from '../butler/change-order.js';

// Tools that put away what I've already written or settle my own bookkeeping.
// A tool that isn't listed counts as something to say a word about, so a
// forgotten one costs an extra round, never a silence.
export const FILING_TOOLS = new Set([
  'save_memory', 'update_memory', 'update_memory_by_id', 'move_memory_date', 'memorize_now',
  'save_to_tome', 'edit_tome_entry', 'create_tome',
  'update_identity', 'rewrite_identity_section',
  'create_graph_node', 'create_graph_edge', 'update_graph_node', 'update_graph_edge', 'link_image_to_node',
  'intention_set', 'intention_done', 'intention_drop', 'intention_drop_many', 'intention_mark_fired', 'intention_visibility',
  'interest_bump', 'interest_set_standing', 'bookmark_for_later',
  'acknowledge_deferred_intent', 'acknowledge_disclosure', 'acknowledge_graduation', 'snooze_deferred_intent', 'drop_deferred_intent',
  'schedule_add_event', 'schedule_add_hold', 'schedule_add_need', 'schedule_add_phase', 'schedule_add_reminder', 'schedule_add_task',
  'schedule_assign_time', 'schedule_edit', 'schedule_link', 'schedule_calibrate_link', 'schedule_resolve', 'schedule_set_lead', 'schedule_snooze_task',
  'tracker_log', 'tracker_adjust', 'set_mood', 'note_to_tell_villager',
  'butler',   // only when all it says is "Saved." or "Ok, all done." (saveReport); what it found or took out gets a word
]);

// What those tools answer when it worked. Anything else gets a word from me.
const FILED = /^(?:ok\b|(?:memory )?saved\b|added\b|rewrote\b|started a new tome\b)/i;

export const SAY_WHAT_CAME_OF_IT_NOTE = "[App note: my last message came back empty, and what I called before it has run. My tools are off for this one. I say what I found or what came of it.]";

const wordsOf = (r) => (typeof r?.content === 'string' ? r.content.trim() : '');

/** What went out along the way this turn, in order. */
export function turnWords(toolRounds = []) {
  return toolRounds.map(wordsOf).filter(Boolean).join('\n\n');
}

/** Everything I said this turn: along the way, and at the end. */
export function allWordsOf(toolRounds, last) {
  return [turnWords(toolRounds ?? []), String(last ?? '').trim()].filter(Boolean).join('\n\n');
}

/** Every tool this round's calls ran, with the ones my butler put away, changed or took out things with. */
export function toolsRan(toolCalls) {
  return (toolCalls ?? []).flatMap((tc) => {
    const { name, args } = effectiveCall(tc);
    return name === 'butler' ? [name, ...toolsIn(args)] : [name];
  });
}

// "Let me save that." isn't an answer, whatever the call says. Only short ones are
// checked: a wrong "not yet" costs one more round, a wrong "done" costs the answer.
const LEAD_IN = /(?:[:…—]|\.\.\.)$|\b(?:let me|saving|filing|putting|logging|noting|one sec|hold on|on it)\b[^.!?\n]*[.!?]?$/i;
const SHORT = 200;

/** I wrote my answer, said it was all of it, and everything beside it went in: the turn can end here. */
export function answeredWhileFiling(round) {
  const words = wordsOf(round);
  if (!words || (words.length < SHORT && LEAD_IN.test(words))) return false;
  const saysSo = (round.toolCalls ?? []).some((tc) => {
    const { name, args } = effectiveCall(tc);
    return name === 'butler' && (args.answered === true || args.answered === 'true');
  });
  return saysSo && emptyEnding({ content: '', toolRounds: [round] }) === 'done';
}

/** null (not this case), 'done' or 'ask'. */
export function emptyEnding({ content, toolRounds } = {}) {
  if (typeof content === 'string' && content.trim()) return null;
  const rounds = Array.isArray(toolRounds) ? toolRounds : [];
  const from = rounds.findLastIndex((r) => wordsOf(r));
  if (from < 0) return null;
  const filed = rounds.slice(from).every((r) => (r.toolCalls ?? []).every((tc) => {
    const result = (r.results ?? []).find((x) => x?.tool_call_id === tc?.id)?.content;
    return FILING_TOOLS.has(effectiveName(tc)) && FILED.test(String(result ?? '').trim());
  }));
  return filed ? 'done' : 'ask';
}

/** The response with an empty message and no reasoning a caller could read as the reply. */
export function withoutReasoning(data) {
  const c = data?.choices?.[0];
  if (!c) return data;
  const { reasoning_content, reasoning, ...message } = c.message ?? {};
  return { ...data, choices: [{ ...c, message: { ...message, content: '' } }] };
}
