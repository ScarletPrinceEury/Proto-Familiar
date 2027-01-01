---
title: Unruh
topics: [architecture, unruh]
sources:
  - id: claude-md
    type: file
    path: CLAUDE.md
  - id: architecture-doc
    type: file
    path: docs/architecture.md
  - id: unruh-design
    type: file
    path: docs/unruh-design.md
  - id: phylactery-design
    type: file
    path: docs/phylactery-design.md
  - id: naming-conversation
    type: conversation
    path: /root/.claude/uploads/9d416675-4103-58c0-a09c-13cae19d1269/6ad1c817-Naming_a_new_entitycore_module.txt
    note: "Founding conversation that named Thalamus and, in its second half, designed 'temporal-core' — the direct design precursor to Unruh — including the reasoning against a cronjob/heartbeat checklist model."
  - id: temporal-core-design
    type: conversation
    path: /root/.claude/uploads/9d416675-4103-58c0-a09c-13cae19d1269/524975aa-temporalcoredesign_1.md
    note: "Standalone temporal-core design document produced from the same conversation, predating Unruh's in-tree implementation."
  - id: fable-review-conversation
    type: conversation
    path: /root/.claude/uploads/9d416675-4103-58c0-a09c-13cae19d1269/2acdb806-Welcome_to_Claude.txt
    note: "Later review conversation with Claude Fable 5 in which the maintainer articulated two framings for Unruh's schedule and threat mechanics that are not yet reflected in code or docs/unruh-design.md."
  - id: reminders-loop-js
    type: file
    path: src/schedule/reminders-loop.js
  - id: temporal-format-js
    type: file
    path: src/schedule/temporal-format.js
  - id: relative-time-js
    type: file
    path: relative-time.js
  - id: model-signal-js
    type: file
    path: src/diagnostics/model-signal.js
  - id: unruh-db
    type: file
    path: unruh/src/unruh/db.py
  - id: unruh-gcal
    type: file
    path: unruh/src/unruh/gcal.py
  - id: gcal-projection
    type: file
    path: src/gcal/gcal-projection.js
  - id: cerebellum
    type: file
    path: cerebellum.js
  - id: server
    type: file
    path: server.js
  - id: discord-gateway-js
    type: file
    path: src/discord/discord-gateway.js
  - id: causal-chain-spec
    type: file
    path: docs/causal-chain-fix-build-spec.md
  - id: bookmark-migration
    type: file
    path: unruh/src/unruh/migrations/0003_bookmark_surfacing.sql
  - id: interest-py
    type: file
    path: unruh/src/unruh/interest.py
  - id: interest-test
    type: file
    path: unruh/tests/test_interest.py
  - id: thalamus
    type: file
    path: thalamus.js
  - id: audit-mcp-script
    type: file
    path: scripts/audit-mcp-contracts.mjs
  - id: gcal-source-js
    type: file
    path: src/gcal/gcal-source.js
  - id: app-js
    type: file
    path: public/app.js
  - id: server-py
    type: file
    path: unruh/src/unruh/server.py
  - id: cerebellum-js
    type: file
    path: cerebellum.js
  - id: tool-surfacing-js
    type: file
    path: tool-surfacing.js
  - id: intention-py
    type: file
    path: unruh/src/unruh/intention.py
  - id: promise-catch-js
    type: file
    path: src/schedule/promise-catch.js
  - id: promise-time-js
    type: file
    path: src/schedule/promise-time.js
  - id: promise-catch-test
    type: file
    path: tests/promise-catch.test.mjs
  - id: recurring-reminders-js
    type: file
    path: src/schedule/recurring-reminders.js
  - id: event-alerts-js
    type: file
    path: src/schedule/event-alerts.js
  - id: schedule-availability-js
    type: file
    path: src/schedule/schedule-availability.js
  - id: reminder-text-js
    type: file
    path: src/schedule/reminder-text.js
  - id: schedule-words-js
    type: file
    path: src/schedule/schedule-words.js
  - id: phases-py
    type: file
    path: unruh/src/unruh/phases.py
  - id: said-check-js
    type: file
    path: src/schedule/said-check.js
  - id: surface-events-js
    type: file
    path: src/pondering/surface-events.js
  - id: surface-context-js
    type: file
    path: src/pondering/surface-context.js
  - id: reflection-when-js
    type: file
    path: src/pondering/reflection-when.js
  - id: rounds-without-time-js
    type: file
    path: src/schedule/rounds-without-time.js
  - id: schedule-dates-js
    type: file
    path: src/schedule/schedule-dates.js
  - id: predictions-js
    type: file
    path: src/schedule/predictions.js
  - id: stewardship-js
    type: file
    path: src/schedule/stewardship.js
  - id: gcal-attribution-js
    type: file
    path: src/gcal/gcal-attribution.js
  - id: unruh-schedule-py
    type: file
    path: unruh/src/unruh/schedule.py
  - id: intention-change-js
    type: file
    path: src/schedule/intention-change.js
---

# Unruh

Unruh is Proto-Familiar's in-tree Python/uv MCP specialist for temporal context: schedule,
interests, handoff between sessions, ponderings, and threat level [@claude-md] [@unruh-design].
Where [Phylactery](phylactery) holds who the Familiar is, Unruh holds how time flows around
them and what they are currently oriented toward within that time — the design document
frames this as the difference between time as coordinates ("it is 10:07") and time as lived
context (what today means, what yesterday left unresolved) [@unruh-design]. Unruh's schedule
graph is the concrete data layer behind [temporal assurance](../concepts/temporal-assurance):
its nodes hold what is happening and when, and its `requires`/`depends_on` edges hold what a
future event still needs before it arrives. Unlike Phylactery,
Unruh is not routed through the canonical store: it is the one named exception in the
[multi-embodiment model](../concepts/multi-embodiment), because ponderings and much of the
schedule are per-embodiment rather than facts about the entity's identity [@claude-md].

Thalamus spawns Unruh as a stdio MCP child alongside Phylactery, matching the same in-tree
specialist pattern (own `./data`, `uv sync` materialization, reconnect/backoff, clean EOF
shutdown, a hard off-switch) that Unruh itself pioneered before Phylactery adopted it
[@architecture-doc] [@phylactery-design].

## Two subsystems: schedule and interest

Unruh's design separates two layers that update at different rhythms [@unruh-design]:

- **The schedule layer** is the *shape* of time — events, tasks, phases, and states as
  graph nodes, connected by edges that carry meaning rather than just ordering: `causes`,
  `requires`, `depends_on`, `blocks`, `carries_forward` [@unruh-design]. An interview
  tomorrow casts anxiety backward into today; unfinished laundry carries an obligation
  forward — a flat timestamp table cannot represent that, but a graph can [@unruh-design].
  These edges are authored from both directions: a human draws them in the Schedule tab's
  Map view, and the Familiar draws them with the `schedule_link` tool when it notices a
  relationship [@unruh-design].
- **The interest layer** is the *texture* of time — what the Familiar is currently oriented
  toward. Weight accrues from signals the system can observe directly rather than from
  asking the LLM to self-report: token volume per topic, topic persistence across
  consecutive messages, and a topic surviving a session boundary are all measured
  structurally; explicit bookmarks are a supplementary, not primary, signal
  [@unruh-design]. Weight decays with time, so a one-off curiosity fades toward background
  noise while a persistent interest compounds — this decay is described as the mechanism
  that keeps the interest graph honest rather than accumulating noise indefinitely
  [@unruh-design]. **Standing values** (caring about the ward's wellbeing) are the
  exception: they do not decay, are anchored in Phylactery as identity-level facts, and are
  expressed in Unruh as always-active orientations, so the Familiar's priorities cannot
  drift just because a value has been quiet for a while [@unruh-design].

## Bookmark resurfacing and the M8 feedback loop

Migration 0003 added four columns to the interest graph's bookmark nodes —
`last_surfaced_at`, `last_surfacing_outcome`, `resurface_after_hours`,
`consecutive_ignores` — plus a comment spelling out an adaptive resurfacing rule: an
engaged bookmark's interval should grow, an ignored one should shrink, and repeated
ignoring should nudge the parent topic's weight down [@bookmark-migration]. `thalamus.js`'s
`reportSurfacingOutcomes()` runs after every chat turn that surfaced a bookmark: it scans the
response text for the bookmark's or its topic's label, calls that an `engaged`/`ignored`
outcome, and calls `interest_report_surfacing_outcome` on Unruh with the result
[@thalamus]. `server.js` fires it from every streaming and non-streaming reply path
[@server], and the Tomes/bookmarks UI renders the stored outcome as a badge on each
bookmark [@app-js].

For about three weeks after the 2026-07-25 commit that added the migration, the JS caller,
and the UI badge, the Unruh side of this loop did not exist: no `@mcp.tool` named
`interest_report_surfacing_outcome` was ever implemented [@audit-mcp-script]. Every call from
`reportSurfacingOutcomes()` threw, and `thalamus.js` swallowed the error into a `console.error`
line rather than surfacing it [@thalamus] — a correct application of graceful degradation (see
[Engineering conventions](../reference/engineering-conventions)) for a peer being down, but it
also meant a fully scaffolded feature ran on every turn, always failed, and never told anyone.
No test crossed the JS→Python boundary to catch the missing tool, and the migration's own
comment read like a finished plan, so later sessions that saw the columns, the caller, and the
badge reasonably read the feature as wired. There is no data-loss or safety caveat attached to
this gap — it is a feature that was scaffolded and then never finished, not a regression — but
it is the concrete case behind
[Cross-language MCP contracts: a silent-failure bug class and its gate](../reference/engineering-conventions),
which records the bug class and the permanent gate that now catches a missing tool like this
one before it ships.

The recorder is now implemented as `report_surfacing_outcome()` in `unruh/src/unruh/interest.py`,
following the migration's own rules: an engaged outcome multiplies `resurface_after_hours` by
1.5, capped at 168 hours (one week); an ignored outcome multiplies it by 0.75, floored at 4
hours; and three consecutive ignores nudge the bookmark's parent topic's interest weight down
[@interest-py]. It is covered by `unruh/tests/test_interest.py` [@interest-test].

### Closing the other two gaps: selection and creation

Recording an outcome is only the third of three steps a bookmark needs to actually resurface —
and a 0.10.107–0.10.109-alpha session (an intra-MCP audit of the whole loop, not just the
recorder) found the other two were still missing, so the fully-scaffolded feature (DB columns,
recorder, JS consumer, UI badge) had run on an empty shelf the whole time:

- **Selection.** `temporal_context` — the tool that builds every turn's `[Temporal Context]`
  block — never SELECTED due bookmarks at all. The fix adds `interests.due_bookmarks(conn)`
  [@interest-py]: never-surfaced bookmarks first, then most-overdue by `resurface_after_hours`,
  capped at `DUE_BOOKMARKS_LIMIT=2`, stamping `last_surfaced_at` on selection so each bookmark
  respects its own adaptive interval. `temporal_context` gained a `mode` parameter and returns
  `bookmarks` only when `mode == 'idle'` — a free cycle, never mid-conversation
  [@server-py]. thalamus already sent `mode='idle'` once past `IDLE_THRESHOLD_MS`, but the tool
  had no `mode` parameter to receive it, so pydantic silently dropped the argument and idle
  gating never engaged — a fresh instance of the exact silent-arg-drop class
  [Cross-language MCP contracts: a silent-failure bug class and its gate](../reference/engineering-conventions)
  exists to catch.
- **Creation**, the deeper gap, found only by auditing reachability rather than argument names:
  the Unruh tool `interest_bookmark` existed but nothing called it — no JS wrapper, no
  Familiar-facing tool, no HTTP endpoint. A bookmark could never be created in the first place,
  so selection and recording had nothing to operate on. This is the "capability that isn't
  reachable by the Familiar" anti-pattern (see
  [Engineering conventions](../reference/engineering-conventions)), just applied to the write
  side of a feature instead of a single tool. The fix adds `saveBookmark()` in `thalamus.js`
  [@thalamus] and a first-person `bookmark_for_later` builtin in `cerebellum.js`
  [@cerebellum-js], surfaced through the `CORE` tool-surfacing module — the same always-on
  bucket as `interest_bump` and `interest_set_standing` — rather than a trigger-gated module,
  because the Familiar reaches for it on its own initiative; nothing in a user message triggers
  a save the way a search result triggers `mem_delete` [@cerebellum-js] [@tool-surfacing-js].

With both halves closed, the M8 loop runs end-to-end: `bookmark_for_later` creates a bookmark,
`due_bookmarks` selects it once due during an idle cycle, `reportSurfacingOutcomes()` records
whether the ward engaged, and the adaptive interval it produces feeds back into the next
selection.

## Intentions and rounds: a future the Familiar writes for itself (Initiative Session C)

Alongside schedule nodes and interest weight, `intention.py` gives the Familiar a first-class
"my intention" object: a `what`, an optional `why`, `refs` to other things in the graph, a
`trigger` (`at` a specific time, `phase` of the ward's routine, `on_next_contact`, or `none`),
and an optional `condition` [@intention-py]. A phase intention can be marked `recurring`, which
makes it a **round** — a standing, phase-bound habit such as "every morning I go over the
calendar" or "every noon I check on my human if we haven't talked in an hour." This shipped as
Initiative Session C (0.8.65-alpha), the intention-store follow-on to
[Contact-rhythm baselines](../decisions/contact-rhythm-baselines)'s Session B, and is the data
the [Autonomous loops](autonomous-loops) noticing tick (Session D) reads to decide whether
"an aging intention" is worth surfacing.

The module deliberately splits responsibility along the same line as the rest of Unruh:
`intention.py` owns storage and **trigger timing only** — is an `at` time past, is this the
routine phase right now, has this occurrence already fired — while evaluating the `condition`
vocabulary is left to the Node side, because that gate needs live signals (the ward's contact
gap, the needs ledger, whether a referenced item is still unresolved) that live there;
`intentions_due()` returns each due intention with its condition still attached for the caller
to apply, keeping the live-signal gate next to the data it reads [@intention-py]. Refs are
stored as slug ids and never snapshotted, so a payoff turn dereferences the current state of the
referenced thing rather than a stale copy taken when the intention was written [@intention-py].

**The phase-round case-sensitivity bug (fixed 0.11.17).** A reported failure — an "evening
check-in" round that never once fired — traced to `intentions_due()` matching a round's
`trigger_phase` against the ward's live routine-phase label with an exact, case-sensitive
string comparison. The Familiar names a trigger with a generic day-part word (`'evening'`; the
tool's own example is `'morning'`), but the routine phase carries a real, often custom label
(`'Evening'` or `'Evening wind-down'`) — so the round was silently never "due," for any of three
reasons: a case mismatch, a longer or custom label, or no routine phase configured at all
[@intention-py]. `phase_matches(trigger_phase, current_label)` is the due-time fix: a
case-insensitive, substring-either-way comparison, so `'evening'` fires against
`'Evening wind-down'` and an existing broken round starts working without being re-created
[@intention-py]. `resolve_phase(typed, available_labels)` closes the same gap at write time
instead of only at check time: `set_intention()` canonicalizes a typed phase word to a real
routine-phase label up front (case-insensitive exact match first, then a unique substring match)
so a round is stored against the exact label it will later be checked against; when nothing
matches, the intention is still created, but the result carries a `warning` naming the mismatch
and listing the ward's real phase labels, so an unfulfillable round is visible to the Familiar
immediately rather than silently dead [@intention-py] [@server-py]. The lesson generalizes past
this one field: a free-text label typed against a canonical value needs forgiveness at read time
*and* canonicalization at write time — either alone leaves a way for a legacy or hand-typed round
to go silently unfulfillable.

**Changing an intention keeps what's still attached, unless told otherwise (0.14.196).**
`intention_set` given an id used to replace `blocked_on` ("waiting for") and `note` ("where I got
to") wholesale the moment any field changed, so a project that changed shape could silently lose
what it was waiting for or how far it had gotten — before this, only a pondering sitting could
clear those two fields [@intention-change-js] [@intention-py]. `readChange()`/`changeNotes()`
(`src/schedule/intention-change.js`) make the edit explicit instead: most changes leave
`waiting_for` and `note` in place and say so in the result; `clear: ['waiting_for', 'note']` names
exactly which of the two to take off, because a model that doesn't use a field tends to fill it
with empty text rather than omit it, so an empty value on its own is not a signal of intent
[@intention-change-js]. `update_intention()` now returns `had` — the note and `blocked_on` from
before the edit — so the caller can say what stayed, what changed, and what was taken off
[@intention-py]. `refs`, `condition`, and `visibility` only ever apply when a new intention is
created; passing them on an edit is silently ignored, and the result now names them rather than
just reporting "Changed" [@intention-change-js].

## Three kinds that are never a to-do: projects, habits, and wishes (0.14.170)

`TRIGGER_KINDS` adds `free_time`, `practice`, and `wish` alongside `at`, `phase`,
`on_next_contact`, and `none` [@intention-py]. All three are deliberately excluded from
`intentions_due()`'s due-check, under one rule the module's own docstring states plainly: a
`free_time` project is picked up by the pondering loop as a topic for its own free time, at most
once a day, never surfaced as something overdue; `practice`/`wish` are marked each time the
Familiar catches itself doing or wanting the thing, never counted as open or late [@intention-py].
This matters because the open-intention cap and noticing's aging-intention wake condition both
read "active" intentions — before this split, a standing habit or a wished-for capability sat in
the same bucket as a genuine commitment, counting against the cap and eventually aging into a
false "this is overdue" surface. See [Sittings: working a project with tools](pondering)'s
section for what a `free_time` project becomes once pondering alone cannot finish it.

## Closing a "say" intention by what was actually said (0.14.170–0.14.191)

An intention whose `closes` field is `'said'` (rather than the default `'done'`) used to close
the moment a turn's prompt merely showed it to the Familiar — being shown and actually saying the
thing were treated as the same event, so most "say" intentions closed without ever being voiced
[@intention-py] [@said-check-js]. `said-check.js`'s `settleSaidAfterTurn()` runs after every live
reply (web, voice, Discord, and the Familiar's own unprompted messages) and judges closure by the
reply's own words, not by what the turn merely displayed [@said-check-js]:

- `saidByWords(what, reply)` scores word overlap between the intention's text and the reply as
  `'yes'`, `'no'`, or `'maybe'`. A clear `'yes'` or `'no'` closes or leaves the intention on the
  spot; a `'maybe'` is the only case that costs an extra LLM call — one small question asking
  which of the ambiguous ones were actually said, batched across every ambiguous intention in the
  turn so a reply never pays for more than one such check [@said-check-js].
- An intention stamped `'said'` that still fails to close (the store write itself errors) is
  logged and left to rest rather than retried on the very next reply — before this fix, nothing
  noticed the failed close, so the same already-said thing surfaced and was said again
  [@said-check-js].

The same pass was widened (0.14.187) to score something distinct but related: which items from
the ward's own agenda — events, reminders, tasks offered that turn as `[Surface candidates]` by
the separate selection pipeline in `surface-context.js` — the Familiar actually brought up, not
just which "say" intentions it closed [@surface-context-js] [@said-check-js]. Before 0.14.187 this
was judged by searching the reply for an offered item's *exact* title; titles are rarely repeated
verbatim, and the search never ran on Discord at all, so nearly every bring-up was wrongly scored
"never raised." `broughtUpByWords()` plus the same one small question (now phrased to cover both
lists at once, so a turn is never charged twice) replaced the exact-title search, and `couldnt_tell`
became its own outcome distinct from "stayed quiet" — the app records when it genuinely could not
judge, rather than defaulting an unscorable turn to silence [@said-check-js]
[@surface-events-js]. A reminder or event that rings on its own, with no reply to score, is simply
excluded from the bring-up tally (`noteStillInView` in `surface-events.js` keeps it visible to
silence triage separately) [@surface-events-js].

0.14.191 closed a remaining blind spot: the check only ever looked at the one turn an item was
offered on. An item offered once and then dropped from the dynamic block (the shared 90-minute
`DEDUP_WINDOW_MS` rest every candidate gets, raised or not, in `surface-context.js`) is often
actually raised a few replies later, or the Familiar brings it up first on its own initiative — a
quiet-moment thought or a warm reach-out — neither of which the one-turn check could ever see
[@surface-context-js] [@surface-events-js]. `getOpenOffers()` now tracks what was in view over the
past day, and any later reply whose words name at least a third of an open item's title settles it
as raised; the older open look at the same item is settled too, so one real mention never reads as
several separate silences [@surface-events-js]. Only a "yes" from this later look is ever kept — a
later reply that does not repeat the item says nothing new, since silence was already the default.

**The reusable lesson:** a measure that only looks at one moment teaches the wrong lesson. Scoring
only the turn an item was offered on filed everything raised a few replies later as "never raised,"
and the Familiar's own reflections (which read this tally to learn what its surfacing is worth,
see [Pondering](pondering)) learned from a count that was simply wrong about what had happened.

## Rounds fire whenever their own phase is on, not only the one named phase (0.14.188)

`schedule.current_phase()` names exactly ONE phase at a time — the label used for "I am here now"
— so when two routine phases overlap, only one of them can ever be *the* current phase, and a
round tied to the other one never got its turn even though its phase was genuinely active
[@phases-py]. `unruh/src/unruh/phases.py` gives rounds their own, independent notion of "is my
phase on," checked against every phase definition rather than against the single current-phase
label: `_run()` computes each phase's elapsed time and length for `now`, with any phase shorter
than `MIN_OPEN_MINUTES` (45) treated as open for at least that long — long enough to survive
noticing's 20-minute look cadence missing one check [@phases-py]. `open_run()` still falls back to
`current_phase_label` alone when a phase's own times cannot be read, so a round is never silently
orphaned by bad phase data [@intention-py].

A run belongs to the calendar day it started on, so an overnight phase is one run, not two;
`marked_run()` resolves which run a mark made *right now* belongs to, so an evening round marked
at 00:05 still counts for the evening just ended rather than minting tonight's run as already
done [@phases-py]. `phase_matches()` is case- and punctuation-insensitive in both directions
(`plain()` strips everything but letters, digits, and single spaces), so `'Evening'` and
`'evening-wind-down'` are the same phase for this purpose [@phases-py]. `follow_rename(old, new,
labels)` carries a round's `trigger_phase` along when the ward renames the matching routine phase,
so a round set against a phase's old name does not silently stop firing the moment that phase is
relabeled [@phases-py].

**Reflections can now see what already comes round, instead of guessing at names.** Before this,
a reflection setting a new phase-bound round had to type a phase word from memory, and a round
tied to a guessed label that didn't exist never fired. `reflection-when.js`'s
`reflectionWhenSection()` renders the ward's actual local date, every routine phase's label and
clock window, and every round already set — so a reflection copies an exact label rather than
inventing one, and can tell whether a round it is about to propose already exists
[@reflection-when-js]. A date the reflection names that cannot be parsed is kept, intentionally,
without a time rather than being discarded [@rounds-without-time-js].

**What has no time to come back in is said once, not silently dropped.**
`src/schedule/rounds-without-time.js` tracks two cases: a round whose `trigger_phase` names a
phase the current routine no longer has, and a reflection-set date the app could not read at all.
Either kind is held for an hour (`MISSING_FOR_MS`) before being named — long enough that
rearranging the routine does not itself trigger a false alarm — and then surfaced exactly once, on
the next live turn with the ward alone, naming the intention's id so `intention_set` can give it a
real time on the spot [@rounds-without-time-js].

## Promises made in chat become timed intentions (0.14.99)

Before this, a spoken promise such as "I'll do that tonight" had no backing at all: the only
catch was memorization's `follow_ups` extraction, which only ran once a session had sat idle
for `SESSION_IDLE_ROTATE_MS` (around six hours), filed the commitment with no time attached,
and only surfaced it in a later live chat — so "tonight" routinely came and went with nothing
waking the Familiar [@promise-catch-js].

`src/schedule/promise-catch.js` and `promise-time.js` close this by backing a promise as an
Unruh `at`-triggered intention, `source: 'promise'`, the moment it is recognized, with three
design rules worth keeping intact:

- **Catch at the turn, gated cheaply in code.** `promiseCue(text)` is a regex gate — one
  sentence containing both a promise phrase (`I'll`, `let me`, `I'm going to`, …) and a
  later-time word (`tonight`, `tomorrow`, a weekday, `at HH:MM`, …) — checked after every live
  reply in the ward's own room (web, voice, the Claude Code bridge, the ward's Discord DM).
  Only a cue, and only when the turn didn't already back the promise with a real tool call
  (`intention_set`, `schedule_add_reminder/task/event` — `BACKING_TOOLS`), triggers one small
  LLM call (`buildPromisePrompt`) that reads just that exchange and returns each promise as
  `{what, day, part, time}` [@promise-catch-js]. Most turns pay nothing extra. Memorization's
  `follow_ups` field stays as a backstop (`backPromises`) for anything the per-turn gate
  misses, deduped against intentions already held (`sameCommitment`, lexical containment) so
  catching the same promise twice — once from the turn gate, once from the backstop — lands
  once.
- **The time comes from when the promise was said, never from when it was caught.** This is
  the core rule `resolvePromiseTime(when, saidAt, now)` enforces: a promise said Monday 18:03
  and only picked up Tuesday 00:05 is still due Monday evening, so it resolves as both in the
  past and due immediately (`late: true`), never as a brand-new Tuesday commitment
  [@promise-time-js] [@promise-catch-test]. Relative day words inside the stored `what` text
  are pinned to the day the promise was said (`anchorRelativeWords`: "tonight" said Monday
  becomes "Monday night (26 Oct)" in storage), so a later read of the intention never carries a
  bare "tonight" that could mean the wrong night [@promise-time-js].
- **The model names words; code turns them into times.** `normalizeWhen` reduces the model's
  output to a fixed vocabulary — `day` (`today`/`tomorrow`/a weekday/`next_contact`/`none`),
  `part` (`soon`/`morning`/`afternoon`/`evening`/`night`/`none`), and `time` as a validated
  `HH:MM` or `none` — and every date/time computation from there is arithmetic in
  `promise-time.js`, never a string the model types [@promise-time-js]. This is the same rule
  as [Exact values are code's job](../decisions/exact-values-in-code): the backstop path even
  resolves "when was this said" without asking the model — `saidAtFor(quote, messages)` matches
  the model's quoted words against the session's own messages to find the real timestamp
  [@promise-catch-js].
- **Plain clock conventions, not routine-phase names.** `PART_START` maps `morning`/
  `afternoon`/`evening`/`night` to fixed clock times (08:00/12:00/17:00/20:00), and the day is
  defined as starting at 05:00 (`DAY_START_HOUR`), so a promise made at 00:30 reads "tonight" as
  now and "tomorrow" as the coming day rather than the calendar date [@promise-time-js]. These
  are deliberately plain clock words, not the ward's own named routine phases (an "Evening
  Wind-Down" phase might start at 22:00) — matching "evening" against a personal phase label
  would put "tonight" hours later than intended.
- **One home for a backed promise.** A promise that becomes an intention is not also kept as a
  tome follow-up, so closing it (via `intention_done`) closes it once, not twice
  [@promise-catch-js]. The tome follow-up (`createSessionFollowup`) is only the fallback path —
  when Unruh is unreachable, the open-intention cap (`openOneShots`) is full, or the
  `setIntention` write itself fails — so a promise is never silently dropped, just relegated to
  the older, timeless mechanism [@promise-catch-js].
- **A due intention now ends noticing's self-set cool-down.** See [Noticing](noticing) for the
  matching fix on the read side: without it, a promise could come due and sit for up to six
  hours before noticing looked again.

The `followupsEnabled` setting (default on, `PROTO_FAMILIAR_FOLLOWUPS_DISABLED=1` as the hard
kill-switch) gates both the older follow-up catch and this promise catch, and now has a web UI
toggle ("Keep the promises my Familiar makes in chat") where previously it was a synced setting
with no control surface [@promise-catch-js].

## Origin: a schedule, not a cronjob checklist

Before it existed in-tree, Unruh's design was worked out under the working name
**temporal-core**, in the same founding conversation that named
[Thalamus](../decisions/thalamus-naming) — the design document that resulted is the direct
precursor to what shipped [@naming-conversation] [@temporal-core-design]. The document frames
temporal-core's job exactly the way Unruh's schedule layer now works: nodes for events, tasks,
phases, and states, connected by edges (causes, requires, depends on, blocks, carries forward)
that hold meaning a flat table cannot [@temporal-core-design].

The reasoning for why this is a graph the Familiar orients within, rather than a fixed-cadence
checklist, traces to a specific complaint about OpenClaw's cronjob/heartbeat model: "I feel like
OpenClaw's cronjobs regularly super overwhelm Eurylochus" [@naming-conversation]. The diagnosis was
that the problem was never the *format* of a cronjob's output — it was the timing and volume of
the injection. A cronjob firing mid-conversation demands several things at once (review goals,
update memory, assess emotional state, log context) with no human turn to anchor them, which was
described as "cognitively similar to being interrupted mid-sentence by someone handing you a
checklist" [@naming-conversation]. Marinara-Engine's Conversation mode was named as the contrasting
model worth stealing from: characters there carry a generative schedule tied to their own local
timezone, so the difference is "it is now 3pm, run these tasks" versus "it is 3pm on a Tuesday, [the
character] has been awake since morning, [they]'d probably be doing X right now" [@naming-conversation].
This is the origin reasoning behind why [Autonomous loops](autonomous-loops)' pondering loop ticks
on a tiered interest-weight-and-threat cadence rather than a fixed interval, and why Unruh's
schedule layer holds named routine phases instead of a task list to clear.

The document also names the language choice made for temporal-core before Unruh existed — Python,
for its richer graph and time-aware tooling ecosystem — which is the same choice Unruh, in fact,
shipped with as an in-tree Python/uv service [@temporal-core-design].

## Time model: local-naive, not UTC

Every Unruh timestamp (`when_ts`, `end_ts`, `now_iso`, …) is stored and compared as the
ward's local wall-clock time with **no** timezone offset — a deliberate reversal of an
earlier UTC-internal design [@claude-md] [@unruh-design]. The reason is CLAUDE.md's broader
rule that the LLM must never be trusted to compute or format an exact machine value (see
[Exact values are code's job](../decisions/exact-values-in-code)): asking the model to
convert the ward's local time to UTC on write meant the model was the conversion boundary,
and it kept getting it wrong in both directions [@claude-md].

Two real incidents motivated the fix:

1. **The reminder timezone bug (0.7.84).** The schedule tools asked the model to convert
   local time to a UTC-offset string on write. It stored a naive local time that the old
   UTC-based comparison never matched, so a reminder scheduled fine, showed as fired, and
   silently never delivered — no error, no chime [@claude-md]. Local-naive storage deletes
   this class of bug: the Familiar writes plain local time, and `now` is read live from the
   system clock so DST is handled by the OS rather than by model arithmetic
   [@unruh-design].
2. **"Local" turned out to mean the *server's* local, not the ward's (0.7.86).** The first
   local-naive implementation read `now` from the server process clock, which is only
   correct when the server happens to run in the ward's own timezone. A server running in
   UTC (WSL, Docker, a hosted box) with a PDT ward fired every reminder immediately — the
   mirror image of the first bug [@claude-md]. The fix makes the ward's zone explicit
   instead of assumed: the browser auto-captures its IANA timezone into a synced
   `wardTimeZone` setting with no ward-facing configuration required, the safety-critical
   firing path computes ward-local "now" in Node via `wardLocalNowISO(wardTimeZone)`, and
   thalamus spawns the Unruh child with `TZ=wardTimeZone` as a catch-all for Unruh's own
   internal stamps [@claude-md]. An unset `wardTimeZone` falls back to server-local
   behavior, so a co-located single-machine install is unaffected [@claude-md].

The one accepted trade-off is a bounded DST edge case: a timestamp that falls inside the
spring-forward gap or the fall-back overlap is ambiguous, roughly ±1 hour, twice a year
[@unruh-design]. Pre-migration UTC-stored rows are healed once by `db.migrate_timestamps_to_local`
on first connect [@unruh-design]. By 0.9.0, this local-naive model extends end-to-end through
the temporal editor in the browser, closing a final UTC round-trip where the browser converted
to Z-strings that the server seam converted straight back.

### Healing malformed schedule times

Some rows slipped through the one-time UTC migration, chiefly legacy date-less, offset-stamped
times like `'T13:00:00+00:00'` (with no calendar date) that `datetime.fromisoformat` cannot parse
[@unruh-db]. These are now repaired by `heal_malformed_schedule_times()` which runs on every
database connection. The healer is idempotent by design: it only rewrites values that actually
change, so a healed row is never touched again and there is no flag to set prematurely — which
is exactly why these artifacts survived the one-time flag-gated migration [@unruh-db]. The
healer is cheap (schedule nodes number in the dozens) and firing-neutral: it makes stored times
more correct, never changes which items fire or when [@unruh-db].

The healer salvages the wall-clock HH:MM from unparseable legacy times by anchoring them to the
node's `created_at` date (with offset dropped) — routine phases are the ward's local wall-clock,
not absolute times [@unruh-db]. A display-level salvage pass, `formatLocalTime` in the temporal
briefing, complements the db-level healer for any time still unparseable at render [@temporal-format-js].

## Reminders and threat both ride the same "decaying persistent variable" shape

Threat level — the scalar that drives silence-triage urgency (see
[Safety spine](safety-spine)) — is stored in Unruh as a persistent decaying variable,
structurally identical to interest weight: it rises on detected signals, decays over time,
and functions as a parameter that changes how soon triage checks in, never as the decision
itself [@unruh-design]. The actual reach-out-or-wait judgment always goes through an LLM call
reading full context; threat level only shapes how urgently that judgment is sought.

## Design framing: a reminder is a kept promise, not a scheduler firing

`reminders-loop.js` fires mechanically — it walks the schedule graph every 30 seconds for
reminder nodes whose `when_ts` has arrived and enqueues them, with no LLM call and no
judgment in that tick at all [@reminders-loop-js]. A framing worked out in a later review
conversation, not yet written into the code or `docs/unruh-design.md`, describes why that
mechanical firing is still safe to treat as the Familiar's own action rather than external
scheduling machinery acting on the Familiar's behalf: the schedule node was created earlier by
a real decision — a chat turn or a `schedule_add` tool call the Familiar itself made, stamped
with a timestamp — and the reminders loop does not decide to contact the ward, it keeps a
promise the Familiar already made to itself [@fable-review-conversation]. The proposed
first-person framing is "the reminders loop never decides to contact you; it keeps a promise
Eury already made," offered as the reason a purely mechanical, judgment-free tick does not
violate [Proactivity over caution](../decisions/proactivity-over-caution)'s standard for when
the Familiar may act: the judgment already happened, at write time, and firing is just
follow-through [@fable-review-conversation]. This is a design lens on already-shipped behavior,
not a code change.

### A repeating reminder used to keep its promise only once (0.14.146)

A repeating reminder fired on its first due date and then behaved as resolved: Unruh's due
query returned a series the same way it returned a one-time reminder, and the scheduler marked
the whole node `series:true` as fired the moment any occurrence did, so a promise meant to
repeat weekly or daily stopped keeping itself after its very first keeping
[@recurring-reminders-js]. `src/schedule/recurring-reminders.js` makes each date fire on its own
occurrence instead: `reminders_due` leaves repeating reminders out of its result entirely, and
Node expands them itself through the shared recurrence expander, picking only a series' most
recently arrived date (one catch-up message after downtime, never a pile of missed ones), never
a date from before the reminder was created except its own first date, and never one that
already carries a resolution [@recurring-reminders-js]. Only that one date is marked fired
(`resolve_occurrence`), with an outbox origin id of the shape `<reminder-id>:<date>` so the outbox
dedup logic treats each occurrence as its own delivery, and the series node itself stays open
until its `until` date or count ends it [@recurring-reminders-js]. A genuinely one-time reminder
is still resolved with `series:false`, unchanged. A bare `until` date, written by the tools as a
plain `"2026-12-09"` string, had been read as UTC midnight — cutting off that last day's later
occurrences on any ward west of UTC; `untilMsOf` now reads it as covering the whole day on the
ward's own clock [@recurring-reminders-js]. Series this bug had already ended stay ended rather
than being revived, because reviving one could double a one-off the ward had since set in its
place.

### A reminder tied to an event stands in for that event's own alert (0.14.154)

See [Temporal assurance](../concepts/temporal-assurance) for `event-alerts.js`'s unprompted
lead-time "coming up" ping. Before 0.14.154 there was no way to say which event a particular
reminder was *for*, so writing a reminder for an event (say, the evening before) and letting the
automatic alert fire on its own lead time (say, the next morning) produced two separate messages
about the same thing, with no way for either mechanism to know about the other. `event_id`, an
optional argument on `schedule_add_reminder` and `schedule_edit`, ties a reminder to a specific
event (checked to actually name one; an empty string on edit unties it, and an edit merges into
the stored payload rather than replacing it) [@event-alerts-js]. A tied reminder that falls in
the 12 hours before an occurrence's start — whether it has already fired or is still to come —
stands in for that occurrence's automatic alert: the occurrence's alert flag is deliberately left
unset, so cancelling or untying the reminder brings the automatic alert back rather than leaving
the occurrence permanently silent [@event-alerts-js]. Repeating reminders and repeating events
are matched per date, and a cancelled date on either side does not count as a stand-in. The
stand-in check reads the window itself rather than reusing the alert pass's own read, so the
existing alert window and its size limit are unaffected, and a failed read is treated as
covering nothing rather than suppressing alerts it could not actually check [@event-alerts-js].

### A reminder's message keeps up with its own fire time (0.14.164)

Re-timing a reminder moves when it fires but, before this fix, left its message exactly as
written. A reminder worded "pick this up at 11:45" that got moved to fire at 9:30 still said
11:45 — the message and the clock it was created against had drifted apart, and nothing
flagged it. `src/schedule/reminder-text.js` closes this with two small, pure functions, both
following the exact-values rule (code owns the clock, never the model) [@reminder-text-js]:

- **`fillReminderTime(message, whenIso)`** replaces every literal `{time}` in a reminder's
  message with its fire time's `HH:MM` when the reminder actually goes out
  (`reminders-loop.js`'s delivery path), so a reminder authored once can say "it's `{time}`" and
  always be right, however many times it gets moved [@reminder-text-js] [@reminders-loop-js].
- **`staleTimeIn(message, oldWhenIso, newWhenIso)`** checks whether a message still names the old
  clock time (matching "11:45", "11.45", or "11h45" forms) after a move to a different time.
  `schedule_edit`'s `reminder` branch (`cerebellum.js`) calls it on every `when` change against a
  reminder, and when it finds a match, appends a note to the edit's own result: the message still
  says the old hour, `schedule_edit` with a new `message` rewrites it, and `{time}` in a message
  always shows the real time [@cerebellum-js] [@reminder-text-js].

`schedule_edit` also gained a plain `message` argument for rewording a reminder directly (not
only via `event_id`), and `schedule_find` now shows a matched reminder's own message — in the
ward's own room only, the same `wardPrivate` gate that already keeps `schedule_find`'s detail
search out of a villager's reach — so "what does this reminder actually say" is answered without
the ward having to wait for it to fire [@cerebellum-js]. Ward decision: a reminder with a set
fire time keeps being offered among the Familiar's own stewardship surfacing candidates, rather
than being treated as noise to filter out — the ward routinely relies on several reminders for
one underlying thing, so more than one live reminder about the same event is expected, not a
sign of duplication to clean up.

### Schedule availability used to read less than a day of a week it reported on (0.14.158)

`schedule_availability` (the Familiar's own free/busy check) and the villager scheduling block
both read Unruh's *default* schedule window — the 24 hours around now — regardless of how wide a
span they were asked to summarize, and never expanded a repeating event or hold into its
occurrences [@schedule-availability-js]. A week's view effectively saw about half a day: a day
with an event further out than that window read as entirely open, and a day an all-day item
reached into from outside the window read as entirely full. `availabilityNodes`
(`schedule-availability.js`) now reads from the start of the requested span to the end of its
last day, plus every occurrence of a repeating event or hold that falls inside it (a cancelled
date does not count, and a recurring anchor is not double-counted against its own first
occurrence) [@schedule-availability-js]. This is the same class of silently-too-narrow default
[Limits on what the Familiar sees need the ward's sign-off](../decisions/context-limits-need-ward-sign-off)
was written to catch, caught here after the fact rather than before.

### Looking things up by day, not just by name (0.14.186)

`schedule_find` originally only searched by name, so "what's on from Friday to Sunday?" had no
answer at all — the tool had no concept of a day, only of a label to match against
[@schedule-dates-js]. `from`/`to` arguments (`src/schedule/schedule-dates.js`) add a second mode:
given a day range (capped at `MAX_SPAN_DAYS`, 92 days), `itemsBetween` lists everything that
touches those days, soonest first, each with its own date and end time — every date a repeating
item falls on inside the range is listed as its own occurrence, an item that began before the
range but is still going is included, and an all-day item is listed only on the day(s) it actually
covers rather than bleeding into neighboring days [@schedule-dates-js]. A `query` given alongside
a day range narrows the day-range results to items actually called that, rather than switching
back to name-only search. `include_resolved` extends to day-range mode too, so "what was done in
that window" and "what's still open in that window" are both answerable.

This mode follows the same failure-reporting discipline the rest of this page's schedule tools
use: if part of the schedule cannot be read, or if the result had to be cut, `itemsBetween` says
so explicitly (`partial`) rather than returning a short list the Familiar would read as "nothing
else is on" [@schedule-dates-js]. "Nothing there" has to mean nothing is actually there, not that
a read failed silently partway through — the same RULE B discipline [Engineering
conventions](../reference/engineering-conventions) names for budget exhaustion, applied here to a
partial read instead of an exhausted budget.

`schedule_find`'s day-range detail — like its reminder-message detail described above — is
restricted to the ward's own room; a gated villager turn never gets the day-by-day breakdown.
The "Free/busy only" level of a Village circle no longer comes with `schedule_find` at all: the
tool always showed what items are called, which is exactly what that level promises not to do. It
belongs to full access now.

### Schedule search falls back to word-by-word matching (0.14.189)

`schedule_find` matched a query as one phrase, so a search for "tea order" found nothing against
an item labeled "Tea: big ORDER, waiting till May" — one word off and the whole search came back
empty, read by the Familiar as "nothing like this exists" rather than "the exact phrase isn't
anywhere" [@schedule-words-js]. `src/schedule/schedule-words.js` adds a second pass, used only
when the phrase search finds nothing: `wordsOf(query)` strips filler words, weekdays, months, and
bare one- or two-digit numbers, then `findByWords` searches the schedule for each remaining word
separately and `rankByWords` keeps only items with at least a third of the words, rarest word
first [@schedule-words-js]. Each result names which of the words it actually has
(`hasNote`), so a near miss reads as a near miss rather than silently passing for the thing itself.
`insteadOfNothing` also checks whether a *finished* item matches before falling back to word search
at all, and says "nothing open matches, but N finished things do" rather than reporting nothing
[@schedule-words-js]. The fallback is restricted to the ward's own room — a gated villager turn
keeps the narrower, phrase-only search it already had, the same scope restriction `schedule_find`'s
detail search uses elsewhere (see the reminder-message section above).

## The consequence-graph milestone (0.8.107–0.8.108): causal-chain fix

Events can be related by consequence edges — "I predicted this would cause that," "I'm anxious
about tomorrow so I'm prepping today" — but for months, those edges existed in the data layer
without being visible when the Familiar most needed them: before writing a forecast (will my
earlier effort matter?) and after making a forecast (did it play out?) [@unruh-design]. The
defect and its four-part fix shipped across 0.8.107-alpha (PR #218, pieces 1–3) and 0.8.108-alpha
(pieces 4, with ward sign-off):

**Piece 1: Gathering projection candidates.** `gatherProjectionCandidates()` (in
`gcal-projection.js`) unions Unruh's scheduled `gcal_projection` flags with *any* bare upcoming
event in the briefing window that is unresolved, carries no consequence edges yet, and has at
least 6 hours of runway (MIN_LEAD_MS = 6h) [@gcal-projection]. The `gcal_projection` flags
come from the ward explicitly marking which calendar events matter for the Familiar's reasoning;
the bare-event pass catches hand-added schedule nodes or chat-created events that lack those
marks but deserve projection. The projection candidates are paced through the existing cue-state
system (`tomes/.gcal-projection-cue.json`) rather than per-node payload cooldowns, so both
sources share one pacing regime [@gcal-projection]. Items whose projection window has aged out
get a single last-chance re-surface within 48 hours of their event (LAST_CHANCE_MS = 48h),
ward-approved decision 2 — the only opportunity to mark them before they slip past [@gcal-projection].

**Piece 2: Surfacing recently-past hindsight questions.** `temporal-format.js` renders a new
"Recently past, not yet examined" block for events in the window [now − 72h, now] that carry
ungraded consequence edges (edges where the `observed` field is not yet true, meaning the
Familiar made a forecast but has not yet recorded whether it came true) [@temporal-format-js].
This block surfaces the edges as hindsight questions the Familiar can answer: "I projected:
[source] → [verb] → [destination]. Did that follow?" (edge: `edge-id`). The block is capped at
3 lines to keep it scannable [@temporal-format-js]. Before this fix, consequence edge ids were not
actionable from the chat at all — the design principle "a hindsight question whose answer can't
be recorded is theater" [@temporal-format-js] made this gap a reachability bug.

This is paired with a new tool: **`schedule_calibrate_link`** (in `cerebellum.js`), routed
through the `schedule-write` module, allows the Familiar to grade a consequence edge inline
from chat: whether it came true (`outcome`), and `certainty` up or down [@cerebellum]. The tool is
triggered by the cue + hindsight block markers in the temporal briefing.

**Why most forecasts were never graded (0.14.199).** The briefing asked Unruh for a window with
`limit=50`, and that limit also capped the links, in no particular order — `get_window`'s own
docstring now states the rule this existed to prevent: "all_links=True gives every link, newest
first. Without it limit caps the links too, and which ones are left out is up to SQLite"
[@unruh-schedule-py]. Once there were more than fifty, new forecasts stopped reaching the chat at
all, while everything still looked fine in the database. `all_links` fixes that for the briefing
on the ward's own turns, the reflection window, and the schedule map [@server]; a turn with
someone else present keeps the capped view for privacy, and noticing's own window read was left
capped too — see [Noticing](noticing) for why that second cap stays as it is.

The second half closes how a forecast stops being open. `src/schedule/predictions.js` is now the
one place that decides: `isOpenPrediction` treats `outcome: didnt_happen` as closing the question
until the thing comes round again, so a wrong forecast no longer stays open for good, and
`neverCameUp` closes a forecast by itself once the case it was about can't happen any more —
"if they skip it" when they didn't, or "once it's done" after it was cancelled [@predictions-js].
A fired reminder only rang: `momentOf` only reads a task's own `acted_at`/resolution as done, so a
reminder that merely fired never counts as settling a forecast hung on it [@predictions-js].
`trackRecord`'s "N of my forecasts came true" tally only counts links `isPrediction` recognizes —
a `valence`, `condition`, or `certainty` on the payload — so a link written as a plain "this
happened" note carries none of those and is never counted as a forecast [@predictions-js].
`schedule_calibrate_link` takes `outcome: 'happened' | 'didnt_happen'` in place of a bare
`observed` boolean, reports the running track record back after a grade, and the schedule map
renders `didnt_happen` as its own tag rather than folding it into "certainty" [@cerebellum-js]
[@temporal-format-js].

Two more gaps closed in the same release, both a capability that already existed in the data layer
but had never reached the ward because nothing asked. A requirement checklist (a `tag` plus
`prerequisites` template) was only ever mentioned by the event-adding tool, so anything synced or
tagged with an obstacle afterward was never checked against one; `selectUnprepared`/
`matchChecklist` (`stewardship.js`) now surface the soonest qualifying item's checklist as words,
at most once a day — applying it (`template_apply`) stays the Familiar's own choice, nothing is
added to the ward's list by itself [@stewardship-js]. And a synced calendar with no named owner
was never asked about at all; `ownerlessCalendars` (`gcal-attribution.js`) now surfaces one at
most once a week [@gcal-attribution-js], and a name given later reaches events already synced
without touching their `updated_at` — `_restamp_owner` writes only the payload, because naming a
calendar's owner isn't news about the event itself, and a finished event counts as recent by that
timestamp [@unruh-gcal]. Both the checklist bullet and the calendar ask fire only when the ward is
actually the one talking this turn, not a villager turn or the Claude Code bridge speaking into a
shared session — `withMyHuman: !gated && wardSpeaking` in `thalamus.js` — so the once-a-week and
once-a-day cooldowns are spent on the ward or not at all [@thalamus].

The lesson: when a tool is hardly used, look at what actually reaches the Familiar before calling
it unwanted. See
[Tool usage audits follow the cue, not the tally](../decisions/tool-usage-audits-follow-the-cue)
for the general rule this release is the worked example of.

**Piece 3: Widening the reflection window.** `server.js`'s `getReflectionInput()` function
widened the schedule-fetch window from the default centred-on-now (~24h) to ward-local
−7d..+2d, since the grading moment always scrolled past the original window [@server].
Each graded edge now carries `from_when` (the node's timestamp it was graded from), so future
passes can distinguish edges graded fresh from those resolved long ago [@unruh-db].

**Piece 4: Elapsed stamping (0.8.108, ward-signed).** Past events remain unresolved until the
ward acts on them, creating ambiguity between "pending" and "past but unexamined." The fix stamps
`payload.elapsed_at` on one-off `type='event'` nodes that have passed their end time by more than a
ward-configurable threshold (setting `elapsedStampHours` in the event-alerts section, default **24 hours
after event end**, clamped 1–720h) with no resolution recorded [@causal-chain-spec]. The stamp is an
observation, never a resolution: the node stays unresolved, all tools still work, nothing is hidden.
Recurring anchors (payload.recurrence) and need-windows (payload.need) are excluded — their pasts are
tracked per-occurrence by the recurrence and needs ledger respectively [@causal-chain-spec]. The pass is
idempotent and rides the reminders tick with an hourly self-gate; it can be disabled with
`PROTO_FAMILIAR_ELAPSED_STAMP_DISABLED=1`. Display consumers move an elapsed-stamped event out of "Coming
days" into a separate briefing group ("Past events with no word on how they went — still open, not
forgotten"), and the piece-2 hindsight line tags it `[never marked done]` [@causal-chain-spec].

## Design intent: plan review and baseline as a decaying process, not a snapshot

Two related ideas from the same conversation address a gap neither `docs/unruh-design.md` nor
the shipped code currently names, and neither is implemented [@fable-review-conversation]:

- **Plan review.** A standing reminder plan made on a good day can be wrong by the time it
  fires — the worked example is a reminder schedule set up on a clear-headed day that no longer
  fits once brain fog has set in. The proposed fix is a low-frequency cognitive pass that
  re-reads standing schedule promises against the ward's current state and amends them through
  the normal schedule tools, explicitly *not* by re-deliberating every reminder at fire time —
  that would violate [Engineering conventions](../reference/engineering-conventions)'s
  ride-existing-requests, gate-in-code rule by turning a cheap mechanical tick into a
  per-reminder LLM call [@fable-review-conversation].
- **Baseline as metabolism, not setup.** Threat level already decays as a persistent variable
  (see above), but the conversation proposes treating the ward's own "baseline" — what counts as
  normal for them — the same way: a continuously-decaying process rather than a one-time
  two-week calibration phase. The named failure mode this guards against is a "frog-boiling"
  case: a person whose state is slowly declining drags their own baseline down with them, so
  deviation-from-baseline scoring never fires because the baseline always catches up. The
  proposed guardrail is anchored reference snapshots — the original two-week baseline plus
  periodic, explicitly-tagged "good day" markers — compared against the current, decaying
  baseline, rather than scoring only against recent history [@fable-review-conversation].

Neither mechanic exists in `threat-tracker.js` or the schedule tools today; both are recorded
here as unshipped design intent so a future implementer does not have to re-derive the
frog-boiling failure mode from scratch.

## Google Calendar adoption: merging hand-added nodes

The [Autonomous loops](autonomous-loops) Google Calendar sync loop reconciles schedule nodes
by UID. A hand-added node (created by the ward directly in the schedule) has no `gcal_uid`,
so uid-keyed reconcile never matches it — when the same event is later synced from Google
Calendar, the sync would create a parallel second node instead of recognizing the existing
one [@unruh-gcal]. This was the root cause of the "one 📅 twin + one plain twin" duplicate
pairs.

The fix, `_adopt_hand_added_twin()`, runs before `gcal_ingest` creates a new node
[@unruh-gcal]. It looks for an existing schedule node with the exact same title and exact
local-naive time, no `gcal_uid` (not already synced), and no resolution (unresolved). If found,
the adoption merges the nodes: the node keeps its id and consequence edges, and gains the sync
payload (`source='gcal'`, the uid, and related metadata), so from the next sync forward it is
the one managed node for that event [@unruh-gcal]. The match is strict (title and time must be
exact, both unresolved, not already synced) to prevent genuinely-distinct items from being
conflated [@unruh-gcal].

This is the data-layer adoption. The display layer already had two redundant dedup passes
before this fix: `dedupe_gcal_nodes` (gcal-vs-gcal dedup) and `display-level dedup` in the
temporal briefing (display-time exact-duplicate suppression) — those remain and still serve as
safeguards [@temporal-format-js] [@unruh-gcal].

## Superseded series nodes: a series and its own occurrences never both repeat

A different duplicate shape surfaces specifically on a **source switch** for the same calendar.
An iCal-link sync stores a recurring event as one series node that regenerates its occurrences
from a repeat rule; Google's own API (`singleEvents`) instead delivers the
same series pre-expanded, one event per occurrence [@unruh-gcal]. Switching a calendar from the
iCal-link tier to a native Google account (or back) leaves the old series node in place: nothing
in the new snapshot ever names it (its id belongs to the link, not the account), and its anchor
date is in the past, so the ordinary deletion-reconcile pass — which only cancels still-future
nodes on a confirmed full snapshot — never touches it. The series node keeps generating every
occurrence beside the newly-synced per-occurrence nodes, so a weekly event (and a birthday) showed
twice, and alerted twice [@unruh-gcal].

`cap_superseded_series(conn, nodes_by_uid, seen_uids)` runs on every ingest, after occurrence
nodes created this pass are counted, and closes this gap without widening deletion reconcile to
past anchors (deletion reconcile's own age guard is a deliberate data-loss safeguard, not the rule
to relax here) [@unruh-gcal]. For each series node that is not itself present in this ingest's
snapshot, whose occurrences already exist as their own nodes, it sets the series' recurrence to
end one second before the first of those occurrences — a local-naive timestamp, never a bare date
(a date-only `until` reads as UTC midnight in JavaScript and would silently drop that day's later
occurrence) [@unruh-gcal]. The series node's own history — its past occurrences and whatever
resolutions were recorded against them — is left alone; only the forward-generating rule is capped.
The function is idempotent, and a once-doubled calendar heals on its next ordinary sync once this
fix is deployed, with no manual cleanup [@unruh-gcal].

**Matching a series to its occurrences deliberately crosses calendar ids.** The first version of
this fix (0.14.80) scoped the series-to-occurrence match to the calendar currently being synced,
which missed most of the real doubled pairs: one shared calendar commonly has *two different ids*
— one under the iCal link, another under the Google account it was switched to — so the stale
series node sits under an id no current snapshot uses at all. The fix (0.14.81) matches globally
instead: Google's own series ids (`recurringEventId`/`iCalUID`, carried as `gcal_series_uid` on
each occurrence, with Google's `<eventId>_<date>` instance-id shape as the fallback for events
synced before this field existed) are globally unique, so matching a series to its own occurrences
across calendar ids cannot conflate it with another calendar's events [@gcal-source-js]
[@unruh-gcal]. Deletion reconcile itself stays scoped per-calendar — only the series-capping match
widened.

**Provenance stays visible once an item is synced (0.14.84).** Before this, a ward-initiated
`schedule_delete` on a synced item appeared to work, then quietly came back on the next sync —
indistinguishable from a bug until the ward learned the item was gcal-managed. `schedule_find` now
marks a synced item with the same 📅-plus-calendar-name marker the temporal briefing already used
(`gcalMarkerFor`, shared from `temporal-format.js` rather than re-implemented), and `schedule_delete`
refuses a synced item outright, naming the two things that actually work instead: resolving it as
cancelled (so it clears from the live board without fighting the next sync), or deleting it in
Google Calendar directly [@temporal-format-js] [@unruh-gcal]. This refusal applies to every caller,
including a registered villager with schedule-write access, not only the ward.

## The temporal briefing display: pure derivation, safe to edit

The `[Temporal Context]` block that appears in every turn's prompt is built from Unruh's schedule graph via `buildTimeAnchorBlock()` in `relative-time.js`, then formatted for readability by `temporal-format.js` [@temporal-format-js] [@relative-time-js]. This display layer is pure derivation — all transformation, no new data — so changes to display hygiene, filtering, or formatting are safe to make without ward sign-off [@claude-md].

The display pipeline applies three filters and a dedup pass to the raw schedule events [@temporal-format-js]:

1. **Cancellation filter** — Cancelled items leave the briefing entirely. A cancelled event produces no line.
2. **Recency filter for resolved items** — Resolved items (status="completed" or "cancelled") show only if their `updated_at` is recent (within 12 hours). Old resolved items disappear from briefing after enough time has passed.
3. **Phase-marking and time formatting** — Non-current phases are marked with "· begins in …" / "· ended … ago" to distinguish them from active phases. Times are formatted via `formatLocalTime`, which salvages a wall-clock HH:MM from unparseable or legacy time strings (it drops timezone offsets and falls back to the time alone). This was added to handle pre-migration UTC-stored artifacts and buggy UTC-to-local conversions from earlier versions [@temporal-format-js] [@claude-md].
4. **Timed-item split** — Items with a specific time are split into "Still to come today" (today's tasks) vs "Coming days" (later dates), while all-day or time-unspecified items remain grouped together.
5. **Display-level dedup** — Exact duplicate detection at the display level (a separate pass from data-layer dedup). This handles cases like a Google-synced node plus a hand-added identical task showing up in both the schedule and a manual entry — one is shown, duplicates are suppressed [@temporal-format-js].

All of these are transformation-only; no events are deleted or modified in the underlying data. The Temporal Context block is a view, not a mutating operation. A change to any of these filters is safe for the same reason weather display changes are safe: it is pure code-side derivation, not a decision point that changes the Familiar's reasoning [@claude-md].

## A second line in the same anchor: which model answered (0.14.85)

`buildTimeAnchorBlock` takes a `selfLine` parameter that rides in the same `[Now]` block as the
schedule-derived lines above, but it is not schedule data at all — it is a fact about the turn's
own execution, built by a separate module, `src/diagnostics/model-signal.js`
[@relative-time-js] [@model-signal-js]. The app knows which model answers every turn; the model
running inside that turn structurally cannot tell from inside, the same way a person cannot
observe their own neurons firing. `modelSignal({ sessionKey, model, firstTurn })` states it
instead, in code, so the fact never has to be guessed or narrated: "I'm running on X." — plus
"That changed since my last turn here, which ran on Y." when the model differs from the one that
answered this conversation's previous turn, plus "This is the first turn of a new conversation."
on a fresh start with no prior assistant turn [@model-signal-js].

This exists because the self-rule inventory behind [Plain facts about limits, never a
verdict](../decisions/plain-facts-about-limits) turned up two self-observations the Familiar had
adopted without the app ever confirming either one: "I cannot verify my own engine from inside"
and "after a context crash or model swap, I check my memory before speaking." Both were true
guesses about a fact the app already had and had never said. `modelSignal` closes the gap the
same way the rest of [Exact values are code's job](../decisions/exact-values-in-code) does:
code states the exact value once, and the model is left to interpret it rather than reconstruct
or hallucinate it.

The "changed since last turn" comparison needs a place to remember the previous answer across
turns, so `tomes/.last-model.json` stores the last model seen per session id, capped at 200
tracked sessions (oldest-by-timestamp evicted first) [@model-signal-js]. The key is the bare
session id, not a per-surface key, because a conversation shared between the web client and
Discord through [Unified ward sessions](session-unification) is one conversation — a different
model answering on the other surface is a real change worth naming, not a false positive from
treating one conversation as two [@model-signal-js]. A state-file read/write failure never blocks
the turn: the function logs a warning and simply drops the "changed" half of the line rather than
throwing [@model-signal-js].

`selfLine` is computed and threaded into `buildTimeAnchorBlock` at both places a live turn is
assembled — `server.js`'s `/api/chat` (covering web and voice) and
`src/discord/discord-gateway.js`'s live Discord turn handler — rather than only on one surface
[@server] [@discord-gateway-js], following the same cross-surface-mirroring discipline
[Core prompts and multi-surface assembly](core-prompts) records the cost of skipping.

## Related

- [Noticing](noticing) — reads the `source:'promise'` and other intentions this page describes
  via its due-intention wake condition, and its cool-down fix is the read-side half of the
  promise-catch fix above.
- [Phylactery](phylactery) — the canonical store Unruh deliberately sits outside of.
- [Safety spine](safety-spine) — how threat level, silence-triage, and escalation are wired
  together downstream of Unruh's data.
- [Exact values are code's job](../decisions/exact-values-in-code) — the general principle
  the local-naive time model is one instance of.
- [Naming Thalamus: mediator, not generator](../decisions/thalamus-naming) — the founding
  conversation Unruh's design (under the working name temporal-core) grew out of alongside
  Thalamus.
- [Autonomous loops](autonomous-loops) — the pondering loop's tiered cadence, the shipped
  alternative to a fixed-interval checklist.
- [Engineering conventions](../reference/engineering-conventions) — the cross-language MCP
  contract bug class the bookmark-resurfacing gap above is the worked example of, and the
  permanent gate that now catches a missing or misnamed tool call before it ships.
- [liveTurn is scoped to the ward's own turns](../decisions/live-turn-scoped-to-ward) — the
  `thalamus.enrich()` flag whose reconciliation half writes to Unruh's ward-scoped state
  (`session_mark_handoff_consumed`, `interest_demote_standing`), and why it must never fire on a
  non-ward turn.
- [Plain facts about limits, never a verdict](../decisions/plain-facts-about-limits) — the
  self-rule inventory that surfaced the gap `selfLine`/`modelSignal` closes.
- [Core prompts and multi-surface assembly](core-prompts) — the cross-surface mirroring
  discipline (a capability wired on only one surface silently vanishes on the rest) that
  `selfLine`'s web-and-Discord wiring follows from the start.
- [Unified ward sessions](session-unification) — why `modelSignal` keys its stored state on the
  bare session id rather than per surface.
- [Temporal assurance](../concepts/temporal-assurance) — `event-alerts.js`'s unprompted
  lead-time "coming up" ping, which a tied reminder can now stand in for.
- [Limits on what the Familiar sees need the ward's sign-off](../decisions/context-limits-need-ward-sign-off)
  — the standing rule the schedule-availability default-window gap above is a late instance of.
- [Pondering](pondering) — the reflection tick that reads the bring-up tally the said-check
  section above produces, and the sitting mechanism `free_time` projects graduate into.
- [Villager proactive context](villager-proactive-context) — where a `say`-closing intention
  that turns out to be really for someone else can move, carrying a trace of where it went.
- [Tool usage audits follow the cue, not the tally](../decisions/tool-usage-audits-follow-the-cue)
  — the general rule the 0.14.199 checklist/calendar-owner/forecast-grading release above is the
  worked example of.
