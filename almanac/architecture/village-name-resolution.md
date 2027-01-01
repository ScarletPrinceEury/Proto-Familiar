---
title: "Village name resolution: nicknames, duplicates, and relay bounces"
topics: [architecture, village]
sources:
  - id: names-js
    type: file
    path: src/village/names.js
  - id: relay-log-js
    type: file
    path: src/village/relay-log.js
  - id: cerebellum-js
    type: file
    path: cerebellum.js
    note: "village_upsert (also_called/no_longer_called) and relay_message executors"
  - id: village-js
    type: file
    path: src/village/village.js
    note: "nicknamesField, MAX_NICKNAMES-capped nickname storage"
  - id: crisis-contacts-js
    type: file
    path: src/safety/crisis-contacts.js
---

# Village name resolution: nicknames, duplicates, and relay bounces

`src/village/names.js` (0.14.181) is the one module everything that has to work out who a name
means reads from: `relay_message`, held thoughts (`note_to_tell_villager`), memory subject
resolution, the `[Village]` presence cards, Tome keyword mentions, and the Familiar's trusted
contact lookup [@names-js]. Before this module existed, a Village entry could only be addressed
by its one recorded `name`; a message to somebody's nickname — what the ward actually calls them
day to day — either missed the entry entirely or, worse, landed on an unrelated second entry that
happened to carry that word as its literal name, coming back as "doesn't know about me" as if the
person had refused contact. Nothing was logged when this happened, so a message that silently
failed to send looked, from the ward's side, exactly like one that had gone out.

## Nicknames are part of the entry, not a separate lookup table

A Village entry's `nicknames` field (`also_called` / `no_longer_called` on `village_upsert`,
capped at `MAX_NICKNAMES` (12) entries of 60 characters each) holds every other name the person
goes by — short forms, handles, what the ward calls them [@names-js] [@village-js]. `namesOf(v)`
returns the entry's own name first, then its nicknames; `allNamesOf(v)` adds the handles on the
person's linked accounts (Discord, etc.) on top, so "anything that points at them" is one list
rather than several fields a caller has to remember to check separately [@names-js].

Matching a spelled name against an entry (`key()`) folds case, leading `@`, and internal
whitespace so "Robin", "robin", and "@Robin" all mean the same search term [@names-js]. A
one-character nickname is excluded from text scans (`namesToSpot`) for the same reason Village
presence detection excludes short names from its own mention scan (see [Village presence
block](village-presence)'s "present/mentioned" signals) — a token that short collides with
ordinary words too often to be useful as a name match.

## Resolving a name that could mean more than one entry

`peopleCalled(registry, who)` finds everyone who answers to a spelled name: first by exact id
match, then — if nothing matched an id — by any name in `allNamesOf` across every entry
[@names-js]. Two entries can legitimately share a name (two people nicknamed "Robin"), and the
module resolves the ambiguity differently depending on what the caller is doing with the result:

- **`personCalled(registry, who)`** — used for passive identification (attributing a mention, not
  sending anything) — returns the single match when there is exactly one, and returns a match only
  when exactly one of the ambiguous entries has that as its actual recorded `name` (not merely a
  nickname); otherwise it returns nothing rather than guessing [@names-js].
- **`personToReach(registry, who)`** — used for an actual send — breaks a tie by reachability:
  when more than one entry answers to the name, only the ones with a Discord account on file are
  candidates, and if exactly one of those remains, that one is picked. If the tie still cannot be
  broken, nobody is picked at all; the caller gets the list of who it could have meant (`several`)
  instead of a guess, because a message sent to the wrong person cannot be taken back [@names-js].

`village_upsert` itself uses `peopleCalled` to block a second entry for a name someone already
goes by — registering "Robin" again when an entry named or nicknamed "Robin" already exists is
refused outright, naming the existing entry's id, rather than quietly creating a second "Robin"
that a later message could land on by accident [@cerebellum-js]. The same tool also surfaces a
matching warning the other way: adding a nickname to one entry that another entry already answers
to (`sharedNames`) is reported back to the Familiar immediately, rather than staying a silent
collision until a relay bounces off it later [@names-js] [@cerebellum-js].

## Relays that didn't go out now leave a trace

Before 0.14.181, `logs/relays.jsonl` recorded only messages that actually sent, through
`discord-gateway.js`'s own delivery path. A `relay_message` call that failed — ambiguous name, no
Discord account on the matched entry, nothing in the Village by that name at all, a stance-gate
refusal, or a tripwire hold — returned a spoken explanation to the Familiar but wrote nothing to
disk, so there was no record a send had even been attempted once the turn ended [@relay-log-js].
`appendRelayLine` now accepts an unsent line the same shape as a sent one, `sent: false` plus the
reason, so every attempt — not just every delivery — has a trace in the log
[@relay-log-js] [@cerebellum-js]. A held relay that the ward later releases is recorded as sent at
release time, in the recipient's own conversation, not only in the original attempt's line
[@cerebellum-js].

A thought held for somebody with no Discord account on file (`note_to_tell_villager`) says
explicitly that it is waiting for one, rather than reporting the same failure a name-resolution
miss would [@cerebellum-js].

## What this module deliberately does not decide

`names.js`'s own header states the boundary: resolving who a spelled name refers to is a
Village-registry lookup, not a permission check, and it is never the thing that decides what a
session may be told [@names-js]. The audience/room gate (`audience.js`'s `resolveParticipant`,
covered in [Content-based memory gating](content-gating)) runs on a completely separate
identification path — a Discord account id the classifier already resolved, never a self-reported
name — specifically so that a stranger cannot earn a trust circle by calling themselves by a
villager's nickname. Trusted-contact matching (`src/safety/crisis-contacts.js`, see [Safety
spine](safety-spine)) reuses `names.js` for exactly this reason in the opposite direction: a
contact already on the ward's trusted-contact list is found by any name they go by, but a name is
never enough, on its own, to add someone to that list or to any room's trust tier in the first
place [@crisis-contacts-js].

## Related

- [Village presence block](village-presence) — a different reader of the same registry's
  identity facts, whose own mention-scan excludes short names for the same collision reason this
  page's `namesToSpot` does.
- [First contact with anyone but the ward follows their relationship stance](../decisions/first-contact-follows-relationship-stance) —
  the stance gate `relay_message` and the warm reach-out loop check once a person has actually
  been resolved by this module; the `NO_ACCOUNT` wording fix recorded there is a sibling 0.14.181
  fix to the resolution gap this page describes.
- [Content-based memory gating](content-gating) — the audience/topic gate that this module is
  deliberately not part of, to keep "who does a name mean" separate from "what may this room be
  told."
