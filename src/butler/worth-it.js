/**
 * worth-it.js — one line for when my butler is worth it, at the moment I choose.
 *
 * It was offered on every turn and hardly used: each search of my own looks as
 * cheap as the last, though each one sends the whole conversation again. So after
 * my second search in a row the last line of the next request says my butler
 * could dig for the rest. Once a turn.
 *
 * Measured on 523 real turns with tools before it was built: after any two
 * lookups in a row, most turns were done looking. After two SEARCHES in a row,
 * two in three went on, for three or four more rounds. So opening something
 * whose address I already have doesn't count, and neither does my own list.
 *
 * It rides the end-of-context line (anchorWithToolRoster), which is new every
 * round and kept nowhere, so it's in no result, no log and no cached part. Not in
 * calls, where an order takes longer than the searches it saves.
 *
 * Pure.
 */

import { effectiveName } from '../util/effective-call.js';

/** The lookups that search. Opening a known one (read_*) and intention_list aren't here. */
export const SEARCHES = new Set([
  'recall', 'recall_timeframe', 'list_memories', 'search_conversation', 'search_sessions', 'list_tomes',
  'schedule_find', 'list_files', 'web_search', 'look_up', 'village_lookup', 'tracker_list', 'find_graph_node', 'find_graph_edges',
]);

const NOTE = "[App note: that was my second search in a row. If I'm still after something, my butler can dig for the rest in one go. I tell it what I've got so far.]";

const searched = (round) => !!round?.toolCalls?.length && round.toolCalls.every((tc) => SEARCHES.has(effectiveName(tc)));

/** The line for the next request, or ''. `rounds`: this turn's tool rounds so far; `tools`: what the next request offers. */
export function butlerNudge({ rounds = [], tools, ctx } = {}) {
  if (!Array.isArray(tools) || !tools.some((t) => t?.function?.name === 'butler') || ctx?._butler?.voice) return '';
  const first = rounds.findIndex((r, i) => i > 0 && searched(r) && searched(rounds[i - 1]));
  return first > 0 && first === rounds.length - 1 ? NOTE : '';
}
