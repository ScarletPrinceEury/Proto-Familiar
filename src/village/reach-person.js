/**
 * reach-person.js — I write to someone because I want to (0.14.172).
 *
 * One path for every message of my own to people who aren't my human: the warm
 * reach-out, and relay_message from a quiet moment or a sitting. It walks the
 * ways reach-policy.js allows. Before each one, the words are checked against
 * who can read there: nothing stored as private for that room, and a held
 * thought only where that room's topic rules let it through. A check that can't
 * run holds the message (villager-reach-check.js).
 */
import { roomGate } from './audience.js';
import { waysToReach } from './reach-policy.js';
import { readRoomPresence } from './room-presence.js';
import { isBlockedAccount } from './blocklist.js';
import { checkVillagerReach, COULDNT_CHECK } from '../warmth/villager-reach-check.js';

/** What the rules need to know: who is where, and who my human blocked. */
export async function reachContext(registry, { readPresence = readRoomPresence } = {}) {
  return {
    registry,
    presence: await readPresence().catch(() => ({})),
    isBlocked: (id) => isBlockedAccount(registry, { platform: 'discord', id: String(id) }),
  };
}

/** The Discord channel a location key names, or null. Pure. */
export function channelIdOf(key) {
  return String(key ?? '').match(/^discord:(?:guild:\d+:channel|dm):(\d+)$/)?.[1] ?? null;
}

/** Who can read what I say there: the person in a DM, everyone I've seen in a room. Pure. */
export function readersOf(way, villager, registry, presence) {
  const person = villager ? [{ id: villager.id, name: villager.name }] : [];
  if (way.how === 'dm') return { participants: person };
  const seen = new Set(Object.keys(presence?.[way.location.key] ?? {}));
  const others = (registry?.villagers ?? []).filter((v) => seen.has(v.id) && v.id !== villager?.id).map((v) => ({ id: v.id, name: v.name }));
  return { location: way.location.key, participants: [...person, ...others] };
}

const placeOf = (way, name) => (way.how === 'dm' ? name : `${name} in ${way.location.label ?? way.location.key}`);
/** What relayToDiscord needs to send it that way: a room message opens with the person's name. Pure. */
export const deliveryOf = (way, name) => (way.how === 'dm'
  ? { recipientUserId: way.userId }
  : { channelId: channelIdOf(way.location.key), ...(way.userId ? { mention: { id: way.userId, name } } : {}) });

/**
 * @param {object} opts
 * @param {string} [opts.thoughtId]  the held thought this says, if it is one
 * @param {() => Promise<object>} opts.loadRegistry                                    the village list
 * @param {(m: object) => Promise<{ok: boolean, error?: string}>} opts.send              relayToDiscord
 * @param {(q: object) => Promise<object>} opts.searchRestricted
 * @param {(q: object) => Promise<{items: object[]}>} [opts.readThoughts]                the gated store read
 * @returns {Promise<{ok: true, how: string, place: string} | {ok: false, error: string}>}  never throws
 */
export async function reachPerson({ villagerId, message, thoughtId = null, loadRegistry, send, searchRestricted, readThoughts = null, readPresence, nowMs = Date.now() }) {
  let ctx;
  try { ctx = await reachContext(await loadRegistry(), readPresence ? { readPresence } : {}); }
  catch (err) { return { ok: false, error: `${COULDNT_CHECK} (${err?.message ?? err})` }; }
  const { registry, presence } = ctx;
  const villager = (registry?.villagers ?? []).find((v) => v.id === villagerId);
  const { ways, why } = waysToReach(villager, { ...ctx, nowMs });
  if (!ways.length) return { ok: false, error: why };
  const tried = [];
  for (const way of ways) {
    const place = placeOf(way, villager.name);
    try {
      const gate = roomGate(readersOf(way, villager, registry, presence), registry);
      if (thoughtId && readThoughts) {
        const seen = await readThoughts({ villagerId: villager.id, audiences: gate.visible ?? [], topicGrants: gate.topics ?? {} });
        if (!(seen?.items ?? []).some((t) => t.id === thoughtId)) { tried.push(`${place}: that one isn't for everyone who reads there`); continue; }
      }
      const clear = await checkVillagerReach({ villager, draft: message, roomAudience: gate.tag, searchRestricted });
      if (!clear.ok) { tried.push(`${place}: ${clear.error}`); continue; }
      const sent = await send({ ...deliveryOf(way, villager.name), message, record: { label: place } });
      if (sent?.ok) return { ok: true, how: way.how, place };
      tried.push(`${place}: ${sent?.error ?? 'it didn\'t go through'}`);
    } catch (err) { tried.push(`${place}: ${err?.message ?? err}`); }
  }
  return { ok: false, error: tried.join('; ') };
}

/**
 * I say something to a whole room because I want to: only a server room my
 * human set to active, with the same check for whoever reads there.
 * @returns {Promise<{ok: true, place: string} | {ok: false, error: string}>}  never throws
 */
export async function reachRoom({ location, message, registry, send, searchRestricted, readPresence }) {
  const place = location?.label ?? location?.key ?? 'there';
  if (!/^discord:guild:/.test(location?.key ?? '')) return { ok: false, error: 'that\'s a direct message, so it needs the person\'s name' };
  if (location.mode !== 'active') return { ok: false, error: `in ${place} I only speak when I'm spoken to` };
  try {
    const { presence } = await reachContext(registry, readPresence ? { readPresence } : {});
    const gate = roomGate(readersOf({ how: 'room', location }, null, registry, presence), registry);
    const clear = await checkVillagerReach({ villager: { name: place }, draft: message, roomAudience: gate.tag, searchRestricted });
    if (!clear.ok) return clear;
    const sent = await send({ channelId: channelIdOf(location.key), message, record: { label: place } });
    return sent?.ok ? { ok: true, place } : { ok: false, error: sent?.error ?? 'it didn\'t go through' };
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}
