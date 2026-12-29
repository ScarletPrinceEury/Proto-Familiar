/**
 * intention-trace.js — "no trace, no close" (0.14.170).
 *
 * When I answer one of my own questions, or fold it into something else, it's
 * only done if I can point at where it went: another intention, a memory, a
 * tome entry, a graph node. The app looks the thing up, so a made-up or
 * misremembered id closes nothing and the question stays open.
 */
import { entryAliases, findEntry, tomeEntries } from '../tomes/tome-reader.js';

const quiet = async (fn) => { try { return await fn(); } catch { return null; } };

/**
 * What `ref` points at, or null. `not` are the ids being closed: a question
 * can't be folded into itself.
 * @returns {Promise<{kind: 'intention'|'memory'|'tome entry'|'graph node', id: string}|null>}
 */
export async function findTrace(ref, { not = [], intentions = [], readMemoryById, readTomes, searchGraphNodes } = {}) {
  const id = String(ref ?? '').trim();
  if (!id || not.includes(id)) return null;
  if (intentions.some((i) => i?.id === id && i.status !== 'dropped')) return { kind: 'intention', id };
  const mem = readMemoryById && await quiet(() => readMemoryById({ id }));
  if (mem && mem.ok !== false && String(mem.content ?? '').trim()) return { kind: 'memory', id };
  for (const tome of (readTomes && await quiet(readTomes)) || []) {
    const list = tomeEntries(tome);
    const { hit } = findEntry(list, entryAliases(list), id);
    if (hit) return { kind: 'tome entry', id };
  }
  const nodes = searchGraphNodes && await quiet(() => searchGraphNodes({ query: id, limit: 20 }));
  if ((nodes?.results ?? []).some((r) => (r?.node ?? r)?.id === id)) return { kind: 'graph node', id };
  return null;
}
