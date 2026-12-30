/**
 * memory-connection.js — which connections my memory work may use (0.14.179).
 *
 * Saving memories, catching my promises and sorting my tome notes all run on
 * one connection my human picked for them. When that one was used up, the work
 * just failed until it reset, with a working main connection saved right there.
 * Now a call that gets no answer goes on to the main connection, then to my
 * human's own fallback order. It never reaches their other saved connections:
 * those are for their own turns and safety checks only (`fallbackAnyConnection`).
 *
 * Any failure moves on, a refused key included. Either way that connection
 * gave no answer, and the next one is asked the same thing. An answer that
 * can't be read is the caller's business, as before.
 *
 * Off with `memoryFallbacksEnabled: false` (Connections): then memory work waits
 * for its own connection.
 */
import { connectionReady, resolveReasoningEffort } from '../../providers.js';
import { callProviderChat } from '../../llm-call.js';
import { chainCaller, failureReason, fullConnectionChain } from '../util/connection-chain.js';

// A queued job carries only provider, model and key. The saved connection it
// came from also has a name my human knows it by.
function saved(settings, first) {
  const same = (c) => c?.provider === first.provider && c?.model === first.model
    && (c?.apiKey ?? '') === (first.apiKey ?? '') && (c?.baseUrl || null) === (first.baseUrl || null);
  return (Array.isArray(settings?.connections) ? settings.connections : []).find(same) ?? first;
}

/** `first`, then the main connection and the fallback order. [] when there's nothing to ask. */
export function memoryConnections(settings, first) {
  if (settings?.memoryFallbacksEnabled === false) return first ? [saved(settings, first)] : [];
  const chain = fullConnectionChain(settings, first ? saved(settings, first) : null, { others: false });
  return chain.length || !first ? chain : [first];
}

/**
 * A caller that asks `call(conn, args, { fallback })` down that list and stays
 * with the one that answered. When several gave no answer, the error names each.
 */
export function memoryCaller({ settings, first, call, what = 'memory work' }) {
  const chain = memoryConnections(settings, first);
  let tries = [];
  const ask = chainCaller({
    chain, worthy: () => true,
    call: (conn, args) => call(conn, args, { fallback: conn !== chain[0] }),
    onCall: (t) => {
      tries.push(t);
      if (!t.ok) console.warn(`[memory] ${what}: ${t.connection} didn't answer (${failureReason(t)})`);
      else if (tries.length > 1) console.log(`[memory] ${what}: ${t.connection} answered instead`);
    },
  });
  return async (args) => {
    tries = [];
    try {
      return await ask(args);
    } catch (err) {
      if (tries.length < 2) throw err;
      const all = new Error(`No connection answered: ${tries.map(t => `${t.connection} (${failureReason(t)})`).join(', ')}`, { cause: err });
      all.usageLimited = err?.usageLimited === true;
      throw all;
    }
  };
}

/** One question on the memory connection, with its fallbacks (RULE A: callProviderChat).
 *  null when there's no connection to ask. Throws when none answered. */
export async function memoryChat(settings, first, { messages, where, what = where, temperature = 0.2, maxTokens = 4000 }) {
  if (!connectionReady(memoryConnections(settings, first)[0])) return null;
  return memoryCaller({
    settings, first, what,
    call: (c) => callProviderChat({
      provider: c.provider, apiKey: c.apiKey, model: c.model, baseUrl: c.baseUrl,
      messages, temperature, maxTokens, reasoningEffort: resolveReasoningEffort(c), where,
    }),
  })();
}
