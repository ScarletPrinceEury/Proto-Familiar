/**
 * about-whom.js — who something I keep is about, and what follows from that (0.14.182).
 *
 * When I put a memory down myself I say who it's about: my human, me, somebody from
 * the Village, somebody else, or that I'm not sure. Until now a save had no place
 * for that, so a note about a friend looked like a note about my human, and the pass
 * that opens older notes for sharing could pick it up.
 *
 * Only a memory about my human or me, not marked private, can ever be opened later.
 * Everything else stays between my human and me (`staysPrivate`). Pure.
 *
 * Who it's about goes into the memory's source, not into its subjects: a subject can
 * read what's kept about them (`!consent`), and what I write down by myself wasn't
 * written for them to read. Changing that is my human's call.
 */
import { peopleCalled, personCalled, listPeople } from '../village/names.js';

/** How sure I am who it's about when I say I'm not (the memorizer uses the same). */
export const UNSURE_WHO = 0.3;

const key = (s) => String(s ?? '').trim().replace(/^@/, '').replace(/[.!?]+$/, '').replace(/\s+/g, ' ').toLowerCase();
const ME = new Set(['me', 'myself', 'i', '{{char}}', 'the familiar']);
const WARD = new Set(['my human', '{{user}}', 'ward']);
const NOBODY = new Set(['nobody', 'no one', 'noone', 'none', 'no-one']);
const UNSURE = new Set(['unsure', 'not sure', "i'm not sure", 'unclear', 'unknown', 'not certain', '?', '']);

/** "Sam", "Sam, Rowan and me", ["Sam", "me"] → the names in it. */
function readNames(about) {
  const list = Array.isArray(about) ? about : [about];
  return list.flatMap((a) => (typeof a === 'string' ? a.split(/\s*[,;&]\s*|\s+and\s+/i) : [])).map((n) => n.trim());
}

/**
 * @returns {null | { me, ward, unsure, people: [villager], others: [name], unclear: [text] }}
 *   null when nothing was said. `others`: not in the Village. `unclear`: a name
 *   several people go by, with who they are.
 */
export function aboutWhom(about, { registry = null, userName = '', charName = '' } = {}) {
  if (about == null || (Array.isArray(about) && !about.length)) return null;
  const out = { me: false, ward: false, unsure: false, people: [], others: [], unclear: [] };
  // A name with "and" or a comma in it is one person when the Village knows it as one.
  const whole = typeof about === 'string' ? personCalled(registry, about) : null;
  for (const n of whole ? [whole.name] : readNames(about)) {
    const k = key(n);
    if (ME.has(k) || (charName && k === key(charName))) out.me = true;
    else if (WARD.has(k) || (userName && k === key(userName))) out.ward = true;
    else if (NOBODY.has(k)) continue;
    else if (UNSURE.has(k)) out.unsure = true;
    else {
      const v = personCalled(registry, n);
      const several = v ? [] : peopleCalled(registry, n);
      if (v) { if (!out.people.some((p) => p.id === v.id)) out.people.push(v); }
      else if (several.length) out.unclear.push(`${n} could be ${listPeople(several)}`);
      else out.others.push(n);
    }
  }
  if (out.unclear.length) out.unsure = true;
  return out;
}

/** Whether it may never be opened for anyone else later on. */
export const staysPrivate = (who, justUs = false) => justUs === true
  || !!(who && (who.unsure || who.people.length || who.others.length));

/** What goes with the memory: { sourceMeta?, attributionConfidence? }. */
export function aboutFields(who, justUs = false) {
  const named = [...(who?.people ?? []).map((v) => v.id), ...(who?.others ?? [])];
  const meta = {
    ...(named.length ? { about: named } : {}),
    ...(staysPrivate(who, justUs) ? { stays_private: true } : {}),
  };
  return {
    ...(Object.keys(meta).length ? { sourceMeta: meta } : {}),
    ...(who?.unsure ? { attributionConfidence: UNSURE_WHO } : {}),
  };
}

/** ", about Sam and me, just between my human and me", for the line that says it's saved. */
export function aboutWords(who, justUs = false) {
  const names = [...(who?.people ?? []).map((v) => v.name), ...(who?.others ?? []), ...(who?.ward ? ['my human'] : []), ...(who?.me ? ['me'] : [])];
  return [
    names.length ? `, about ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}` : '',
    who?.unsure ? ', not sure who it\'s about' : '',
    justUs ? ', just between my human and me' : '',
  ].join('');
}
