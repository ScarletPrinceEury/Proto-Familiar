/**
 * reach-policy.js — how I write to someone first, when nobody asked me to
 * (0.14.172, ward decision).
 *
 *   warm      a direct message; a room we share when they can't get one (some
 *             of my friends are bots)
 *   neutral   only in a room we share: a DM out of nowhere can feel like a lot
 *   anyone else (they don't know about me, or don't want an AI): not at all
 *
 * A room counts for that only when my human set it to "active": the others are
 * places where I speak when I'm spoken to. What I hold for someone there still
 * comes up when they talk to me (held-thoughts.js).
 *
 * This is about my own initiative. When my human asks me to pass something on,
 * or someone writes to me, it doesn't apply.
 */
import { roomsWith } from './room-presence.js';

export const discordIdOf = (v) => (v?.aliases ?? []).find((a) => a?.platform === 'discord' && a.id)?.id ?? null;
const relationOf = (v) => v?.relationToFamiliar || 'unaware';   // nothing chosen reads the same in the Village editor
const REACHABLE = new Set(['warm', 'neutral']);

/** A person by id, name or handle. Pure. */
export function findVillager(registry, who) {
  const q = String(who ?? '').trim().toLowerCase();
  if (!q) return null;
  const all = registry?.villagers ?? [];
  return all.find((v) => v.id?.toLowerCase() === q)
    ?? all.find((v) => v.name?.toLowerCase() === q || (v.aliases ?? []).some((a) => (a.handle ?? '').toLowerCase() === q))
    ?? null;
}

/**
 * @returns {{ways: Array<{how: 'dm', userId: string} | {how: 'room', location: object, userId: ?string}>, why: ?string}}
 *   the ways in the order to try them, or none and why. Pure.
 */
export function waysToReach(villager, { registry, presence = {}, nowMs = Date.now(), isBlocked = () => false } = {}) {
  const name = villager?.name ?? 'them';
  const userId = discordIdOf(villager);
  if (!villager?.id) return { ways: [], why: 'I don\'t know who that is' };
  if (userId && isBlocked(userId)) return { ways: [], why: `${name} is blocked` };
  const relation = relationOf(villager);
  if (!REACHABLE.has(relation)) {
    return { ways: [], why: relation === 'unaware' ? `${name} doesn't know about me` : `${name} would rather not hear from an AI out of nowhere` };
  }
  const shared = roomsWith(villager.id, presence, registry, nowMs);
  const rooms = shared.filter((l) => l.mode === 'active').map((location) => ({ how: 'room', location, userId }));
  const ways = relation === 'warm' && userId ? [{ how: 'dm', userId }, ...rooms] : rooms;
  if (ways.length) return { ways, why: null };
  return { ways, why: shared.length ? `in the rooms ${name} and I share, I only speak when I'm spoken to` : `there's no room ${name} and I have both been in lately` };
}

/**
 * Everyone a thought of mine can be for: I could write to them, or we share a
 * room where it can come up. Pure.
 */
export function peopleICanReach(registry, opts = {}) {
  return (registry?.villagers ?? []).filter((v) => {
    const userId = discordIdOf(v);
    if (!v?.id || !REACHABLE.has(relationOf(v)) || (userId && opts.isBlocked?.(userId))) return false;
    return (relationOf(v) === 'warm' && !!userId) || roomsWith(v.id, opts.presence, registry, opts.nowMs).length > 0;
  });
}

const LEADS = /^(?:i\s+)?(?:want to\s+)?(?:ask|tell|send|show|offer|share (?:it )?with|check with|write(?: to)?)\s+(?:my\s+)?/i;
/**
 * Who a thought is for when its own words say so ("Ask Sam whether…") and no
 * recipient was given. One clear match or null; a name further in is about
 * someone, not for them. Pure.
 */
export function personNamedIn(summary, people) {
  const text = String(summary ?? '').trim();
  const rest = text.replace(LEADS, '');
  if (rest === text) return null;
  const hits = (Array.isArray(people) ? people : []).filter((v) => {
    const n = String(v?.name ?? '').trim();
    return n.length > 1 && new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu').test(rest);
  });
  return hits.length === 1 ? hits[0] : null;
}
