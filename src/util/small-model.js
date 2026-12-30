/**
 * small-model.js — one short question about my own words, on the memorization
 * connection (the same kind of reading-back job), then its fallbacks. Used right
 * after a turn: the promise catch and the said check. Returns the text, or null
 * when no connection is ready. Throws when none answered.
 */
import { familiarDeliberationMessages } from '../../llm-call.js';
import { connectionForFeature } from '../../cerebellum.js';
import { memoryChat } from '../memory/memory-connection.js';

export async function askSmallModel(prompt, settings, { cue, where = 'after a turn' } = {}) {
  return memoryChat(settings, connectionForFeature(settings, 'memorization'), {
    messages: familiarDeliberationMessages({ identity: '', body: prompt, cue }), where,
  });
}
