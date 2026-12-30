/**
 * others-business.js — may a note that says something about somebody else be
 * opened for sharing, and to whom? (0.14.183)
 *
 * A name in a note is no reason to keep it shut: that Sam came over for tea is
 * harmless, and a Familiar that locks every note with a friend in it can't
 * remember its friends in the rooms where it meets them. What counts is whether
 * the note tells somebody's own business. I judge that. What the person said
 * about themselves in the Village editor goes first, though, and code reads it:
 *
 *   - Memory consent "Never" for that kind of thing → it stays with my human and me.
 *   - Disclosure for that kind → it goes to exactly that circle, or stays with us.
 *   - Neither → my judgment. Their own business, or no clear answer → it stays.
 *
 * "Ask" and "Free" are about whether I may remember something, so they don't
 * decide who hears it. Pure.
 */
import { aboutWhom } from '../memory/about-whom.js';
import { deriveMemoryAudience, mostRestrictiveAudience, AUDIENCE_TAG_WARD_OPEN, AUDIENCE_TAG_WARD_PRIVATE } from './audience.js';
import { REMEMBER_CATEGORIES } from './village.js';
import { namesToSpot } from './names.js';
import { mentionedPerson } from '../tomes/tome-tags.js';

/** What my `others` list came back as: [{ who, kind|null, theirs }]. Only a plain false counts as harmless. */
export function readOthers(raw) {
  return (Array.isArray(raw) ? raw : []).filter((o) => o && typeof o === 'object' && String(o.who ?? '').trim()).map((o) => ({
    who: String(o.who).trim(),
    kind: REMEMBER_CATEGORIES.includes(o.kind) ? o.kind : null,
    theirs: o.private !== false,
  }));
}

/** Where one thing about one person from the Village may go. */
function forPerson(villager, { kind, theirs }, registry) {
  // No kind given → everything they've said counts.
  const kinds = kind ? [kind] : REMEMBER_CATEGORIES;
  if (kinds.some((k) => villager.remember?.[k] === false)) return AUDIENCE_TAG_WARD_PRIVATE;
  const said = kinds.filter((k) => villager.disclosure?.[k]);
  if (said.length) {
    return mostRestrictiveAudience(said.map((k) => deriveMemoryAudience({ category: k, subjects: [villager], registry })), registry);
  }
  return theirs ? AUDIENCE_TAG_WARD_PRIVATE : AUDIENCE_TAG_WARD_OPEN;
}

/**
 * Who may hear a note I'd open.
 * @param {Array} others    from readOthers
 * @param {string[]} about  who the note was saved as being about (ids or names).
 *   Somebody from the Village in there whom `others` leaves out counts as not answered.
 * @returns {string} 'ward-content-gated', 'ward-private', or a circle's id
 */
export function audienceForOthers(others, { about = [], registry = null, userName = '', charName = '' } = {}) {
  const look = (who) => aboutWhom([who], { registry, userName, charName });
  const seen = new Set();
  const places = [];
  for (const o of others) {
    const w = look(o.who);
    for (const v of w.people) { seen.add(v.id); places.push(forPerson(v, o, registry)); }
    // Not in the Village, or a name several people go by: nothing to look up.
    if ((w.others.length || w.unsure) && o.theirs) places.push(AUDIENCE_TAG_WARD_PRIVATE);
  }
  for (const v of about.flatMap((who) => look(who).people)) {
    if (!seen.has(v.id)) places.push(forPerson(v, { kind: null, theirs: true }, registry));
  }
  // 'ward-private' is the narrowest there is, so it wins here.
  const circles = places.filter((p) => p !== AUDIENCE_TAG_WARD_OPEN);
  return circles.length ? mostRestrictiveAudience(circles, registry) : AUDIENCE_TAG_WARD_OPEN;
}

/** "Sam (never: health_info), Rowan": who from the Village a note names, and what they said no to. */
export function peopleInNote(text, registry) {
  return (registry?.villagers ?? [])
    .filter((v) => mentionedPerson(text, namesToSpot(v).filter((n) => n.length > 2)))
    .map((v) => {
      const never = REMEMBER_CATEGORIES.filter((k) => v.remember?.[k] === false || v.disclosure?.[k] === AUDIENCE_TAG_WARD_PRIVATE);
      return never.length ? `${v.name} (never: ${never.join(', ')})` : v.name;
    }).join(', ');
}
