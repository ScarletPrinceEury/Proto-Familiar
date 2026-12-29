/**
 * held-thoughts.js — what I've been meaning to say to someone who isn't my
 * human (0.14.172).
 *
 * A thought for someone is kept with what I know about them. It comes up when
 * they next write where I'm answering, in a DM or a shared room, as far as that
 * room's own privacy rules let it through. One at a time in a room, two in a DM.
 * It's done once my reply has really said it (said-check.js), the same rule as
 * for my human; unsaid, it rests a while instead of coming up on every line.
 */
import { settleSaidAfterTurn } from '../schedule/said-check.js';
import { waysToReach } from './reach-policy.js';
import { reachContext } from './reach-person.js';

const REST_MS = 6 * 3_600_000;
const SHOWS = 2;
const _shown = new Map();   // tell id → { n, at }; a restart only means it may come up sooner

export function __resetHeldThoughtsForTest() { _shown.clear(); }

/** The ones to bring up on this turn. `read({ villagerId, audiences, topicGrants })` is the gated store read. */
export async function thoughtsFor({ villager, isRoom, audiences, topicGrants, read, nowMs = Date.now() }) {
  if (!villager?.id) return [];
  try {
    // Fail closed: a missing gate is an empty one, never an open one.
    const res = await read({ villagerId: villager.id, audiences: audiences ?? [], topicGrants: topicGrants ?? {} });
    const ready = (res?.items ?? []).filter((t) => {
      if (!t?.id || !t.content) return false;
      const s = _shown.get(t.id);
      if (s && nowMs - s.at > REST_MS) _shown.delete(t.id);
      return (_shown.get(t.id)?.n ?? 0) < SHOWS;
    });
    return ready.slice(0, isRoom ? 1 : 2).map((t) => ({ id: t.id, what: t.content, closes: 'said' }));
  } catch { return []; }
}

export function formatHeldThoughts(name, thoughts) {
  if (!thoughts?.length) return '';
  return `[What I've been meaning to say to ${name}]\n${thoughts.map((t) => `- ${t.what}`).join('\n')}`;
}

/**
 * After a reply to them: what it said is done and leaves the store. A turn where
 * I said nothing (a [pass]) doesn't count as having had it in front of me.
 * Fire-and-forget; never throws.
 */
export async function settleHeldThoughts({ reply, shown, name, sessionId = null, drop, nowMs = Date.now(), deps = {} }) {
  if (!shown?.length || !String(reply ?? '').trim()) return null;
  for (const t of shown) _shown.set(t.id, { n: (_shown.get(t.id)?.n ?? 0) + 1, at: nowMs });
  return settleSaidAfterTurn({
    reply, shown, to: name || 'them', surface: 'discord-others', sessionId,
    deps: {
      complete: ({ id }) => drop({ id }),
      markSurfaced: async ({ ids }) => { for (const id of ids) _shown.set(id, { n: SHOWS, at: nowMs }); },
      ...deps,
    },
  });
}

/** How a held thought can go out now, in a word or two. Pure. */
function wayNow(villager, ctx) {
  if (!villager) return 'someone who isn\'t in the Village any more';
  const { ways, why } = waysToReach(villager, ctx);
  if (!ways.length) return `not from me first: ${why}`;
  return ways[0].how === 'dm' ? 'a DM' : `in ${ways[0].location.label ?? ways[0].location.key}`;
}

/**
 * Everything I'm holding for other people, for a quiet moment and
 * intention_list: `- (id) for Sam: what · in the garden room`. Reads my whole
 * store, so only where it's just me or my human. null when there's nothing or
 * it can't be read; never throws.
 */
export async function heldForOthersLines({ readAll, loadRegistry, limit = 5 }) {
  try {
    const items = (await readAll({ limit: 200 }))?.items ?? [];
    if (!items.length) return null;
    const ctx = await reachContext(await loadRegistry());
    const byId = new Map((ctx.registry?.villagers ?? []).map((v) => [v.id, v]));
    const lines = items.slice(0, limit).map((t) => {
      const v = byId.get(t.villager_id);
      return `- (${t.id}) for ${v?.name ?? t.villager_id}: ${t.content} · ${wayNow(v, ctx)}`;
    });
    if (items.length > lines.length) lines.push(`- …and ${items.length - lines.length} more (intention_list shows them).`);
    return { lines, total: items.length };
  } catch { return null; }
}
