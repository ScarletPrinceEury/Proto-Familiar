---
title: Autonomous Loops
topics: [architecture, autonomous-loops]
sources:
  - id: claude-md
    type: file
    path: CLAUDE.md
  - id: architecture-doc
    type: file
    path: docs/architecture.md
  - id: content-regate-loop
    type: file
    path: src/memory/content-regate-loop.js
  - id: media-retention-loop
    type: file
    path: src/vision/media-retention-loop.js
  - id: server-js
    type: file
    path: server.js
  - id: app-js
    type: file
    path: public/app.js
  - id: tracker-projection-loop-js
    type: file
    path: src/schedule/tracker-projection-loop.js
  - id: tome-tagging-loop-js
    type: file
    path: src/tomes/tome-tagging-loop.js
  - id: tick-guard-js
    type: file
    path: src/util/tick-guard.js
  - id: turn-log-js
    type: file
    path: src/diagnostics/turn-log.js
  - id: gcal-pushes-js
    type: file
    path: src/gcal/gcal-pushes.js
    note: "the two-step push gate and undo record for native Google Calendar write-back"
  - id: confirm-codes-js
    type: file
    path: src/util/confirm-codes.js
  - id: model-log-js
    type: file
    path: src/diagnostics/model-log.js
  - id: cache-rates-js
    type: file
    path: src/diagnostics/cache-rates.js
---

# Autonomous Loops

Autonomous loops are background workers that run alongside Proto-Familiar's HTTP server and
act without a human request — checking in during silence, firing a reminder, drifting off to
ponder an interest, syncing a calendar, curating an old voice clip, reconciling a tracker's
projected schedule nodes. CLAUDE.md counts fourteen of
them, each booted in `server.js`'s `app.listen()` callback and each stopped from the
SIGTERM/SIGINT/SIGHUP handler so a clean shutdown can await any in-flight tick [@claude-md]
[@architecture-doc]. Loops exist
because the Familiar is designed to be a companion who can reach out, not a request-response
tool — see [Proactivity over caution](../decisions/proactivity-over-caution) for why that
design choice is treated as safety-critical rather than a nice-to-have. The reminders and
event-alert loops specifically are the delivery mechanism for
[temporal assurance](../concepts/temporal-assurance): reaching out unprompted is the whole
point, not an optional enhancement over a passive calendar view.

## The shared contract

Every loop follows the same shape, stated in CLAUDE.md as a rule rather than a habit
[@claude-md]:

- **A settings toggle plus a hard `PROTO_FAMILIAR_*_DISABLED=1` environment off-switch**,
  shipped in the same commit as the loop itself — "we can add the switch later" is not an
  acceptable state to ship in [@claude-md].
- **Independent failure.** A loop crashing, or a peer it depends on being down, must never
  surface as an error in the human's live conversation. `enrich()`'s `Promise.allSettled`
  fan-out and `executeToolCall()`'s never-throw contract are the mechanisms underneath this
  guarantee — see [Architecture](../architecture) for how thalamus and cerebellum enforce it
  [@claude-md].
- **Reentrancy guards and a graceful stop.** A loop tracks whether a tick is in flight and a
  `stop*()` call awaits it rather than killing it mid-write. Since 0.14.67-alpha all fourteen
  loops share one guard, `createTickGuard()` in `src/util/tick-guard.js`, instead of fourteen
  hand-written copies of the same flag — it adds a watchdog that releases a tick stuck on an
  unbounded await (an MCP call, a tool, a file lock) so the loop keeps going instead of stopping
  for good [@tick-guard-js]. See [Stall resilience](stall-resilience) for the watchdog itself,
  the per-loop timings, and the matching bound on every provider call these loops make.

## The loops

| Loop | File | Cadence | Default | Off-switch |
|---|---|---|---|---|
| Pondering | `pondering-loop.js` | tiered by interest weight + threat (30min–6h) | on | `PROTO_FAMILIAR_PONDERING_DISABLED=1` |
| Reminders + event alerts | `reminders-loop.js` + `event-alerts.js` | 30s poll | on | `PROTO_FAMILIAR_REMINDERS_DISABLED=1` / `PROTO_FAMILIAR_EVENT_ALERTS_DISABLED=1` |
| Silence triage | `silence-triage-loop.js` | 5min, LLM-set cool-down | on | `PROTO_FAMILIAR_TRIAGE_DISABLED=1` |
| Warm reach-out | `reachout-loop.js` + `reachout.js` | 10min, ~2h cool-down | on | `PROTO_FAMILIAR_WARMTH_DISABLED=1` |
| Noticing | `noticing-loop.js` + `noticing.js` | self-paced via `set_next_check`, clamped 5min–6h | on | `PROTO_FAMILIAR_NOTICING_DISABLED=1` |
| Discord gateway | `discord-gateway.js` | 30s supervisor | on (idles without a bot token) | `PROTO_FAMILIAR_DISCORD_DISABLED=1` |
| Memorization | `memorization.js` | 5s queue drain | on | `PROTO_FAMILIAR_MEMORIZE_DISABLED=1` |
| Memory sweep | `memory-sweep-loop.js` | 10min | on | `PROTO_FAMILIAR_MEMORY_SWEEP_DISABLED=1` |
| Tome → Phylactery graduation | `tome-graduation-loop.js` | 30min | **off** | `PROTO_FAMILIAR_TOME_GRADUATION_DISABLED=1` |
| Needs tracking | `needs-tracking-loop.js` | 30min | **off** | `PROTO_FAMILIAR_NEEDS_TRACKING_DISABLED=1` |
| Google Calendar sync | `gcal-sync-loop.js` | 60s base tick, ward-configurable interval | **off** | `PROTO_FAMILIAR_GCAL_DISABLED=1` |
| Content re-gate | `content-regate-loop.js` | 30min | **off** | `PROTO_FAMILIAR_CONTENT_REGATE_DISABLED=1` |
| Media retention | `media-retention-loop.js` | ~6h | on | `PROTO_FAMILIAR_MEDIA_RETENTION_DISABLED=1` |
| Tracker projection | `tracker-projection-loop.js` | 30min | on | `PROTO_FAMILIAR_TRACKER_PROJECTION_DISABLED=1` |
| Tome note tagging | `tome-tagging-loop.js` | 10min, batch of 12 | **off** | `PROTO_FAMILIAR_TOME_TAGGING_DISABLED=1` |

Tracker projection (T-C.3a) is the most recently added loop: it drives one atomic Unruh reconcile
per tick (`tracker_project`) that mints, updates, and resolves the ward-private schedule nodes
behind [Trackers](trackers)' pantry-expiry reminders and menses hold windows — see that page for
the node shapes, the dedup rules, and why neither node kind is ever composed into the Familiar's
own toolset [@tracker-projection-loop-js]. Content re-gate and media retention preceded it, both
from later milestone work (content-gating Phase B and the voice milestone's Pass 4 respectively),
and are easy to miss when skimming `server.js`'s boot list because they are opt-in or slow-ticking
rather than chat-path-adjacent [@content-regate-loop] [@media-retention-loop]. Content re-gate re-tags
the ward's own existing private facts against the content-sensitivity scheme in
[Content-based memory gating](content-gating) once the ward opts in via "Review my private notes
for content-sharing," batching an LLM judgment over facts written before that gate existed and
writing every change to a disclosure notice the ward reads [@content-regate-loop]. Media
retention curates aged voice clips on a ~daily cadence, deciding only whether the *sound* of an
old exchange is kept — the transcript always survives — so a wrong "let go" costs disk, not
memory [@media-retention-loop]. Like every loop that reads threat state, it defers during a live
call and at moderate-or-higher threat, because the crisis machinery owns that moment; see
[Safety spine](safety-spine). Tome note tagging is the newest opt-in loop (0.14.92): it reviews a
batch of tome entries that have no share tag yet and decides, per entry, whether the content is
the Familiar's own ("self"), a memory-style `topic:level` tag, or held private, so
[Tomes and keyword lore](tomes-and-lore)'s room gate has something to filter on for entries
written before that gate existed [@tome-tagging-loop-js].

(Sourced from CLAUDE.md's "Autonomous loops" section and `docs/architecture.md`'s
autonomous-loop boot list [@claude-md] [@architecture-doc]. Stewardship and the weekly
routine review are related but are *not* standalone loops: stewardship rides `enrich()` on
every chat turn, and the routine review rides an existing pondering reflection tick, rather
than owning a `setInterval` of its own [@architecture-doc].)

## Loops that write to the canonical self default off

Tome graduation and needs tracking are opt-in because they write to
[Phylactery](phylactery), the canonical self — the milestone note in CLAUDE.md treats writes
to canonical state as requiring an explicit ward decision, not a shipped default
[@architecture-doc]. See [Tomes and keyword lore](tomes-and-lore) for what a Tome is and why
the self-documenting Familiar Manual tome ships `graduationExempt` so this loop never sweeps
its entries into Phylactery. Google Calendar sync is opt-in for a related but distinct reason: it is
the one loop that can eventually reach an external service the ward's real calendar depends
on, and its write-back path (`schedule_push_to_google`) is gated behind its own separate
opt-in on top of the loop being enabled at all [@architecture-doc].

**Write-back is a confirm-then-act gate, not a single call (0.14.162).** The first call to
`schedule_push_to_google` adds nothing: `pushGate` returns what would be added plus a short,
one-time code tied to that specific schedule item and good for 30 minutes; only a second call
carrying that code performs the native add [@gcal-pushes-js]. Every entry added this way is
tagged in the Google event itself (`extendedProperties.private.protoFamiliar`) and logged in
`tomes/.gcal-pushes.json`, and a new `schedule_remove_from_google` reads that record to delete
only entries the Familiar added — anything already on the ward's calendar, or added through a
CLI import before the record existed, is left untouched, because the record is the only source
of truth for "did I put this there" [@gcal-pushes-js]. This shipped after the tool itself had
briefly sat in the fixed, always-present part of a turn's tool list and a provider's own
name-bending turned three calls meant for the ordinary `schedule_edit` tool into three real
calendar writes in one day; see [A tool that reaches outside the app never rides the fixed tool
list](../decisions/external-effect-tools-never-fixed) for that incident and the placement rule it
produced, and [Tool surfacing and provider-safe ceiling](tool-surfacing) for the name-bending
mechanism itself. The one-time-code primitive this gate introduced (`issueCode`/`takeCode`) was
pulled out into its own module, `src/util/confirm-codes.js`, in 0.14.165-alpha [@confirm-codes-js]
and is now the same two-call shape [Batch deletes](../reference/batch-deletes) uses for
`schedule_delete_many`/`intention_drop_many`/`memory_delete_many`, rather than a second
hand-rolled code scheme.

## Loops that defer to crisis handling

Warm reach-out, needs tracking, and tracker projection all stand down entirely once the ward's
threat tier reaches moderate or higher, so none of them compete with silence-triage for the
moment that matters — a pantry-expiry banner is exactly the kind of low-stakes nudge that must
never fire into a crisis [@architecture-doc] [@tracker-projection-loop-js]. This is deliberately the opposite failure direction from the
incident recorded in
[Proactivity over caution](../decisions/proactivity-over-caution) — deferring a
companionship signal in favor of the crisis loop is adding caution in a place that costs
nothing, not the "bias toward staying quiet" pattern that caused real harm when it leaked
into the *safety* decision itself.

Noticing is the deliberate exception: it is ward-signed to **not** stand down at elevated
threat, on the reasoning that an aging [intention or round](unruh) or a widening
contact gap is "especially useful" to surface exactly when things are hard, not something to
suppress [@claude-md]. Threat
still shifts its *register* — moderate-or-higher renders a tier line in the deliberation prompt,
and a genuinely alarming read is handed to triage rather than answered with a casual reach-out —
but the turn itself is never skipped. Because it acts on the ward's safety-adjacent surface, any
change to when or whether noticing acts requires the same sign-off as the triage files
[@claude-md]. See [Noticing](noticing) for the architecture of outcome tracking, the anti-nag ledger that prevents repeated asks, and the role-fix that ensures the Familiar's own reflection is framed as entity-as-subject rather than being operated.

## Shared self-observation: the wait-streak line

Warm reach-out, silence triage, the Discord gateway's ambient presence block, and — since
Initiative Pass 4 — noticing all consume the same small module, `wait-streak.js`, rather than
each tracking their own sense of "how long has it been since I acted." It is not itself a loop —
it has no `setInterval` of its own — but a persistent counter that each of those loops'
deliberation ticks reads from and writes to, recording only waits and resets that were an
explicit, offered choice [Wait-streak experiment](../decisions/wait-streak-experiment). Noticing
tags its entries `source:'noticing'`: a proactive act resets the streak, a stand-down increments
it, the same contract the wait-streak decision page defines for the original three consumers. It
exists because an earlier
version of the warm reach-out prompt asserted "nothing is wrong" as an axiom on every tick, which
let a real two-day silence read as fine by definition; the decision page covers both that prompt
fix and the counter it motivated.

A second, similarly loop-less module rides below the same silence line in the warm reach-out
prompt: `contact-baselines.js` derives median/p90/longest contact gaps per ward-local
weekday-class from session logs and reports nothing until roughly two weeks of history exist —
see [Contact-rhythm baselines](../decisions/contact-rhythm-baselines) for the conservative
ward-contact signal and the honesty rule that gates it.

## User-visible observability: the Diagnostics panel (0.11.77)

Loops fail silently by design — the shared contract above requires it — but that leaves the
ward with no way to tell a genuinely quiet Familiar from one whose loop died. The 2026-09
audit's fix was to surface what previously only `curl` could see: Sidebar → Diagnostics →
"Is my Familiar alive?" opens a modal that reads `GET /api/health`'s `loops` object (one entry
per self-pacing background worker: pondering, noticing, reachout, memory sweep, Google
Calendar sync, page watch) and renders a status dot per loop, plus tabs over the five event
logs that were previously reachable only as raw JSON routes — `/api/noticing-events`,
`/api/reachout-events`, `/api/triage-events`, `/api/page-watch-events`, and
`/api/discord-writes` [@server-js] [@app-js]. `/api/health`'s own comment states the intent
plainly: a dead loop should read as `false` in this panel, not as calm silence [@server-js]. A
loop with no recent entries in its log is the ward-visible signal that something needs
attention, distinguishing "nothing has happened" from "nothing can happen."

A sixth tab, **Tool turns**, joined the panel in 0.14.74-alpha for a different kind of honesty
check: not whether a background loop is alive, but whether a live chat turn's tool calls are
real. `src/diagnostics/turn-log.js`'s `logTurn` appends one JSON line per turn to
`logs/turn-tools.jsonl` (rotated past 2 MB to `turn-tools.1.jsonl`), recording the tools offered
that turn and, per round, the finish reason, the calls the model sent, whether each round's
calls actually `ran` or were `dropped` (a round whose calls arrived without
`finish_reason: 'tool_calls'` is treated by the loop as the final answer, so those calls never
run), and any call the model wrote out as literal text instead of invoking (`textToolCalls`,
0.14.86) [@turn-log-js]. `GET /api/turn-diagnostics` reads the log back through `readTurns`,
newest first [@turn-log-js] [@server-js]. It is diagnostics-only — it never touches the turn and
never throws — with its own hard off-switch, `PROTO_FAMILIAR_TURN_LOG_DISABLED=1` [@turn-log-js].

It exists to answer a question the rest of the panel can't: in the first identity review the
Familiar kept reporting tool calls that had never run, and nothing on disk could say whether it
never called them, called a tool it didn't have that turn, or called one the loop then dropped.
This log is what made the question answerable, and it is the evidence behind the fix
[Engineering conventions](../reference/engineering-conventions)'s collapseToolTurns section
explains — the turn log showed real single-call turns interleaved with turns that ended in zero
tool calls yet whose reply still claimed one ran. See
[Tool surfacing and provider-safe ceiling](tool-surfacing) for the tool roster the same release
added as the other half of that fix.

## A line per request, and how well each provider's cache is doing (0.14.177, 0.14.193)

The turn log (above) records totals per *turn* — useful for "did this turn's tools run," not for
"which specific request missed the provider's cache and why." Providers keep the start of a
request cached for a few minutes, and a cache miss makes the rest of that request several times
as expensive; with only turn-level totals, a miss could not be traced back to its cause.
`src/diagnostics/model-log.js` appends one line per request to `logs/model-calls.jsonl` (rotated
past 4 MB): tokens and cached tokens (`null` when the provider did not say, which is a different
fact than `0`), how much of the request is identical from the start to the last request from the
same place and the first part that changed, how long ago that last request was, and what else hit
the same provider in between or at the same time — sizes and hashes only, never message text
[@model-log-js]. `GET /api/model-calls` and a "Model requests" tab in Loops & logs read it back.
Off with `PROTO_FAMILIAR_MODEL_LOG_DISABLED=1` (also self-disabled under the test runner, so a
test's pretend requests never land in a real install's log).

**Two cache rates, because one number conflates two different things.** `cache-rates.js`'s
`cacheRates(rows)` computes, per provider and per day over the last seven days: `share`, how much
of everything sent came from the cache (which also drops when a request was simply new, nothing a
provider can help), and `kept`, the same ratio but only over the tokens that were actually
identical to the last request from the same place within five minutes — the portion the provider
*could* have served from cache [@cache-rates-js]. `kept` is the number to compare providers by,
specifically because `share` penalizes a provider for genuinely new conversation the same as it
penalizes a real cache miss. A request the provider did not report a cache figure for is counted
toward the request total but not toward either rate. The request list itself also reads the
rotated log file, not just the current one, so a rate or a request view taken right after a
rotation is not left looking nearly empty.

A better cache rate does not stretch every plan. NanoGPT counts some large models' input tokens
twice against its weekly allowance (`subscription.inputTokenMultiplier` in its public model list),
cached or not.

## Related

- [Stall resilience](stall-resilience) — the shared tick-guard watchdog above, the matching bound
  on every provider call a loop tick makes, and the two HTTP-side fixes (client disconnect,
  crash-proof routes) from the same resilience pass.
- [Tool surfacing and provider-safe ceiling](tool-surfacing) — the tool roster the turn log's
  sibling fix added, and the module-placement incident the turn log's diagnosis also exposed.
- [Noticing](noticing) — the autonomous loop that surfaces aging commitments and overdue events, the no-nag ledger, and how it integrates with entity-as-subject framing.
- [Pondering](pondering) — the autonomous thought loop, its cadence, and the `read_pondering` tool.
- [Trackers](trackers) — the pantry-expiry and menses projection nodes the tracker-projection loop reconciles, and why neither is composed into the Familiar's own toolset.
- [Safety spine](safety-spine) — the crisis-detection and escalation machinery
  silence-triage sits on top of.
- [Content-based memory gating](content-gating) — the sensitivity scheme content re-gate
  re-applies to facts written before it existed.
- [Voice](voice) — the milestone media retention shipped as part of, and the disk-footprint
  budget it protects.
- [Proactivity over caution](../decisions/proactivity-over-caution) — why these loops default
  to acting rather than waiting.
- [Wait-streak experiment](../decisions/wait-streak-experiment) — the warm reach-out prompt fix
  and the shared self-observation counter described above.
- [Contact-rhythm baselines](../decisions/contact-rhythm-baselines) — the computed sense of
  normal contact rhythm that rides below the wait-streak line in the same prompt.
- [Engineering conventions](../reference/engineering-conventions) — the graceful-degradation
  and versioning rules that every loop above is written to follow.
- [Batch deletes](../reference/batch-deletes) — the two-call confirm shape
  `confirm-codes.js` generalizes to, shared with `schedule_delete_many`,
  `intention_drop_many`, and `memory_delete_many`.
- [Per-feature model routing](../decisions/per-feature-model-routing) — how several of these
  loops (pondering, triage, warm reach-out, tome graduation) each resolve their own LLM
  connection independent of the ward's chat connection.
- [Local process over VM/Docker sandboxing](../decisions/local-process-over-vm-sandboxing) — why
  these loops all run inside one continuously-running Node process rather than a separate
  always-on listener waking heavier components lazily.
- [Self-originated interest and the `me` register](../decisions/self-originated-interest-and-me-register) —
  the 2026-09 audit that also shipped the Diagnostics panel described above.
