// look-at.js — one thing that's already there, by its exact id, before an order of the
// Familiar's changes it (change-order.js).
//
// Exact is the point. read_tome and edit_tome_entry take half a title when only one
// entry fits, which is fine when the Familiar reads the answer. Here the turn may end
// on it, so only the id or the whole title counts.

import { entryAliases, tomeEntries } from '../tomes/tome-reader.js';

const plain = (s) => String(s ?? '').trim().toLowerCase();

/**
 * deps: { readMemoryById, getScheduleNode, listIntentions, readTomes }
 * → lookAt(kind, id, tomeName): { item } | { error } (couldn't look) | {} (not there)
 */
export function createLookAt({ readMemoryById, getScheduleNode, listIntentions, readTomes }) {
  const look = {
    memory: async (id) => {
      const m = await readMemoryById({ id });
      if (m?.ok) return { item: { text: m.content ?? '', care: m.care_weight ?? null } };
      return /^no memory with id/.test(m?.error ?? '') ? {} : { error: m?.error ?? 'no answer' };
    },
    schedule: async (id) => {
      const got = await getScheduleNode({ id });
      if (got?.node) return { item: got.node };
      return got?.code === 'not_found' ? {} : { error: got?.error ?? 'no answer' };
    },
    intention: async (id) => {
      const got = await listIntentions({ ids: [id], limit: 1 });
      if (got?.ok === false) return { error: got.error ?? 'no answer' };
      const item = (got?.intentions ?? []).find((i) => i.id === id);
      return item ? { item } : {};
    },
    tome: async (id, tomeName) => {
      const tome = ((await readTomes()) ?? []).find((t) => t?.name === tomeName);
      const list = tomeEntries(tome), aliases = entryAliases(list);
      const byId = list.filter((x) => [aliases.get(x.uid), x.uid].some((v) => plain(v) === plain(id)));
      const hits = byId.length ? byId : list.filter((x) => plain(x.e.comment) === plain(id));
      if (hits.length > 1) return { error: `"${id}" is the title of ${hits.length} entries: ${hits.map((x) => aliases.get(x.uid)).join(', ')}` };
      return hits.length ? { item: { id: aliases.get(hits[0].uid), tome: tomeName, title: hits[0].e.comment ?? '', text: String(hits[0].e.content ?? '') } } : {};
    },
  };
  return (kind, id, tomeName) => look[kind](id, tomeName);
}
