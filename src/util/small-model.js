/**
 * small-model.js — one short question about my own words, on the memorization
 * connection (the same kind of reading-back job). Used right after a turn: the
 * promise catch and the said check. RULE A: through callProviderChat. Returns
 * the text, or null when no connection is ready. Throws on a failed call.
 */
import { connectionReady, resolveReasoningEffort } from '../../providers.js';
import { callProviderChat, familiarDeliberationMessages } from '../../llm-call.js';
import { connectionForFeature } from '../../cerebellum.js';

export async function askSmallModel(prompt, settings, { cue, where = 'after a turn' } = {}) {
  const conn = connectionForFeature(settings, 'memorization');
  if (!connectionReady(conn)) return null;
  return callProviderChat({
    provider: conn.provider, apiKey: conn.apiKey, model: conn.model, baseUrl: conn.baseUrl,
    messages: familiarDeliberationMessages({ identity: '', body: prompt, cue }),
    temperature: 0.2, maxTokens: 4000, reasoningEffort: resolveReasoningEffort(conn), where,
  });
}
