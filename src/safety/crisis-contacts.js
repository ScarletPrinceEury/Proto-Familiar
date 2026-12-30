/**
 * crisis-contacts.js — the people I may reach in a crisis (0.14.185, ward-signed):
 * which one a name means, and how a message gets to somebody from the Village.
 *
 * The list is `settings.trustedContacts`. An entry is somebody my human picked
 * from the Village (`villagerId`: my message goes out as a Discord DM), or a name
 * with a webhook. Only the list counts: a circle in the Village adds nobody to it.
 *
 * Each entry has one name. I often know them by another, and a message that was
 * meant for "Moth" must not get lost because the list says "Robin". So the name
 * on the list goes first, as always, and only when nobody has it do the names in
 * the Village count.
 *
 * This finds someone who is already on the list. It never adds anyone, and it
 * doesn't decide when I reach out. When a name could mean two people on the list,
 * it picks nobody and says who they are.
 */
import { discordIdOf, peopleCalled, personCalled, sameName } from '../village/names.js';

const named = (contacts) => (Array.isArray(contacts) ? contacts : []).filter((c) => c?.name);
// Somebody can be on the list twice, with an old webhook and picked from the
// Village. The pick goes first.
const picksFirst = (contacts) => named(contacts).sort((a, b) => !!b.villagerId - !!a.villagerId);

/**
 * Who a contact is in the Village: the entry my human picked, and only that one,
 * else the one person with the contact's name. Pure.
 */
export const villagerOf = (contact, registry) => (contact?.villagerId
  ? (registry?.villagers ?? []).find((v) => v.id === contact.villagerId) ?? null
  : personCalled(registry, contact?.name));

// People change their names. A picked contact goes by the one the Village has now.
const nameNow = (contact, registry) => (contact?.villagerId
  ? { ...contact, name: villagerOf(contact, registry)?.name ?? contact.name }
  : contact);

async function readVillage(loadRegistry) {
  try { return (await loadRegistry?.()) ?? null; }
  catch (err) {
    console.warn('[crisis-contacts] the Village can\'t be read, so only the names on the list count:', err?.message ?? err);
    return null;
  }
}

/** The list, each picked person by the name they have now. */
export async function contactsNow(contacts, loadRegistry = null) {
  const list = named(contacts);
  if (!list.some((c) => c.villagerId)) return list;
  const registry = await readVillage(loadRegistry);
  return list.map((c) => nameNow(c, registry));
}

/**
 * @param {object[]} contacts  settings.trustedContacts
 * @param {string} who         the name I used
 * @param {?object} registry   the Village, or null when it can't be read
 * @returns {{contact: ?object, several: object[]}} Pure.
 */
export function contactCalled(contacts, who, registry = null) {
  const list = picksFirst(contacts);
  const samePerson = (a, b) => {
    const person = villagerOf(a, registry);
    return sameName(a.name, b.name) || (!!person && person === villagerOf(b, registry));
  };
  const only = (found) => {
    const people = found.filter((c, i) => found.findIndex((d) => samePerson(d, c)) === i);
    return people.length === 1 ? { contact: people[0], several: [] } : { contact: null, several: people };
  };
  const spelled = list.filter((c) => sameName(c.name, who));
  if (spelled.length) return only(spelled);
  const meant = new Set(peopleCalled(registry, who).map((v) => v.id));
  return only(list.filter((c) => meant.has(villagerOf(c, registry)?.id)));
}

/**
 * The same, reading the Village only when it's needed: the name isn't on the list
 * as it's written there, or they were picked from it. If the Village can't be
 * read, the list still works.
 */
export async function findCrisisContact(contacts, who, loadRegistry = null) {
  const exact = picksFirst(contacts).find((c) => c.name === who);
  if (exact && !exact.villagerId) return { contact: exact, several: [] };
  const registry = await readVillage(loadRegistry);
  const { contact, several } = exact ? { contact: exact, several: [] } : contactCalled(contacts, who, registry);
  return { contact: contact && nameNow(contact, registry), several: several.map((c) => nameNow(c, registry)) };
}

/**
 * A message to a contact my human picked from the Village, as a DM from my bot.
 * It's kept in my conversation with them, so I know what I said when they answer.
 * `send` is relayToDiscord. Never throws.
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function dmContact(contact, message, { loadRegistry, send } = {}) {
  try {
    if (!send) return { ok: false, error: 'Discord isn\'t running' };
    const registry = await loadRegistry?.();
    const person = villagerOf(contact, registry);
    if (!person) return { ok: false, error: `${contact.name} isn't in the Village any more` };
    const recipientUserId = discordIdOf(person);
    if (!recipientUserId) return { ok: false, error: `${person.name} has no Discord account in the Village` };
    return await send({ recipientUserId, message, registry, record: { label: person.name } });
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Why nobody was reached, and which names work. Pure. */
export function noSuchContact(who, contacts, several = []) {
  if (several.length) return `"${who}" could be ${several.map((c) => c.name).join(' or ')}. Nothing was sent. The name on the list settles it.`;
  const names = named(contacts).map((c) => c.name);
  return names.length
    ? `"${who}" isn't one of the trusted contacts. They are: ${names.join(', ')}. Nothing was sent.`
    : 'No trusted contacts are set up, so nothing was sent.';
}
