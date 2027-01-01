---
title: "First contact with anyone but the ward follows their relationship stance"
topics: [decisions, village, autonomous-loops]
sources:
  - id: reach-policy-js
    type: file
    path: src/village/reach-policy.js
  - id: reach-person-js
    type: file
    path: src/village/reach-person.js
  - id: cerebellum-js
    type: file
    path: cerebellum.js
  - id: server-js
    type: file
    path: server.js
---

# First contact with anyone but the ward follows their relationship stance

**Status: decided, implemented (0.14.172-alpha, ward decision).** When the Familiar wants to say
something to a person other than the ward on its own initiative — nobody asked it to, and nobody
in the Village wrote to it first — how it may reach them, and whether it may at all, is governed
entirely by that person's recorded relationship stance, never by the Familiar's own judgment call
in the moment. A later fix in the same release closed a gap where one of the two outbound paths
that should obey this rule was not actually checking it.

## Context

Before this decision, the Familiar had two separate, inconsistent ways to write to someone other
than the ward without being asked: a warm reach-out loop's `deliverVillagerReach` function, which
only ever sent to a villager's Discord DM, and the `relay_message` tool, which could address a
named location directly with no check at all on whether posting there unprompted was appropriate
for that place or that person. Neither path considered the one piece of information that should
decide the question: what the ward has recorded about the relationship on that person's own
Village entry.

## Decision

`waysToReach(villager, ...)` in `src/village/reach-policy.js` is the one pure function every
unprompted outbound message — the warm reach-out loop's, and a `relay_message` of the Familiar's
own from a quiet moment or a project sitting — now goes through [@reach-policy-js]:

- **`warm`** gets a direct message, falling back to a shared Discord room only when no DM channel
  exists at all (named in the module's own comment as covering "some of my friends are bots").
- **`neutral`** gets a room only: a DM out of nowhere can feel intrusive from someone who is not
  yet a close relation, so the Familiar may only speak into a room the two of them already share.
- **Anyone else** — a stranger, or someone whose Village entry marks them as not wanting contact
  from an AI, or simply unfilled-in (`relationToFamiliar` defaulting to `'unaware'`) — gets
  nothing. The Familiar does not write to them first, full stop.

A shared room only counts toward this at all when the ward has set it to `active` — the rest are
places where the Familiar only speaks when spoken to. A thought the Familiar is holding for
someone in a room that does not qualify is not lost; it still surfaces the moment that person
actually talks to the Familiar there, through the separate held-thoughts mechanism Stage 3 of
[Villager proactive context](../architecture/villager-proactive-context) describes.

`src/village/reach-person.js`'s `reachPerson()` and `reachRoom()` are the two I/O functions that
walk `waysToReach`'s ordered list and actually send: before each attempt, the draft is checked
against what is stored as restricted for that room (`checkVillagerReach`, see [Villager proactive
context](../architecture/villager-proactive-context)'s Stage 1 section), and a check that cannot
run holds the message rather than guessing [@reach-person-js]. This is deliberately one shared
path for every kind of unprompted message to a third party — the warm reach-out loop's
`deliverVillagerReach` and `relay_message`'s own-idea branch both call into it — rather than two
places that could each enforce the stance rule slightly differently.

This rule applies only to the Familiar's own initiative. When the ward asks the Familiar to pass
something on, or when someone writes to the Familiar first, `reach-policy.js` is not consulted —
the stance gate exists specifically for first contact, not for replying.

## Consequences

The ward always sees a copy of what went out this way: `deliverVillagerReach` in `server.js`
mirrors every successful send to the ward's own outbox with a `relay` entry, naming who it went
to and what it said, so there is no covert outbound contact the ward cannot see after the fact
[@server-js].

**`relay_message` to a whole room had to be brought under the same rule separately (0.14.172).**
`waysToReach` governs messages addressed to a *person*; a message addressed to a *location* — a
Discord room, not a name — went through a different branch of `relay_message`'s executor that did
not check the room's `active` mode at all, so the Familiar could post into a room it would
otherwise only speak in when spoken to, on its own idea, with no gate [@cerebellum-js]. `reachRoom()`
closes this: a room-addressed, own-idea relay must name a real Discord guild room (not a DM key,
which needs a person's name instead) and that room's `mode` must be `'active'`, checked the same
way a person-addressed message's shared rooms are [@reach-person-js].

**A confusing wording bug (0.14.181).** `relationOf()` reads an empty `relationToFamiliar` field as
`'unaware'` — the same value a filled-in "they don't know about me" would produce. A Village entry
nobody had actually filled in therefore read, in the refusal message, as that person having
specifically turned the Familiar down, rather than as the field simply never having been set. The
fix is a dedicated refusal wording for the no-Discord-account case (`NO_ACCOUNT`) so an unfilled
entry and an actual "doesn't know about me" choice no longer produce the same sentence
[@reach-policy-js].

**Widening who is reachable, or how, needs the ward.** `REACHABLE` names exactly `warm` and
`neutral` as stances that permit any unprompted contact at all; adding a third stance, loosening
the DM-vs-room split, or changing what makes a room count are all changes to the Village-trust
boundary this decision defines, not an ordinary code change.

## Related

- [Village name resolution](../architecture/village-name-resolution) — the nickname-aware lookup
  (`src/village/names.js`) that resolves *who* `to` means before `waysToReach` ever runs, the
  duplicate-name tie-break rule, and the 0.14.181 fix that makes a `relay_message` failure leave
  a trace in `logs/relays.jsonl` instead of vanishing once the turn ends.
- [Villager proactive context](../architecture/villager-proactive-context) — the villager-tell
  mechanism a thought rides when no qualifying way to reach someone exists yet, and the Pillar D
  content check `reachPerson`/`reachRoom` call before every send.
- [Outgoing tripwire](../architecture/outgoing-tripwire) — the privacy-pattern scan that still runs
  on anything `relay_message` sends, independent of whether the stance gate above allows the send.
- [Autonomous loops](../architecture/autonomous-loops) — the warm reach-out loop this decision's
  stance gate now governs for every villager-directed knock, not only the ward's own.
- [Unruh](../architecture/unruh) — where an intention that turns out to be really for someone else
  can move over to a villager tell, carrying a trace of where it went
  (`outcome: 'moved'`, `went_into`).
