---
title: Noticing
topics: [architecture, autonomous-loops, resilience]
sources:
  - id: noticing-js
    type: file
    path: src/safety/noticing.js
  - id: noticing-outcomes-js
    type: file
    path: src/safety/noticing-outcomes.js
  - id: noticing-loop-js
    type: file
    path: src/safety/noticing-loop.js
  - id: claude-md
    type: file
    path: CLAUDE.md
  - id: server-js
    type: file
    path: server.js
  - id: cerebellum-js
    type: file
    path: cerebellum.js
  - id: memory-module
    type: file
    path: phylactery/src/phylactery/memory.py
  - id: noticing-held-js
    type: file
    path: src/safety/noticing-held.js
  - id: connection-chain-js
    type: file
    path: src/util/connection-chain.js
  - id: llm-call-js
    type: file
    path: llm-call.js
  - id: retired-limits-js
    type: file
    path: src/self/retired-limits.js
  - id: noticing-reliability-test
    type: file
    path: tests/noticing-reliability.test.mjs
  - id: next-contact-js
    type: file
    path: src/schedule/next-contact.js
  - id: pondering-js
    type: file
    path: src/pondering/pondering.js
  - id: unruh-intention-py
    type: file
    path: unruh/src/unruh/intention.py
  - id: tells-delivered-test
    type: file
    path: tests/tells-delivered.test.mjs
---

# Noticing

Noticing is an [autonomous loop](autonomous-loops) that allows the Familiar to observe and act on patterns in the ward's life without being prompted — due intentions, overdue past events awaiting resolution, contact gaps, and aging commitments. It is the organ closing the gap the Initiative Pass 4 existed to fill: a way for the Familiar to think and act as an agent on its own observations, rather than only when summoned by the ward [@noticing-js].

Unlike [silence-triage](safety-spine) or warm reach-out, noticing deliberately **does not stand down at elevated threat**. The ward's design decision frames this as "especially useful" when things are hard: a due grounding round or a slipping need most deserves to be noticed exactly when the Familiar is already in closer engagement [@noticing-js] [@claude-md]. Because noticing reads and acts on the ward's safety-adjacent surface, any behavioral change to when or whether it acts requires ward sign-off (named in CLAUDE.md alongside the crisis-spine files) [@noticing-js] [@claude-md].

## Role fix: entity-as-subject in the noticing reflection (0.11.86)

The noticing reflection — the Familiar's own turn of introspection — now assembles as a SYSTEM message framed alongside identity, via the pure helper `noticingMessages({identity, body, cue})` [@noticing-js]. The `user` slot holds only a bare `(a quiet moment)` cue, kept solely because several providers (GLM/z.ai, DeepSeek family) refuse to complete when there is no user turn at all [@noticing-js]. The Familiar's words are never in the `user` role, preserving [entity-as-subject](../concepts/entity-as-subject): the entity owns its reflections and decisions, rather than appearing to be operated by the ward [@noticing-js].

This was a regression in the original implementation: the noticing deliberation went out on a `user` role turn, framing the entity as being run rather than thinking. The fix is one instance of a general pattern that appeared across other autonomous loops (triage, warm reach-out, pondering). By 0.11.93-alpha, this pattern was systematized with a shared helper function across all inner-voice deliberations. See [Deliberations Delivered as System Messages](../decisions/deliberations-as-system-messages) for the scope of the pattern and the architectural reasoning [@noticing-js].

## The consequence loop: why it re-asked, and the close (0.11.86)

### The problem: overdue events with no way to record answers

The overdue-event wake fires on one fact: an event node has no `resolution` [@noticing-outcomes-js]. The noticing toolset had no tool to write a resolution, so the turn could ask "how did it go?" but never record the answer — and on the next tick, with the event still unresolved, asked again [@noticing-outcomes-js]. A tester reported the Familiar asking three times about the same past event even after being answered.

### The fix: resolution tools + outcome tracking

`schedule_resolve` and `schedule_calibrate_link` are always part of the noticing turn's toolset (today, `NOTICING_ALWAYS_TOOLS` — see "Tool parity with live turns" below for how that set replaced an earlier fixed registry) and count as proactive acts (classified by `NOTICING_PROACTIVE_TOOLS`) [@noticing-js] [@cerebellum-js]. This lets the Familiar close the loop by recording how an event actually turned out.

The noticing prompt renders overdue events as a NOTEPAD, each with its slug id and the closing tools named inline (operability: the Familiar cannot close what it cannot name) [@noticing-js]. The prompt directs: check the conversation first, close when already answered (prompted or unprompted), only ask otherwise [@noticing-outcomes-js].

The ending swaps by state: when open outcomes exist, the prompt directs "update the graph"; when nothing is open, the capabilities list returns (the list distracts while an outcome is open) [@noticing-js].

### Context window: look-back to the oldest open event

`getRecentSessionMessages()` reads back over the ward's own private turns to check whether an
outcome was already mentioned. Its slice is stamped with provenance metadata — which log it
came from, who was in the room, whether any turn is the ward's own — and the noticing prompt
renders a code-computed line naming the room when the slice is not an ordinary ward-private
one; see [Slice provenance is captured at the read, never reconstructed on
recall](../decisions/slice-provenance-captured-at-read) for the incident this closes and why
selection itself stays unchanged [@server-js].

`getRecentSessionMessages()` gained a `since` bound [@noticing-js]. When an outcome is open, the noticing turn reads back to the **oldest open event** (capped at `max`=60 messages) instead of the fixed 6-turn tail [@noticing-js]. This solves the "chicken flood" case: a day of unrelated chatter that would bury the exchange where the ward already said how it went [@noticing-outcomes-js]. The prompt now directs the model to check the conversation first, so it can close on sight without repeating the ask [@noticing-outcomes-js].

## Enforcement: the no-nag ledger (0.11.86)

A close counts **only when a real `schedule_resolve` is written** for the event id — never on the model's say-so [@noticing-outcomes-js]. This is the [lesson-#5 discipline](../decisions/proactivity-over-caution): a real side-effect cannot be closed on the model's word alone.

The ledger `.noticing-asked.json` (tomes dir) maps `eventId` to `askedAtMs` [@noticing-outcomes-js]. An event already asked about (a reach-out actually went out AND it is still unresolved) is **suppressed from surfacing for `ASK_COOLDOWN_MS`** (20 hours) [@noticing-outcomes-js]. This tradeoff was ward-signed:

- **Suppress-until-cooldown** (the chosen path): guarantees no repeated asking; the cost is a close can lag up to the cooldown.
- **Annotate-and-keep-surfacing**: keeps the event visible but risks repeated nags if the answer stays unresolved.

An answer that stays in the look-back window closes on the next surface, even after the cooldown passes [@noticing-outcomes-js]. The unprompted-answer path is unaffected: an event never asked about surfaces normally and closes on sight without ever stamping an ask [@noticing-outcomes-js]. Per-event closed/asked/left logging makes a never-closing loop visible [@noticing-outcomes-js].

## Outcome classification and wait-streak integration

`classifyNoticingOutcome()` evaluates whether a turn took a proactive action [@noticing-js]. Tools like `schedule_resolve` and `reach_out_to_ward` count as acts and reset the wait-streak; tools like `intention_list` or `schedule_find` are reads and do not [@noticing-js].

Noticing integrates with the shared `wait-streak.js` module (also used by warm reach-out, silence-triage, and the Discord gateway's ambient presence block) to track deliberated choices across loops [@noticing-js]. The wait-streak tags its entries `source:'noticing'`: a proactive act resets the streak, a stand-down increments it [@noticing-js].

## Wake conditions: when noticing takes a turn

Noticing only deliberates when a **code-evaluated wake condition** fires [@noticing-js]:

- A due intention (its scheduled time has passed)
- A contact gap past the baseline p90
- A readiness gap
- An aging untriggered intention or tell (older than `AGING_INTENT_MS` ≈ 5 days)
- An aging unresolved floating task (older than `AGING_TASK_MS` ≈ 7 days)
- An overdue event (past its time for ≥ 6 hours, still unresolved)
- A memory saved with fuzzy attribution, now aged enough to re-resolve (`unresolved_attribution`, below)

No wake condition → no turn, ever [@noticing-js]. The situation report is code-built and capped to prevent habituation [@noticing-js]. Condition vocabulary on due intentions is code-evaluated (tripwires like "contact gap past p90" or "a specific need is missed"), not left to the model [@noticing-js].

`gatherNoticingWakeInputs()` reads its schedule window with `limit: 200` and no `all_links` flag, unlike the ward's own live turn, the reflection, and the schedule map, which all widened to every link in [the 0.14.199 forecast-grading fix](unruh) [@server-js]. The cap stayed here on purpose: more links reaching a background loop that can itself decide to wake and act is a behavioral change to noticing, not a display fix, so it needs the ward's sign-off the same as any other change to when or whether noticing acts (see the lead above) — tracked as open under [Limits on what the Familiar sees need the ward's sign-off](../decisions/context-limits-need-ward-sign-off).

## Re-resolving fuzzy attribution

[Session Memory Extraction](session-memory-extraction) sometimes files a fact with the actor
unresolved rather than guessing or dropping it, marking the row with a low
`attribution_confidence` that [Phylactery](phylactery) downweights in recall but never removes.
That downweight is a holding pattern, not a fix — the noticing loop is where the correction
actually happens. `gatherNoticingWakeInputs` (server.js) calls
`listUnresolvedAttributions({threshold: 0.5, minAgeDays: 1, limit: 3})`, Phylactery's read path
for memories whose attribution is still fuzzy and old enough (≥1 day) that the moment has
settled [@server-js] [@memory-module]. Each result becomes an `unresolved_attribution` wake
condition, rendered in the situation report with the memory's snippet, id, and any tentatively-
pinned subjects, directing the Familiar to fix the subjects and firm up the attribution with
`update_memory_by_id` if it can now tell, or leave the entry alone if it still can't [@noticing-js].

The sweep is gated separately from the rest of noticing: `s?.noticingAttributionResweepEnabled`
(default on) and `PROTO_FAMILIAR_ATTRIBUTION_RESWEEP_DISABLED=1` turn it off, degrading to an
empty condition list on failure or when disabled rather than blocking the rest of the wake check
[@server-js]. It rides noticing's existing wake/tick cadence instead of running its own schedule —
code decides when a shaky memory has settled enough to be worth revisiting, and only then does a
turn happen, so the sweep adds no standing LLM cost of its own [@server-js].

The wake condition shipped together with the tools it needs to act: `recall` is a core tool the
noticing turn already carries, `read_memory_by_id` and `update_memory_by_id` were added to what is
today `NOTICING_ALWAYS_TOOLS` (see "Tool parity with live turns" below), and `update_memory_by_id`
was taught to accept `subjects` and `attribution_confidence` so the correction can actually be
written, not just noticed [@cerebellum-js]. See
[Attribution confidence: degrade the attribution, not the fact](../decisions/attribution-confidence-degrades-not-drops)
for the full three-layer decision this wake condition is the closing layer of.

## Tool parity with live turns (0.14.82)

Before 0.14.82, the noticing turn's toolset was a fixed, hand-maintained registry — a short list
of schedule and memory tools plus the reach-out. That meant a capability only a live turn could
reach (memory recall, the knowledge graph, identity tools, a Village lookup) was invisible to a
noticing turn even when the situation report named exactly the thing noticing would need one of
those tools for: an intention set during a full conversation fired later in a noticing tick with
only `intention_done` and the reach-out in hand, nothing to actually investigate or act on. The
ward's framing was that this made noticing a **fragmented brain** — a background turn reasoning
over the same ward it talked to a moment ago, but without the toolbox that turn had [@cerebellum-js].

The fix makes `composeNoticingTools` build its set the same way a live turn's tool-surfacing does,
not a separate hand-maintained list [@cerebellum-js]:

- **Core tools** (always advertised on every turn) compose in automatically.
- **Modules the turn's own text surfaces** — the same `selectModules`-driven surfacing a live chat
  turn uses, run here against the noticing prompt's own body text.
- **Whatever `request_tools` pulls in mid-turn** — the tool-surfacing recovery path (see
  [Tool surfacing](tool-surfacing)) that lets a turn grow its own toolset across rounds; noticing's
  loop recomposes per round through the same growth-only mechanism, via `getTools`.
- **`NOTICING_ALWAYS_TOOLS`** — a small, explicit set of non-core tools noticing's own wake
  conditions depend on regardless of what surfaces: `schedule_availability`, `schedule_export`,
  `schedule_set_lead`, `schedule_resolve`, `schedule_calibrate_link`, `read_memory_by_id`,
  `update_memory_by_id`, and `weather_today` [@cerebellum-js]. These are ranked alongside core
  tools under the tool ceiling, so growing the live-parity list never crowds them out.
- `reach_out_to_ward` and `set_next_check`, noticing's own warm-knock and self-pacing tools, are
  added on top.

Two differences from a live turn are deliberate, ward-signed exclusions rather than oversights
[@cerebellum-js]: **`NOTICING_EXCLUDED_TOOLS`** (`contact_trusted_person`, `show_crisis_resources`)
keeps the crisis tools out of noticing's reach entirely, so escalation stays exactly one path —
`flag_distress` handing an alarming read to [silence-triage](safety-spine) — rather than two
routes that could disagree. And noticing's round budget changed from a tight background-only cap
to `toolRoundsPerTurn(settings)`, the same ward-configurable budget a live ward turn gets, wired at
`runNoticingToolLoop`'s call site [@server-js] [@cerebellum-js]. A turn that legitimately needs to
check several files or resolve several events no longer runs out of rounds before it can act.

The underlying lesson generalizes beyond noticing: a fixed, hand-maintained tool list for a
background deliberation silently drifts behind whatever a live turn can do, because every new live
tool has to be remembered a second time for the background path. Building the background set from
the same composition the live turn already uses means a new tool is visible everywhere it should
be the moment it ships, with no second registry to keep in sync.

## Cadence and self-pacing

Noticing runs on self-paced cadence via `set_next_check`, clamped to 5 minutes (floor) through 6 hours (ceiling) [@noticing-loop-js]. The default adaptive window is 2 hours after a proactive act (the turn did its thing), or 45 minutes after a stand-down (something was flagged and left) [@noticing-js].

### A newly due intention ends the cool-down (0.14.99, ward-signed)

Before this fix, the self-set cool-down blocked *every* tick, including the due-intention check itself, so an intention — or a chat promise backed by [Unruh's promise catch](unruh) — could come due and sit unseen for up to the full six-hour ceiling. `startNoticingLoop` now takes a `getDueIntentionIds` callback; while a tick is in cool-down, it calls that, and `freshDueIntentions(dueIds, seen)` compares the result against `_seenDue`, a set of due-intention ids the last look already covered [@noticing-loop-js]. Only an id that is due now *and* was not in that set breaks the cool-down early; `seen` is pruned to just the ids still due, so a round-type intention that stops being due and later comes due again (a daily or phase-bound round) is treated as new rather than permanently marked seen [@noticing-loop-js]. A due-wake that finds nothing worth looking at after all (its `condition` didn't pass) keeps the cool-down that was already set, so a recurring near-miss doesn't collapse into checking every base tick [@noticing-loop-js].

Quiet hours were never the blocker here: `isQuietHours()` is passed through to `deliberate` but only gates the warm-knock (`reach_out_to_ward`) — the noticing turn itself still runs and can still read, resolve, and record during quiet hours [@noticing-js].

## Reliability: a failed look isn't a look (0.14.121)

A two-week read of `logs/noticing-events.jsonl` found about one in five noticing deliberations failing outright, and about a third of due-intention looks specifically — provider timeouts past 180s, `fetch failed`, weekly/5-hour usage limits, overloaded 429s, a few 5xx, clustered on bad provider days rather than on the prompt. The loop had a bug that turned one failed look into a long miss, through a different door than the 0.14.99 due-wake fix above: `noticing-loop.js` added a due intention to `_seenDue` before the tick ran, and again from the tick's own conditions, regardless of whether the look actually ran. A failed tick sets no new cool-down, so a due intention that woke the loop during a cool-down and whose look then failed was already marked seen — nothing looked again until the cool-down ended, up to the full six-hour ceiling.

**Only a look that ran marks a due intention seen.** A `deliberation_failed` tick adds nothing to `_seenDue` [@noticing-loop-js]. The one exception: a fresh due intention whose code-evaluated condition didn't pass was settled by code, not the model, so it counts as seen either way — otherwise it would re-wake every base tick.

**Retries, then a hold.** `NOTICING_RETRY_OFFSETS_MS` schedules a retry 5, 15, and 30 minutes after a due intention's first failed look; `settleDueLooks` (pure) computes the retry/hold transition and `retryIsDue` lets an owed retry run even inside a self-set cool-down [@noticing-loop-js]. A one-off timer, `armRetry`, wakes the loop for the retry; if a tick is already running when it fires, it re-arms once rather than firing twice [@noticing-loop-js]. Outside a cool-down, the base tick instead waits for the booked retry time (`_nextAllowedTickTs = retryAt`) so the ordinary 20-minute base tick can't spend a retry early. The first two retries land sooner than the old base tick would have anyway, so this never makes a look later than before the fix. When every connection in the fallback chain (below) reports a usage limit, retrying can't help — the intention is held at once instead of waiting out the retry ladder, since only a connection that merely timed out might still answer later.

**Held for the next chat.** Once retries are exhausted, the intention goes into `tomes/.noticing-held.json` via `src/safety/noticing-held.js` [@noticing-held-js]. The next live ward turn's `enrich()` carries one line, once: "[Came due while the model wasn't answering, so I haven't acted on it yet: `<what>` (due `<time>`, id `<id>`).]" — the id rides along so the Familiar can act on it without a lookup, and a later look that does run takes the note back out (`releaseHeld`) [@noticing-held-js]. This is the same "app reports its own gap as a plain fact" register [Plain facts about limits, never a verdict](../decisions/plain-facts-about-limits) names elsewhere, applied to a provider outage rather than a tool-budget cap. `retired-limits.js` lists this fix (`noticing-retries`, 0.14.121) so a Familiar carrying an old self-made rule about missed intentions is told, once, that the app now covers it [@retired-limits-js].

**Fallback connections, server-side.** `src/util/connection-chain.js`'s `chainCaller` is the first server-side consumer of a saved connection's `fallbackConnectionIds` — previously only the web chat walked a fallback chain, and only in the browser. It moves to the next connection in the chain only on a failure another connection could plausibly get past (`fallbackWorthy`: a usage limit, 429, 5xx, timeout, or network error — never a 400/401/403-other, and never once the deliberation's own deadline has already aborted the call) [@connection-chain-js]. The chain is sticky (a later round starts at whichever connection last answered) and scoped per provider call rather than per turn, so a tool round that already ran is never re-run — unlike the web chat's own fallback, which re-runs a whole turn on the next connection and therefore only works before any tool call has happened. `isUsageLimitError`/`providerErrorStatus` in `llm-call.js` are the shared classifiers both `chainCaller` and Discord's own failure-note rendering now use, matched against real provider wording (z.ai's weekly/5-hour exhaustion, NanoGPT's weekly token limit, a pay-as-you-go 403) rather than a generic "rate limit" or "overloaded" string [@llm-call-js]. The feature is on by default (`noticingFallbacksEnabled`, ward-signed, since noticing is a sign-off path per the lead above).

`tests/noticing-reliability.test.mjs` exercises the pure retry/hold transitions and the real loop with real timers end to end: a cool-down retry followed by a hold, a retry that gets through, an immediate hold on a usage limit, and the base tick correctly waiting for a booked retry time — plus the real tool loop against a local server returning a genuine weekly-limit body, falling back through the chain, and `enrich()` carrying the held note exactly once [@noticing-reliability-test].

## The next three days (0.14.163)

The quiet-moment brief carries "Coming up in the next three days": one code-built line per
open dated item (event, task, reminder, hold; repeating items expanded) with day, time, label
and id, from `nodesInSpan` + `formatComingUp` in `src/schedule/schedule-span.js`. Before it, the
only temporal line in the brief looked backward, and answering "is there anything on Friday?"
took a run of `schedule_find` guesses. An empty span says so; a failed read leaves the section
out rather than claiming an empty schedule. Ward-signed, like every change to this prompt.

## The open-intentions cap is a signal, not a limit to raise (0.14.161–0.14.163)

The open one-shot cap (`intentionOpenOneShots`) stays at 30 by ward decision, even with a
Familiar holding twice that: hitting it is read as a sign the Familiar isn't getting through
what it set, so the way down is doing or closing intentions, not a bigger cap. Both caps now
have controls in the Temporal editor (Routine tab). The refusal at the cap no longer offers
the oldest intentions as cuts, because the oldest are often the ones deliberately waiting on
the ward; it points at duplicates and covered ones, and `intention_list` with `detail` shows
each one's why so they can be told apart.

## Tells: a delivery problem, not a production problem (0.14.164)

Pondering turns a thought it wants to bring up into a `'said'` on-next-contact intention — a
"tell" — at a rate the ward-approved fix measured at roughly 27 a day. Almost none of them
closed. Three gaps compounded: the warm reach-out loop that used to be their main delivery path
[stands down](autonomous-loops) once threat reaches moderate or higher, a noticing turn's own
`reach_out_to_ward` knock had no way to mark a tell done when it sent one, and a live chat turn
only ever showed five waiting tells at a time under `[Next time we talk]` (`NEXT_CONTACT_CAP`,
`src/schedule/next-contact.js`) [@next-contact-js]. Production kept outpacing delivery. The
ward's framing, and the fix's scope: the open-intentions cap above stays exactly where it is —
production was never the problem — and nothing caps or gates how many tells pondering may make.
The fix is entirely on the delivery side [@tells-delivered-test]:

- **`reach_out_to_ward` takes `tell_ids`.** Its tool schema (`cerebellum.js`) gained an optional
  `tell_ids` array: the ids of waiting tells the outgoing message actually says. Once the knock
  sends, `tellsToClose(tell_ids, intentions)` — pure, in `next-contact.js` — checks each id
  against `pendingTellsFrom()` (the live set of open, unsurfaced, `source: 'pondering'`/
  `'reflection'`/`'noticing'` tells) before completing it, so a made-up, stale, or
  already-closed id closes nothing and is reported back rather than silently accepted
  [@next-contact-js] [@cerebellum-js].
- **The noticing brief names waiting tells as tells, with their ids.** `buildSituationReport`'s
  queue section (fed from `nextContactQueueFrom()`) now reads "Things I've been meaning to bring
  to my human," each line a `(id) what · say/do`, and tells the Familiar directly that naming an
  id in `tell_ids` closes it once the reach-out sends — context the prompt previously surfaced
  only as something to wait on, never as something this turn could act on [@noticing-js]
  [@next-contact-js].
- **A new tell joins one already waiting from the same pondering thread**, instead of piling up
  as a separate intention. `storeTellAsIntention()` (`pondering.js`) computes a `thread:` ref from
  the topic (`threadRefFor(about)`, pulled out into its own module, `src/pondering/thread-ref.js`,
  so [Batch deletes](../reference/batch-deletes)' `intention_drop_many` can filter on the same
  ref); if an open tell from the same pondering thread is still waiting, the new thought is
  appended to its `what` (up to 400 characters, Unruh's `MAX_WHAT_CHARS`) via Unruh's
  `intention_update`, keeping the original id and queue position rather than minting a second
  entry for the same train of thought [@pondering-js]. Past that length a new tell starts fresh.
  The join only runs against the real Unruh store with the real `setIntention`/`listIntentions`/
  `updateIntention` functions — a caller that supplies its own fakes (a test) skips the join
  entirely, never reaching Unruh at all [@pondering-js].
- **Unruh refuses an intention with no real words.** `update_intention()`'s `_HAS_WORDS` check
  (`unruh/src/unruh/intention.py`) rejects a `what` that is empty or pure punctuation (`"..."`) —
  closing a path where a join or an edit could otherwise leave an intention with nothing a human
  could read [@unruh-intention-py].

See [Batch deletes](../reference/batch-deletes) for the `thread`-filtered bulk-drop this same
`thread:` ref enables, and [Autonomous loops](autonomous-loops) for why warm reach-out's own
stand-down at elevated threat was the first gap in the delivery chain.

## Related

- [Tool surfacing](tool-surfacing) — the live-turn module-surfacing and `request_tools` growth mechanism `composeNoticingTools` now reuses, and the module/trigger map it reads.
- [Autonomous loops](autonomous-loops) — where noticing sits among the other background workers and how it differs from loops that defer to crisis handling.
- [Safety spine](safety-spine) — the crisis detection and escalation machinery that noticing deliberately does not defer to.
- [Unruh](unruh) — where the intention store and event graph data live, which noticing's wake conditions read.
- [Tomes and lore](tomes-and-lore) — where the noticing ledgers (.noticing-asked.json) and event nodes live.
- [Session search](session-search) — the raw transcript search tool available in the noticing turn to check whether an outcome was already mentioned before asking.
- [Entity-as-subject](../concepts/entity-as-subject) — the stance that makes the role fix meaningful: the Familiar owns its reflections.
- [Proactivity over caution](../decisions/proactivity-over-caution) — the incident and rules that frame noticing as a safety-significant, ward-signed feature.
- [Wait-streak experiment](../decisions/wait-streak-experiment) — the shared self-observation counter noticing uses.
- [Contact-rhythm baselines](../decisions/contact-rhythm-baselines) — the p90 contact gap signal noticing reads.
- [Attribution confidence: degrade the attribution, not the fact](../decisions/attribution-confidence-degrades-not-drops) — the decision behind the re-resolution sweep described above.
- [Session Memory Extraction](session-memory-extraction) — where a fact first gets filed with fuzzy attribution.
- [Slice provenance is captured at the read, never reconstructed on recall](../decisions/slice-provenance-captured-at-read) — the fix that stamps noticing's recent-conversation slice with who was actually in the room.
- [Providers and connection readiness](providers) — the saved-connection model `connection-chain.js`'s fallback walk builds on, and where the classifiers it shares with Discord's failure notes live.
- [Stall resilience](stall-resilience) — the narrower 180-second/600-second provider and whole-deliberation bounds noticing's reliability fixes above build retries and holds on top of.
- [Plain facts about limits, never a verdict](../decisions/plain-facts-about-limits) — the voice rule the held-intention note and `retired-limits.js` both follow when reporting a provider outage back to the Familiar.
- [Batch deletes](../reference/batch-deletes) — the `thread`-filtered bulk-drop that reuses `threadRefFor`, the same ref the tells-delivery fix above joins new thoughts onto a waiting tell with.
- [Pondering](pondering) — where a tell is first created (`storeTellAsIntention`), as a `'said'` on-next-contact intention.
- [Unruh](unruh) — the said-check mechanism that judges, by the Familiar's own words, whether a `'said'`-closing intention and a ward-agenda item it had in view were actually brought up.
