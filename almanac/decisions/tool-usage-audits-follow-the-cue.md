---
title: "Tool Usage Audits Follow the Cue, Not the Tally"
topics: [decisions, unruh]
sources:
  - id: predictions-js
    type: file
    path: src/schedule/predictions.js
  - id: stewardship-js
    type: file
    path: src/schedule/stewardship.js
  - id: gcal-attribution-js
    type: file
    path: src/gcal/gcal-attribution.js
  - id: surface-context-js
    type: file
    path: src/pondering/surface-context.js
  - id: unruh-schedule-py
    type: file
    path: unruh/src/unruh/schedule.py
  - id: server-js
    type: file
    path: server.js
---

# Tool Usage Audits Follow the Cue, Not the Tally

**Status: decided.** A usage table built only from chat-turn counts can call a genuinely-useful
capability "never used" and be wrong about why: the more common cause is that the app itself never
let the cue reach the Familiar, not that the capability went unwanted. Before a tool is shortened,
removed, or deprioritized on the strength of a low-usage reading, its full path from the store to
the prompt gets traced on every surface that could reach it, not just the one the tally counted.

## Context

The 0.14.199 forecast-grading pass set out to fix one specific symptom — new consequence-link
forecasts no longer reaching the chat — and, while tracing it, found three unrelated capabilities
in the same state: present in the data layer, invisible to the Familiar, and easy to mistake for
disinterest.

- The temporal briefing asked Unruh's `get_window` for a window with `limit=50`, and that limit
  capped the *links* as well as the nodes, in no particular order. Past fifty links, a new
  forecast simply never reached the chat, while the database looked entirely normal
  [@unruh-schedule-py] [@predictions-js].
- A requirement-checklist template (`tag`/`prerequisites`) was only ever mentioned by the
  event-adding tool at creation time. Anything synced from Google Calendar afterward, or tagged
  with an obstacle later, was never checked against a checklist at all — not because nobody wanted
  checklists, but because nothing else in the codebase ever asked [@stewardship-js].
- `ownerlessCalendars()` existed as a working, tested selector with nothing calling it from a live
  path: a synced calendar with no attributed owner was never surfaced to the ward to ask about,
  so the data simply sat there unclaimed indefinitely [@gcal-attribution-js] [@server-js].

A fourth case from the same general audit is a plain path bug rather than a missing caller:
`docs/consequence-priors.md`'s reader in `surface-context.js` stopped resolving the file once the
reader module moved into `src/`, so the background note on what a lapse usually costs silently
returned nothing for however long the move had already gone unnoticed [@surface-context-js].

A usage count taken only from live chat turns also misses real use on other surfaces: some tools
flagged as idle are read or written from noticing's or reflection's own deliberations, which do
not log the way a live chat reply does.

## Decision

Before a tool's low usage is treated as evidence it is unwanted, trace the capability end to end:
every surface it could appear on (live chat, noticing, reflection, a background loop), whether the
underlying data is actually read, whether that read is actually surfaced into a prompt a model
sees, and whether the file or path the surfacing code depends on is still the one in use after
any later move. "Never used" is a question about what reaches the Familiar, not a verdict on
whether the Familiar wants it — and the cheap place to look first is the wiring between the store
and the prompt, not the feature itself.

## Consequences

- An apparently-idle tool gets a path trace before it is cut, not just a tally.
- Fixing the cue — a window cap that also limits links, a selector nothing calls, a path broken by
  a file move — is the right fix far more often than removing the capability that looked unused.
- This does not override an existing ward-signed limit. [Noticing](../architecture/noticing)'s own
  schedule-window read stayed capped at its old limit in the same release that widened the ward's
  own turns, the reflection window, and the schedule map (described in [Unruh](../architecture/unruh))
  to every link, because widening what a background loop that can act on its own sees is a
  different, safety-adjacent decision from widening a display-only read, governed by
  [Limits on what the Familiar sees need the ward's sign-off](context-limits-need-ward-sign-off).

## Related

- [Unruh](../architecture/unruh) — the 0.14.199 forecast-grading release this decision is the
  worked example of, including the checklist and calendar-owner gaps described above.
- [Noticing](../architecture/noticing) — the loop whose link cap stayed capped on purpose, not
  because this audit overlooked it.
- [Limits on what the Familiar sees need the ward's sign-off](context-limits-need-ward-sign-off) —
  the neighboring decision about who gets to decide a cap's size, once a cue problem and a size
  problem are told apart.
