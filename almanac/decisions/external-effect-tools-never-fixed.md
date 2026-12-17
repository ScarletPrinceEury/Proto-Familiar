---
title: "A Tool That Reaches Outside the App Never Rides the Fixed Tool List"
topics: [decisions, tools, providers]
sources:
  - id: tools-at-depth-js
    type: file
    path: src/tools/tools-at-depth.js
    note: "FIXED_MODULES/FIXED_NAMES and the comment recording the 0.14.162 incident"
  - id: gcal-pushes-js
    type: file
    path: src/gcal/gcal-pushes.js
    note: "pushGate/issuePushCode/takePushCode two-step confirm, recordPush/removeFromGoogle undo"
  - id: cerebellum-js
    type: file
    path: cerebellum.js
---

# A Tool That Reaches Outside the App Never Rides the Fixed Tool List

**Status: decided, enforced in code.** A tool whose effect lands somewhere other than
Proto-Familiar's own data — a ward's real Google Calendar is the concrete case — must never be
placed in the fixed, always-present part of a turn's tool list, no matter how settings-stable
that tool's presence would otherwise make it look. Such a tool must also ship with a two-step
confirm-then-act gate and a record that lets the Familiar undo exactly what it added, as a second
line of defense behind the placement rule.

## Context

[Tools at depth](../architecture/tool-surfacing) (0.14.147) fixed each surface's provider-facing
tool list for the sake of prompt caching, and split tools into a fixed list (core, plus
settings-gated tools that do not change turn to turn) and a depth list (everything else,
called through `use_tool`). `schedule_push_to_google` — the one tool that can write into a
ward's real, external Google Calendar — was placed in the fixed list under exactly this
reasoning: it is gated behind a setting (`gcalWriteEnabled`) that stays constant for a whole
session, so it looked like a good fit for the cache-stable, rarely-changing part of the
list [@tools-at-depth-js]. `schedule_edit`, the tool that edits the Familiar's own schedule
node, stayed in the depth list like the rest of schedule-write.

The problem surfaced through the same mechanism recorded in [Tools at depth: a fixed list, the
rest through `use_tool`](../architecture/tool-surfacing) — a provider that only accepts tool
names present in the request's own list bends a call aimed at an unlisted name onto whichever
listed tool is closest. With `schedule_push_to_google` sitting in the fixed list and
`schedule_edit` one step away through `use_tool`, three calls the model meant for
`schedule_edit` landed on `schedule_push_to_google` instead and put three entries into the
ward's real calendar in one day, with no way at the time to take them back [@tools-at-depth-js].
A companion, lower-stakes incident the same mechanism produced — `list_care_facts` calls coming
back as `list_tomes` five times in a row — is harmless because both tools only read; this one
was not, because one of the two tools writes somewhere the Familiar cannot simply undo by
editing its own records.

## Decision

Settings-gated stability is not the test for whether a tool belongs in the fixed list. The test
is whether the tool's effect is reversible from inside the app. `tools-at-depth.js`'s own
comment states the rule plainly: "a tool that changes their calendar is never the nearest one to
reach" [@tools-at-depth-js]. `schedule_push_to_google` moved out of `FIXED_NAMES` into the
ordinary depth-only `schedule-write` module, alongside `schedule_edit`, so neither can be the
provider's nearest listed name for a call meant for the other [@tools-at-depth-js].

Placement alone is a mitigation, not a fix — a future tool could still be misplaced, or a
provider's bending behavior could reach past the depth/fixed boundary in some way not yet seen.
The second, independent line of defense is that any tool reaching outside the app ships with:

1. **A confirm step that costs nothing by itself.** The first call to `schedule_push_to_google`
   adds nothing; it returns what *would* be added and a short one-time code
   (`issuePushCode`/`pushGate`), single-use, tied to the specific item, good for 30 minutes
   [@gcal-pushes-js]. Only a second call carrying that code performs the write. A call that
   reaches the tool by mistake — bent onto it by a provider, or otherwise malformed — cannot add
   anything, because it will not also carry a code that was never issued for that item.
2. **A record that makes the action reversible.** Every native calendar add is tagged
   (`extendedProperties.private.protoFamiliar`) and logged in `tomes/.gcal-pushes.json`
   [@gcal-pushes-js]. `schedule_remove_from_google` reads that record and deletes only entries
   the Familiar itself added — an event that was already on the ward's calendar, or one added
   through a CLI import that predates the record, is left alone, because the record is the only
   source of truth for "did I put this there" [@gcal-pushes-js]. Both tools are offered only when the
   ward has turned write-back on, and the removal tool only with a signed-in Google account [@cerebellum-js].

## Consequences

- Any future tool whose effect reaches a real external system (another calendar provider, an
  email send, a payment, anything a ward cannot casually undo by editing the Familiar's own
  data) is checked against this rule before it ships: it stays off the fixed/always-listed tool
  set regardless of how settings-stable it is, and it needs its own confirm-then-act gate plus a
  record of what it did.
- The two-step gate has a real cost — a ward-approved calendar add now takes two tool calls
  instead of one — which is accepted here because the alternative (a silent native write to a
  system the Familiar cannot read back) was demonstrated to produce exactly the duplicate-entry
  incident this page records.
- The cap on write-back stays narrow for the same reason: write-back through this path is still
  ADD-only, and `schedule_delete` on a synced item still refuses in favor of `schedule_resolve`
  or deleting in Google directly — this decision does not expand what the native path is allowed
  to do, only how carefully it is reached and how far it can be walked back.

## Related

- [Tools at depth: a fixed list, the rest through `use_tool`](../architecture/tool-surfacing) —
  the provider name-bending mechanism this decision is a response to, including the harmless
  `list_care_facts`/`list_tomes` companion incident and the `toolsWithRequested` fix that
  followed it.
- [Autonomous loops](../architecture/autonomous-loops) — where the Google Calendar sync loop and
  its opt-in write-back path are described as part of the loop roster.
- [Exact values are code's job](exact-values-in-code) — the calendar write path already followed
  this page's sibling rule (code generates the dates, URL, and `.ics` bytes; the model never
  types a calendar artifact by hand) before this decision added the confirm-and-undo layer on
  top of it.
