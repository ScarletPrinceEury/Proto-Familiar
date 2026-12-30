/**
 * names.js — what the people in my human's Village are called (0.14.181).
 *
 * An entry has one name, and any other names that person goes by (`nicknames`:
 * short forms, handles, what my human calls them). Everything that works out
 * who somebody means reads them here: relays, things I set aside for someone,
 * memories, tome notes, the [Village] cards, my trusted contacts.
 *
 * The room gate doesn't (audience.js `resolveParticipant`). It decides what
 * somebody may be told, and anyone can call themselves anything.
 */
export const MAX_NICKNAMES = 12;
const MAX_NICKNAME_CHARS = 60;

/** A name as it's compared: case, spacing and a leading @ don't matter. */
const key = (s) => String(s ?? '').normalize('NFC').trim().replace(/^@/, '').replace(/\s+/g, ' ').toLowerCase();

/** Whether two spellings are the same name. Pure. */
export const sameName = (a, b) => key(a) !== '' && key(a) === key(b);

/** Other names from a list or a comma-separated line: trimmed, once each, never the name itself. Pure. */
export function cleanNicknames(raw, name = '') {
  const list = typeof raw === 'string' ? raw.split(',') : Array.isArray(raw) ? raw : [];
  const seen = new Set([key(name)]);
  const out = [];
  for (const n of list) {
    const text = typeof n === 'string' ? n.trim().replace(/\s+/g, ' ').slice(0, MAX_NICKNAME_CHARS).trim() : '';
    if (!key(text) || seen.has(key(text))) continue;
    seen.add(key(text));
    out.push(text);
    if (out.length === MAX_NICKNAMES) break;
  }
  return out;
}

/** What they're called: their name first, then their other names. Pure. */
export function namesOf(v) {
  return [v?.name, ...(Array.isArray(v?.nicknames) ? v.nicknames : [])].map((n) => String(n ?? '').trim()).filter(Boolean);
}

/** Those, and the handles on their accounts: anything that points at them. Pure. */
export function allNamesOf(v) {
  return [...namesOf(v), ...(v?.aliases ?? []).map((a) => String(a?.handle ?? '').trim()).filter(Boolean)];
}

/** The ones worth looking for in a text: a one-letter nickname would match everywhere. Pure. */
export const namesToSpot = (v) => namesOf(v).filter((n, i) => i === 0 || n.length > 1);

/** Everything anyone in the Village is called, for a word scan. Pure. */
export const villageNames = (registry) => (registry?.villagers ?? []).flatMap(namesToSpot);

/** ", also called Moth" for a line about them, or ''. Pure. */
export const alsoCalled = (v) => { const n = namesOf(v).slice(1); return n.length ? `, also called ${n.join(', ')}` : ''; };

/** "Sam (id: v-1), Samira (id: v-2)", to say which ones a name could mean. Pure. */
export const listPeople = (people) => people.map((v) => `${v.name} (id: ${v.id})`).join(', ');

export const discordIdOf = (v) => (v?.aliases ?? []).find((a) => a?.platform === 'discord' && a.id)?.id ?? null;

/** Everyone who goes by this, or the one with this id. Pure. */
export function peopleCalled(registry, who) {
  const q = key(who);
  if (!q) return [];
  const all = registry?.villagers ?? [];
  const byId = all.filter((v) => v?.id && key(v.id) === q);
  return byId.length ? byId : all.filter((v) => allNamesOf(v).some((n) => key(n) === q));
}

/**
 * Who a name in a text is about: the only one who goes by it, else the only one
 * it's the actual name of. Null when it could be either. Pure.
 */
export function personCalled(registry, who) {
  const all = peopleCalled(registry, who);
  if (all.length < 2) return all[0] ?? null;
  const named = all.filter((v) => key(v.name) === key(who));
  return named.length === 1 ? named[0] : null;
}

/**
 * Who a message is for. When more than one person goes by the name, the only
 * one with a Discord account; when that doesn't settle it, `several` holds them
 * and nobody is picked, because a message to the wrong person can't be taken
 * back. Pure.
 * @returns {{person: ?object, several: object[]}}
 */
export function personToReach(registry, who) {
  const all = peopleCalled(registry, who);
  if (all.length < 2) return { person: all[0] ?? null, several: [] };
  const reachable = all.filter(discordIdOf);
  return reachable.length === 1 ? { person: reachable[0], several: [] } : { person: null, several: reachable.length ? reachable : all };
}

/** Which of their names somebody else goes by too: [{ name, other }]. Pure. */
export function sharedNames(registry, v) {
  return namesOf(v).flatMap((name) => peopleCalled(registry, name).filter((o) => o.id !== v.id).map((other) => ({ name, other })));
}
