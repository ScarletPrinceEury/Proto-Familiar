# Architecture

> **Keep this current.** When component responsibilities, data flow,
> or the prompt-assembly order changes in code, update this doc in
> the same commit. CLAUDE.md mandates it because architecture
> drift is a top driver of "future-me has no idea why X" bugs.

## Overview

Proto-Familiar is a Node.js application — a thin Express server +
vanilla-JS single-page frontend — that surfaces a persistent AI
companion (the Familiar) bonded to one human. It is an **embodiment**
of the same entity held in **Phylactery** — the in-tree
canonical store (Phylactery milestone complete as of 0.6.x); see
[CLAUDE.md](../CLAUDE.md#entity-as-subject--the-design-value-under-everything)
and the [Psycheros PHILOSOPHY.md](https://github.com/PsycherosAI/Psycheros/blob/main/PHILOSOPHY.md)
for the design value that everything below descends from.

The server's responsibilities:

1. **Proxy LLM requests** so the user's API key never leaves localhost.
2. **Enrich every request** with cognitive-module context: identity +
   memory + graph from Phylactery, temporal context + ponderings +
   care-check framing from Unruh + the caring-spine modules.
3. **Run autonomous loops** for the proactive surfaces — pondering,
   reminders, silence-triage — that fire without a human request.
4. **Persist** session logs, Tomes, ponderings, outbox items,
   threat state, last-activity.

```
Browser (public/)
    │
    │  HTTP + SSE  + /api/outbox polling for proactive deliveries
    ▼
server.js  (Express, Node 22+, ESM)
    │
    │  ── cognitive bridge (per-request enrichment, INWARD) ────────
    ├── thalamus.js       ──►  Phylactery  (Python via uv, stdio MCP) — identity / memory / graph / snapshots
    │                     ──►  Unruh       (Python via uv, stdio MCP) — schedule / interests / handoff / intentions / routine
    │
    │  ── motor module (action + delivery, OUTWARD) ───────────────
    ├── cerebellum.js       ── tool registry + executors + tool-call loop,
    │                          triage deliberation, trusted-contact delivery,
    │                          escalation deadlines (uses thalamus's wrappers
    │                          for every MCP write — never its own connection)
    │
    │  ── caring spine (per-request + autonomous) ─────────────────
    ├── crisis-signals.js   ── pattern detector (regex floor) run on each user msg
    ├── crisis-classifier.js── ML distress classifier + tier-asymmetric combine (scoreThreatMessage)
    ├── threat-tracker.js   ── decaying scalar, persistent, audit history
    ├── recent-ponderings.js── read recent free-cycle thoughts into chat
    ├── pondering.js        ── one-shot ponder primitive (LLM call → tome entry)
    ├── pondering-loop.js   ── autonomous: wakes on cadence, ponders
    ├── reminders-loop.js   ── autonomous: fires due reminders into outbox
    ├── silence-triage-loop.js ── autonomous: LLM-deliberated check-ins
    ├── reachout-loop.js    ── autonomous: warm non-crisis outreach
    ├── reachout.js         ── warm-outreach decision (ward + warm villagers)
    ├── outbox.js           ── persistent delivery queue (reminders, triage, alerts)
    ├── last-activity.js    ── timestamps user activity for the silence loop
    ├── wait-streak.js      ── wait-streak experiment: counts deliberated waits since last proactive act
    ├── contact-baselines.js ─ derives normal contact rhythm (median/p90 gaps) from session logs
    ├── noticing.js         ── the Familiar's own turn: wake conditions + situation report + prompt + tick
    ├── noticing-loop.js    ── autonomous: drives the noticing tick, self-paced (Initiative Pass 4); retries a failed look at something due (D1)
    ├── noticing-held.js    ── what came due while the model wasn't answering: held for my next live ward turn (D1)
    ├── util/connection-chain.js ── server-side fallback chain: my connection, then my human's fallbacks (D1, noticing first)
    ├── memory/memory-connection.js ── the same for memory work: its connection, the main one, the ticked fallbacks (0.14.179)
    ├── butler/             ── finds things for the Familiar with a small model (0.14.180), puts its words away (0.14.182) and changes what it names (0.14.198) with none
    ├── memory/about-whom.js ── who a memory the Familiar saves is about, and which ones are locked for good (0.14.182)
    ├── village/others-business.js ── may a note with somebody else in it be opened, and to whom: what they said about themselves, then the Familiar's judgment (0.14.183)
    │
    │  ── village (audience gating + external presence) ───────────
    ├── village.js          ── registry: categories/grants, villagers, locations
    ├── audience.js         ── grant resolution + section-marker gate (V3)
    ├── discord-gateway.js  ── autonomous: bidirectional Discord presence (V4); per-location presence modes strict/lurk/active + mention legibility + readBots (V8); deferred presence [later:…] revisit queue (V9)
    │
    │  ── classical infrastructure ──────────────────────────────
    ├── memorization.js     ── autonomous per-fact memorization queue + worker (Pillar C)
    ├── outgoing-filter.js  ── Pillar D: post-response semantic gate before delivery
    ├── temporal-format.js  ── pure renderer for Unruh's payload
    ├── providers.js        ── shared chat-completions URL map + connection readiness (resolveProviderUrl / connectionReady / providerRequiresKey / authHeader); local + custom OpenAI-compatible endpoints, key-optional
    │
    ├── logs/               session JSON files (git-ignored)
    └── tomes/              per-Tome JSON files + state caches
        ├── .memorization-queue.json   (git-ignored)
        ├── .consent-pending.json      (git-ignored) — pending consent IDs for Phylactery
        ├── .threat-state.json{,.tmp}  (git-ignored)
        ├── .outbox.json{,.tmp}        (git-ignored)
        └── .last-activity.json{,.tmp} (git-ignored)
```

Thalamus is a **plural-peer mediator**: each cognitive module is a
separate stdio MCP child spawned at boot. Failures degrade
independently — Phylactery down doesn't take Unruh out, and vice
versa — and `enrich()` fans out across whichever peers are live
via `Promise.allSettled`. Empty sub-blocks render as nothing in the
prompt; the LLM only sees scaffolding when there's content.

**Organ status (0.11.24, `organs.js`).** `enrich()` records which
organs actually delivered this turn — Phylactery / Unruh / Village /
Tomes — and can surface a small `[Organ status]` block (🟢 answered ·
⚫ silent) so a degraded organ reads as an explicit absence rather than
mystery-quiet context. Injection is ward-configurable via
`organStatusBlock` (Settings → Diagnostics): `degraded` (default —
show only when at least one organ is down), `always`, or `off`. The
turn-status is read from the same settled results the sections are
built from (identity/temporal settled state, plus a file/dir check for
Village and Tomes). The Familiar can also run a live reachability probe
on demand via the `organ_status` tool (`probeOrgans` — bounded MCP
pings to Phylactery/Unruh, file checks for Village/Tomes), independent
of the injected block.

The **caring spine** modules are not MCP children — they are
Node-side modules that read from / write to Unruh and the local
state files. They run alongside the chat path (detection,
ponderings injection, care-check framing) and as background loops
(pondering, reminders, triage).

## File Structure

```
/
├── server.js                Express server — chat proxy, all HTTP endpoints, autonomous-loop boot
├── thalamus.js              MCP bridge — Phylactery + Unruh, plus all the helper wrappers. MUTATING wrappers read results honestly via `unruhResult` / `mcpToolError` (phylactery-result.js): the SDK's callTool does NOT throw when a tool raises (it resolves isError:true), so a wrapper that just returned `{ok:true}` reported success on failure — the silent-write class behind the identity_update_section bug. Reads deliberately still degrade to empty (absence renders as absence). `saveBookmark` is the M8 write side (→ interest_bookmark), feeding the resurfacing loop. **Identity editing (0.14.5):** `rewriteIdentitySection` rewrites one `##` section; `setIdentityFile` (→ `identity_set_file`) overwrites a WHOLE file, reaching the heading-less/top content section-rewrite can't target; `deleteIdentitySection` (→ `identity_delete_section`) removes one section — all auto-snapshot, and the `setIdentityFile`/`deleteIdentitySection` tools return `{ok,error}` dicts the wrappers inspect. Backs the Knowledge editor's whole-file edit + per-section delete (`PUT /api/entity/identity/:cat/:file`, `DELETE …/sections/:section`). `VALID_FILENAME_RE` allows hyphens.
├── cerebellum.js            Motor module — tool registry + executors + tool loop, triage deliberation, trusted-contact delivery, escalation deadlines
├── crisis-signals.js        Pattern-based detector (the regex floor) — 5 tiers, ~13 signal categories, damping
├── crisis-classifier.js     ML distress classifier (TF-IDF+logreg) + scoreThreatMessage — the one live threat-scoring seam
├── threat-tracker.js        Decaying scalar with audit history, off-switches, file persistence
├── spine-states.js          Temporal-bridges Pass A — the caring spine mints graph citizens. On a live ward turn `enrich()` fire-and-forgets `syncSpineState`: threat crossing into moderate+ mints a ward-private `state` node (`payload.spine`) for the hard stretch so it becomes relatable to schedule events (the missing causal middle); falling back below closes it at the code-derived decay-crossing instant (`decayCrossingMs`, same half-life as the tracker) and derives `co_occurs_with` edges to overlapping schedule items (arithmetic, capped/deduped, recurring anchors linked once). All machine values code-derived; never moves the tier / gates nothing / delays no triage. Villager privacy is structural + fail-closed: `isSensitiveNode` + `stripSensitiveScheduleNodes` (gated-turn context) + the `schedule_find` filter hide `spine`/`sensitive` nodes from every non-ward surface. Open-episode pointer in `tomes/.spine-episode.json`. Off: `spineStatesEnabled` (default ON) + `PROTO_FAMILIAR_SPINE_STATES_DISABLED=1`. Pure helpers unit-tested; MCP wrappers injected by the call site (no thalamus cycle)
├── pondering.js             Pure `ponderOnce()` primitive — LLM call + tome write
├── pondering-cadence.js     Tiered interval formula + threat multiplier + user-stretch scale
├── pondering-loop.js        Autonomous singleton loop; integrates with cadence + isEnabled gate
├── reminders-loop.js        Autonomous singleton loop; polls Unruh for due reminders
├── silence-triage-loop.js   Autonomous singleton loop; LLM-deliberated proactive check-ins
├── reachout-loop.js         Autonomous singleton loop; warm non-crisis outreach (companionship). Stands down at moderate+ threat (triage owns distress); quiet-hours + cooldown gated
├── tome-graduation-loop.js  Autonomous singleton loop (Phase 4, opt-in/default-OFF); drains durable facts stranded in tomes into Phylactery (identity + memory + graph; relational facts resolve-or-create nodes + dedup edges). Pure logic in tome-graduation.js. Code-gated candidates → one batched LLM judgment (Phase-3 rubric; leans toward graduating — consolidation back-end prunes over-gathering) → route via thalamus wrappers (ward memory consent-gated) → tidy only after confirmed route (delete/pointer). Off-switch PROTO_FAMILIAR_TOME_GRADUATION_DISABLED=1; distinct from Pillar H (identity→RAG); per-tome opt-out `graduationExempt` (0.8.106): ward-toggleable in the Tomes modal, stamped on runtime tomes at creation, exposed via GET/PATCH /api/tomes — the name-exclusion list stays as belt-and-suspenders
├── content-regate-loop.js   Autonomous singleton loop (ward-disclosure Phase B, opt-in/default-OFF); the Familiar reviews EXISTING ward-private ward-self memories and, with a batched judgment, opens the ones that may be content-gated (`audience → ward-content-gated`, optionally correcting the coarse backfill `content_tag`) while keeping the rest private. Pure logic in content-regate.js. Conservative (parser fails closed to keep); code-selects candidates (memory_list_content_gate_candidates — ward-private, no recorded third-party subject, no summary or day journal, minus what's judged already); reviewed-tracker judges each once; before anything new, one second look at what was opened on its first 500 characters (0.14.183); every opening writes a `[DISCLOSURE NOTICE]` (enrich(), ward-visible) settled by `acknowledge_disclosure` / reverted by `keep_memory_private`. Off-switch PROTO_FAMILIAR_CONTENT_REGATE_DISABLED=1 + "Review my private notes for content-sharing" toggle
├── tome-tagging-loop.js     Autonomous singleton loop (0.14.92, opt-in/default-OFF, `tomeTaggingEnabled`); I sort my older UNSORTED tome notes for shared rooms, one batch of 12 per 10-min tick on the memorization connection. Pure logic in src/tomes/tome-tagging.js: code picks the batch (enabled entries in enabled 'content' tomes with no share tag), one judgment (self / private / topic:level / unsure), code checks every tag (tome-tags.js `checkTomeTag`: a note naming my human or a villager is held at sensitive), writes via the locked `modifyTomeFile` only if the entry is still unsorted. Careful by default: unsure/unparseable/left-out stays unsorted (out of shared rooms); 3 misses → marked looked-at. Log logs/tome-tagging-events.jsonl, status GET /api/tome-tagging. Defers during a live call. Off-switch PROTO_FAMILIAR_TOME_TAGGING_DISABLED=1
├── content-regate.js        Pure Phase-B logic: selectBatch (whole notes, a batch closes by size) / parseRetagDecision (fail-closed) / summarizeCircles / buildRetagPrompt + injectable runOneRetagTick and runOneRereadTick (the second look, tomes/.content-regate-reread.json); reviewed-tracker (tomes/.content-regate-reviewed.json, also what the ward set private by hand: settlePrivate) + disclosure notices (tomes/.disclosure-notices.json) and the review helpers (0.14.138): disclosureReviewList / markDisclosuresFine / keepFactPrivate (shared by Knowledge → Opened for sharing and my tools), formatDisclosureLine + takeDisclosureLine (my one line, what's new since my last live turn via tomes/.disclosure-seen.json), formatOpenedFactsList (list_opened_facts)
├── needs-tracking-loop.js   Autonomous singleton loop (Pass 2, opt-in/default-OFF); marks a recurring need-window's occurrence `missed` once its [when,end] elapses unresolved (builds the needs-fulfilment ledger). Pure selection in needs-tracking.js. Stands down at moderate+ threat (never competes with triage); only the LAPSE is made factual — projected consequence edges are untouched. Off-switch PROTO_FAMILIAR_NEEDS_TRACKING_DISABLED=1
├── needs-tracking.js        Pure Pass-2 logic: isNeedWindow / selectMissedOccurrences / summarizeNeedsForDay (the live "Needs today" view)
├── tracker-projection-loop.js  Autonomous singleton loop (T-C.3a, rides trackersEnabled/default-ON); each tick calls ONE atomic Unruh reconcile (tracker_project → tracker_projection.py) that mints/updates/resolves the ward-private projection NODES: a `reminder` per near-expiry pantry item (fires once on window-entry, deduped on the item's stock_ref; resolved `done` when the item leaves the window or is used up) and one `hold` per predicted menses window (negative-space, deduped on cycle_index). Both carry payload.sensitive. Stands down at moderate+ threat; code-only (never in the Familiar's toolset). Off-switch PROTO_FAMILIAR_TRACKER_PROJECTION_DISABLED=1
├── gcal-sync-loop.js        Autonomous singleton loop (0.8, opt-in/default-OFF); ward-configurable cadence (hourly default). Each due tick: fetch the iCal feed (gcal-source.js) → Unruh gcal_ingest (parse + reconcile + change-classify) → route ONLY `new` ids to the projection cue. Fetch/parse failure degrades silently and NEVER reconciles deletions. Off-switch PROTO_FAMILIAR_GCAL_DISABLED=1 + "Google Calendar sync" toggle
├── gcal-source.js           Inbound FETCH half (Node owns network + the iCal URL): normalizeIcalUrl (webcal→https) + fetchIcal (timeout, ok:false on any failure, rejects non-iCal bodies so an auth wall can't read as "empty calendar"). Advanced tier (§1.5): fetchViaCli runs a ward-configured authenticated command (gogcli/gcalcli presets, overridable) that emits `.ics` (reuses Unruh's parser) or JSON (normalizeCliEvents) — a windowed read, always reconcileDeletes:false; detectCli probes installed/authed. Write-back (§7-5, the ONLY path that mutates the real calendar): pushIcsViaCli imports a generated `.ics` (reuses icalwrite — code builds it, never the model) through the ward's import command (ADD only) — gated behind the `schedule_push_to_google` tool's opt-in. Unruh stays parse-only/network-free
├── gcal-attribution.js      Calendar attribution (multi-calendar, 0.8.22) — every synced calendar (a Google calendar, an iCal feed, a CLI calendar) is an attributable SOURCE. resolveAttribution(cal, map) → {kind: ward|villager|phylactery|unassigned|ignore, ref, label}: an unmapped primary defaults to the ward, others to unassigned (still synced, labeled by name), `ignore` skips. wardCalendarId picks the calendar that adopts legacy rows. The map is ward state (settings.gcalCalendarAttribution keyed by calendar id); the discovered-calendars cache (tomes/.gcal-calendars.json) is what the sync last saw. normalizeAttributionEntry validates a set. Pure helpers + never-throwing state I/O
├── gcal-sync-loop.js        Autonomous singleton loop (0.8, opt-in/default-OFF); ward-configurable cadence (hourly default). Each due tick fetches PER-CALENDAR snapshots and ingests each independently — one bad calendar never blanks the others; the tick succeeds if ≥1 calendar ingested. Each snapshot carries {calendarId, events|icsText, reconcileDeletes, includeLegacy, attribution} → Unruh gcal_ingest (parse + reconcile + change-classify, SCOPED to that calendar) → route ONLY `new` ids to the projection cue. Back-compatible with a single top-level snapshot. Fetch/parse failure degrades silently and NEVER reconciles deletions. Off-switch PROTO_FAMILIAR_GCAL_DISABLED=1 + "Google Calendar sync" toggle
├── gcal-source.js           Inbound FETCH half (Node owns network + the iCal URL): normalizeIcalUrl (webcal→https) + fetchIcal (timeout, ok:false on any failure, rejects non-iCal bodies so an auth wall can't read as "empty calendar"). Advanced tier (§1.5): fetchViaCli runs a ward-configured authenticated command (gogcli/gcalcli presets, overridable) that emits `.ics` (reuses Unruh's parser) or JSON (normalizeCliEvents) — a windowed read, always reconcileDeletes:false; detectCli probes installed/authed. Write-back (§7-5, the ONLY path that mutates the real calendar): pushIcsViaCli imports a generated `.ics` (reuses icalwrite — code builds it, never the model) through the ward's import command (ADD only) — gated behind the `schedule_push_to_google` tool's opt-in. Unruh stays parse-only/network-free
├── gcal-google.js           Native Google Calendar (0.8.1; multi-calendar 0.8.22): OAuth (parseCredentials, buildAuthUrl, exchangeCode, refreshAccessToken, getFreshAccessToken) + Calendar API (listCalendars enumerates the account's own AND shared-in calendars; listEvents(calendarId) windowed/showDeleted/paginated, insertEvent ADD-only write-back) + gitignored token store. SCOPE widened to calendar.events + calendar.readonly so shared calendars can be enumerated/read (existing users reconnect once; hasCalendarListScope tells the UI). normalizeGoogleEvents(items, calendarId) stamps each event's source calendar. buildEventResource sends local time + IANA zone. publicStatus redacted; status reports sharedScope Every network call takes an injectable fetchFn. normalizeGoogleEvents reuses the shared normalizer; buildEventResource sends local time + IANA zone and lets Google do local→instant. publicStatus is redacted (never leaks tokens). Replaces the CLI for the authenticated path — no terminal. **Push gate + take-back (0.14.162, `src/gcal/gcal-pushes.js`):** `schedule_push_to_google` sat in the direct tool list (tools-at-depth `FIXED_NAMES`) while `schedule_edit` was depth-only, and calls meant for edit were bent onto it by the provider, three entries into the ward's real calendar in a day with no way back. Now it's depth-only like the rest of schedule-write; the first call only returns what would be added and a one-time code (`pushGate`: single use, tied to the item, 30 min) and the entry goes in on a second call with `confirm` set to it; every native add is marked (`extendedProperties.private.protoFamiliar`) and recorded in `tomes/.gcal-pushes.json`, and `schedule_remove_from_google` (same opt-in, native source only) lists those and deletes only them (`deleteEvent`, 404/410 = already gone). Entries pushed before the record, or through a CLI import, can't be taken back.
├── gcal-projection.js       The projection cue (gcal §4, generalized by the causal-chain fix 0.8.107): gatherProjectionCandidates unions Unruh's `gcal_projection` feed with ANY bare upcoming event in the briefing window (unresolved, no consequence edges, ≥6h runway — hand-added or chat-created, not just synced); pure selectCueItems (per-turn cap + turn/time aging + a one-shot last-chance re-surface within 48h of the event) + buildCueBlock (first-person, literal "my human"); persisted aging state in tomes/.gcal-projection-cue.json. Rides chat turns (no standalone request); auto-clears when a node gains a consequence edge. Injected as a dynamic block in thalamus enrich()
├── weather-source.js        Weather FETCH half (W-A; Node owns the network, the gcal precedent): geocode(query) resolves a city/ZIP ONCE at location-entry → {lat, lon, place_name, timezone} (Open-Meteo keyless geocoding); fetchForecast(lat, lon) is the 6-hourly refresh, walking the provider chain until one returns, stamping a location-local-naive `fetched_at`. fetchFn/now injectable for tests; total failure → {ok:false} (caller keeps the stale cache, the [Now] line simply drops). Coordinates go to the API only — the model never sees them
├── weather-providers.js     Provider adapters (W-A, mirrors websearch-providers.js): fetchOpenMeteo (primary, keyless, timezone=auto→local times) + fetchMetNorway (fallback, keyless, symbol_code→WMO, m/s→km/h, UTC→local via utcToLocalNaive using the location's stored zone). Both normalise to one internal shape {provider, current, hourly[]}; PROVIDER_CHAIN orders them
├── weather-format.js        Weather PURE formatters (W-A + W-B; the exact-machine-values rule — code speaks the words, never the model): WMO code→words, qualitative bands (tempBand/precipBand/windBand), precipTransition (12h lookahead), buildNowWeatherLine → "Weather where my human is: 6°C (cold), light rain, easing off around 17:00." **W-B additions:** weatherArc (today+tomorrow morning/afternoon/evening + notable turns, from the hourly array's own local-naive date/hour prefixes — no tz math), forecastAtHour + isAdverseHour (adverse code / likely-and-wet / temp extreme / strong wind — the outside-join + severe-alert gate), formatItemWeather (a compact per-item clause), formatWeatherVague (§5.6: qualitative-only, no numbers/units/times/labels). The HONESTY rule lives here: a forecast older than WEATHER_STALE_MS (12h) yields '' (the line drops rather than lie), as does any missing/garbage field. **°C/°F toggle (`weatherUnit` setting, 'celsius'|'fahrenheit', default celsius):** `formatTemp(c, unit)` is the ONE place the conversion happens — the model never converts (exact-values rule again, applied to units). `tempBand(c)` stays Celsius-internal always, so switching display units never shifts a "cold"/"mild" read. Every number-bearing renderer (`buildNowWeatherLine`, `formatItemWeather`, `weatherArc`'s day-part descriptions) threads `unit` down to `formatTemp`; `formatWeatherVague` (no numbers/units at all) is untouched — nothing to convert. Callers (weather-mirror.js, cerebellum.js's `weather_today` tool, event-alerts.js's weather-alert text, stewardship.js's readiness weather note, server.js's `[Now]` block + noticing deliberation) read `settings.weatherUnit` and pass it down; the vague/gated tier needs no unit
├── weather-service.js       Weather GET-OR-FETCH seam (W-B; coordinates stay Node-side): resolveLocation (by ward label or current, from the Node-only private shape), getForecast (cache-first; fetches on demand when absent/stale/a needed date is beyond the ~48h cache — Open-Meteo reaches 16 days — then ingests to warm the cache; degrades to the stale cache on a fetch failure), dayDatesFor (location-local today/tomorrow via wardLocalNowISO). Backs weather_today + the outside-join
├── weather-mirror.js        Weather READ-mirror (W-A; the last-activity.js precedent): writeWeatherMirror/clearWeatherMirror keep tomes/.weather-now.json in sync so the hot [Now]-block path reads synchronously. readWeatherNowLine (the ONE call buildTimeAnchorBlock makes on a ward-private turn — takes `unit` and threads it to buildNowWeatherLine) + readWeatherVagueLine (W-B; the gated-turn line, qualitative only, no unit needed) — both sync, never throw, honour the env off-switch + staleness. weatherEnabled(settings) is the one shared gate (env off-switch + default-ON toggle), imported by cerebellum/thalamus/server so every surface reads it identically
├── reachout.js              Warm-outreach decision: getWarmVillagers (relationToFamiliar==='warm' + reachable), buildReachoutPrompt (warm-framed, not crisis), decideReachoutViaLLM
├── names.js                 What people are called (0.14.181): name + `nicknames`, and the lookups for "who is meant". See "Nicknames"
├── crisis-contacts.js       The people I may reach in a crisis (0.14.185): which one a name means, and the DM to one picked from the Village. See "Trusted contacts"
├── relay-log.js             logs/relays.jsonl: every relay, and since 0.14.181 the ones that didn't go out, with why
├── reach-policy.js          Who I may write to first, and how (0.14.172). See "Saying things to other people"
├── reach-person.js          The one path for a message of my own to someone who isn't my human (0.14.172)
├── room-presence.js         Who has been in which Discord room lately (0.14.172)
├── held-thoughts.js         What I've set aside to say to someone, and closing it once said (0.14.172)
├── villager-context.js      Villager proactive context (0.12.12, v1 = reach-out recall) — the villager-side mirror of the ward's "[I reached out first]" continuity. In a 1:1 villager DM whose category grants `proactiveContext` (the new boolean grant in audience.js), `buildVillagerContextBlock` recalls what the Familiar last said to THAT villager, so a reply days later lands as an answer. Reads `recentReachOuts({recipientId})` — villager reaches are now logged with the recipient's id from `deliverVillagerReach` (server.js), and the ward's own block passes `recipientId:null` so it doesn't pick them up. Gated three ways (grant + a focal villager + off-switch), fail-closed to '' on any miss, and it strips the ward-session provenance line so no ward bookkeeping rides into a villager turn. Wired into discord handleTurn (DMs only — a group room has no single focal person). Off: `villagerContextEnabled` (default ON) + `PROTO_FAMILIAR_VILLAGER_CONTEXT_DISABLED=1`. **Stage 2 (0.12.13): the content-gated "what we've been talking about" recent-memory reader** — `formatVillagerMemoryRecall` over `getMemoriesBySubject({villagerId, audiences, topicGrants})`, wired fail-closed (`audienceVisible ?? []`, `audienceTopics ?? {}`). The gating is applied in Python (`memory.list_by_subject` now mirrors `search`'s two-axis gate: `audience_in_sql` coarse floor AND `memory_visible_to_grants` fine content-tag gate, both fail-closed; ungated when both omitted, so the consent menu is unchanged) — **ward-signed: this decides when/whether a memory surfaces to a villager**. **Stage 3 (0.12.14): "what I've been meaning to bring up with them"** — a villager-directed *tell* lives in the per-villager memory store as `kind='villager_tell'` (invisible to every narrative-only path — a pending intent is not a fact), carrying the `ward-content-gated` audience sentinel so a gated room's coarse floor admits it and the content-tag gate decides. `memory.create_villager_tell` (lexically deduped, default tag `general:open` — a deliberate intent, everyday baseline; a named sensitive topic tightens it) + `memory.list_villager_tells` (the same two-axis gate + a two-step show-once lifecycle in `source_json`: pending → surfaced → consumed/deleted on the next turn, so a tell shown-but-not-said isn't lost). Creation path #1: the `note_to_tell_villager` chat tool (cerebellum, `village` surfacing module, dep `addVillagerTell`, `topic`→`topic:sensitive` via the shared `tellContentTag`). **Creation path #2 (0.12.15 — the pondering-formed tell):** while pondering an interest, the Familiar can form a tell for a Village person. `runPonder` (server.js) injects a roster of `proactiveContextVillagers(registry)` (grant-driven, capped 8, only when `villagerContextOn`) into `grounding.villagers`; `buildGroundingBlock` renders it (name + id) and the ponder prompt lets a `tell` carry a `recipient` id (+ optional `topic`). `ponderOnce` validates each recipient against the injected roster (exact-values: a made-up id is downgraded to a ward tell, never invented), partitions the valid villager tells OUT of the ward `[Deferred intents]` surface into `result.villager_tells`, and `runPonder` routes each to `addVillagerTell` (fire-and-forget, shared `tellContentTag`). Defense-in-depth: `getUnactedIntents` also skips any persisted `tell` carrying a `recipient`, so a villager-directed tell can never reach the ward surface. `formatVillagerTells` renders the block (it leads the three sub-blocks — it's the thing to DO this turn). All three sub-blocks ride the same grant + focal-villager gate. The grant — not the warm-relationship tag — is the gate throughout (the ward chose grant-driven scope; the comment drift claiming "warm villager" is fixed).
├── outbox.js                Delivery queue (reminders / triage / reachout / relay / outbound_alert), dedup on originId
├── updater.js               Git-based self-update (0.8.86): checkForUpdate/applyUpdate against origin/<branch> read live from git (repo/branch-agnostic — fork now, upstream later). Pure git, no GitHub API. Refuses on a dirty tree; restart-to-run. Off-switch PROTO_FAMILIAR_UPDATE_DISABLED=1
├── last-activity.js         Tiny persistent "user last typed at" timestamp
├── wait-streak.js           Wait-streak experiment (Pass 1): deliberated-wait counter + the neutral prompt fact line
├── contact-baselines.js     Contact-rhythm baselines (Pass 2): median/p90 gaps per weekday-class; the warmth rhythm line
├── recent-ponderings.js     Read recent pondering tome entries for in-chat reference
├── interest-picker.js       Weight-proportional sampler for the pondering loop
├── relative-time.js         Natural-English relative phrasing for every timestamped surface (memories, ponderings, schedule, handoff, "Now")
├── src/diagnostics/model-signal.js  Which model answers this turn, and whether it changed since my last turn in this conversation (0.14.85): the `selfLine` in buildTimeAnchorBlock's [Now] block ("I'm running on X." + "That changed since my last turn here, which ran on Y." / "This is the first turn of a new conversation."). Code-built, never model-typed; last model per conversation in tomes/.last-model.json keyed by session id alone (a shared web/Discord conversation is one). Wired on web/voice (/api/chat) and Discord (handleTurn). Never throws — a state problem only drops the "changed" part
├── recurrence.js            Recurrence-rule expansion — turns one "weekly cleaning" anchor into occurrences within the temporal window
├── src/schedule/predictions.js  What a consequence link forecasts and whether it came true (0.14.199): `isOpenPrediction` (answered either way, or its case never came up → closed; "didn't happen" opens again when the thing comes round), `answerableAt`/`timeHasCome` (the moment plus `horizon_hours`), `readOutcome`/`outcomeFields`/`gradeFields`, `trackRecord`. The one answer for the briefing, the reflection and `schedule_calibrate_link`. Pure
├── temporal-format.js       Pure renderer for the Unruh temporal_context payload
├── rounds-without-time.js   src/schedule/ — what has nothing to bring it back (0.14.188): tied to a time of day the routine doesn't have, or a reflection's date that couldn't be read. Said once, on my next live turn with my human
├── reflection-when.js       src/pondering/ — today, the times of day and my rounds, for a reflection that ends in something to do (0.14.188). Pure
├── all-day.js               src/schedule/ — an all-day entry in words (0.14.187): `allDayWhen` → on / coming / over + the day, by calendar day and not by its stored midnight. Used by the briefing, the bring-up list, the projection cue, a permitted villager's schedule view and `schedule_find` (0.14.194)
├── media.js                 Media store (vision build spec §2, Pass 1–2) — content-addressed image persistence in media/ (sha256 bytes + `.json` meta + `.slugs.json` index). saveAsset (dedup free — same bytes = one asset), getAsset/getAssetMeta, setAssetDescription (also upgrades a generic `img-xxxx` slug to a meaning-bearing alias once described), listAssets/deleteAsset, resolveAssetId (slug/sha → sha, index + meta-scan heal). **Pass 2 picture→node linking (§6.5):** addAssetLink/removeAssetLink (links[] on meta, deduped by nodeId — bytes stay local, the link is an embodiment-local annotation), assetsForNode ("show me what Milkyway looks like"), and buildStandin names linked nodes ("— of Milkyway —"). drainPendingImages (§10 — view_image's stash → a user image message for the next tool round; lives here so both tool loops call it without a cerebellum↔vision cycle). Caps at save (MEDIA_MAX_BYTES 6MB, image mime allow-list). Pure-code readImageSize (JPEG/PNG/GIF/WebP headers, no native lib). buildStandin + contentWithStandins (§6/§7). Never throws into a caller. Off via PROTO_FAMILIAR_VISION_DISABLED=1 — inert until an image arrives
├── describe-input.js        The copy a describer is handed (0.14.123, docs/vision-describe-build-spec.md). prepareDescribeInput: a JPG/PNG ≤1 MB as it is, anything else (WebP, GIF, a big PNG) → JPEG at the 1568 edge, q85, alpha on white, via lazily loaded `sharp` (missing/broken → the stored bytes as before). zaiRefusal says up front when z.ai's Vision MCP would turn a copy away (JPG/PNG only, ≤5 MB). The stored picture is never changed
├── image-raster.js          Measuring a picture's shape as text (measure_image, 0.14.134). Code does every number: the shape is what isn't see-through, else what isn't the border colour (Otsu cut-off), or on request the dark/light parts or one picked colour. Returns size, edges, middle, main colours, a square-cell grid with numbered rows/columns and, optionally, filled stretches per row; a crop keeps whole-picture coordinates. Decodes with sharp via describe-input's loadSharp (absent sharp = a plain error). Not tied to seeing, so a blind connection can still measure. The tool reads a path through own-files.js readOwnFileBytes (read_file's fence, ward-private only) or an image id (view_image's audience gate). Media surfacing module.
├── mood-tag.js              src/avatar/ — the Familiar's face tag `[mood:name]` (0.14.135, docs/avatar-build-spec.md): takeMoodTag strips it from finished text (code left alone; a tag alone on its line takes the line), createMoodStreamGuard keeps it off a live stream and reports it, chainStreamGuards runs it after the DSML guard. Pure. Not the send button's `moodTag` (my human's mood for the tracker).
├── avatar-clients.js        src/avatar/ — apps that show the Familiar's face register here with the moods they can show (tomes/.avatar-clients.json, cached in memory for sync tool composition). The union of active apps' moods (connected, or seen in 14 days) is the mood vocabulary; resolveMood matches name or label.
├── avatar-feed.js           src/avatar/ — the live feed an avatar app follows (0.14.136): busy/idle for turns facing my human (from the turn recorder), sleepy (quiet hours + 30 min without a turn), new outbox items, replies to my human (0.14.137), the mood; feedSnapshot for GET /api/avatar/state and the SSE hello. Sources are wired only while an app is connected.
├── avatar-state.js          src/avatar/ — the Familiar's current mood (tomes/.avatar-state.json): setMood (closed vocabulary, plain reasons), getMoodState (holds avatarMoodHoldHours, then resting), takeReplyMood/takeChoiceMood (strip + set, the one call for outgoing replies), avatarEvents (mood). Off via avatarEnabled / PROTO_FAMILIAR_AVATAR_DISABLED=1; stripping never switches off.
├── late-look.js             One more turn for a picture I answered while still looking (0.14.123). watchLateLook waits on the describes ensureDescribed left `pending`; when any land within 10 min it calls the surface's queue once (once per picture, a failed look released for a later turn to watch). Discord guild rooms queue a `reason:'late-look'` revisit (no re-defer; a real turn in the room supersedes it); DMs and web have none yet. Logged to vision-events
├── zai-vision.js            z.ai coding-plan vision (0.9.5) — on the GLM Coding Plan, vision is NOT on the chat endpoint; it's a separate "Vision Understanding" MCP server (@z_ai/mcp-server, GLM-4.6V) with its own quota pool. This module lazily spawns that server as a stdio MCP child (keyed by API key, env Z_AI_API_KEY + Z_AI_MODE=ZAI), discovers its analyze_image tool + schema (pickAnalyzeTool/buildAnalyzeArgs adapt to whatever it names its image param — path/url/base64 — writing a temp file only when a path is wanted), and describeViaZaiVision() returns the description text. describeAsset (vision.js) routes here when the resolved vision connection is provider 'zai-coding' — so a coding connection assigned to the vision feature spends the coding vision allotment (image describe path; the older text/code coding models can't take live image parts). **Model-aware since 0.11.40:** a natively-multimodal coding model (GLM 5.3 Flash) DOES take live image AND video parts on the same coding chat endpoint (`/api/coding/paas/v4/chat/completions` is the same OpenAI-compat surface as standard z.ai), so it rides live and never reaches this MCP; only a blind coding model (GLM-4.6) describes here. Graceful: any spawn/call failure → {ok:false}, description stays null. Off: PROTO_FAMILIAR_ZAI_VISION_DISABLED=1
├── vision.js                The provider boundary (vision build spec §3, Pass 1–2) — the ONE seam turning media references into provider content-parts. materializeAttachments(apiMessages,{connection,settings,visibleAudiences}) → live `image_url` data-URL parts (capable + within the live budget, newest-first) OR a text stand-in appended to the content STRING (otherwise); returns `stoodInUndescribed` ids so the chat path can background-describe them; a request with no attachments is returned identical, and the internal `attachments` field is stripped from every outgoing message. Audience gate first, fail-closed (a ward-private asset contributes nothing on a gated turn). Capability (§3.1): per-connection `visionCapable` tri-state ('yes'/'no' the ward's word; 'auto' → cache tomes/.vision-capability.json, then a TIGHT name allowlist `looksVisionCapable` — recognised vision families ride live and self-confirm, everything else defaults BLIND → described, never sent an image it may not see. This replaced a blanket "optimistic = capable" that let a text-only primary hallucinate a photo it never saw). isModalityError classifies a modality rejection for the mid-turn hard fallback. **Blind-image confabulation guard:** when any image stands in with NO description (a describe failed), the seam injects a hard system line — the Familiar never describes/guesses/names what's in an unseen image (`blindImageStandins`). **Pass 2:** describeAsset (look-once-keep-forever — resolveVisionConnection picks a capable connection via connectionForFeature('vision')→primary→first-capable; one callProviderChat with the image as a data-URL part; the result is injection-guarded THEN cached via setAssetDescription, never regenerated). **Since 0.14.123** describeAsset walks describeChain (vision connection → fallbackConnectionIds → other describe-capable connections; `visionDescribeFallbacks`), shares one in-flight look per asset (describeInFlight/settledDescribe), hands each describer the describe-input.js copy, logs every attempt to logs/vision-events.jsonl (GET /api/vision-events, Loops → Pictures), and records `meta.describeFailure` when none came through (permanent = every describer refused the file; skipped until the chain or converter changes). ensureDescribed returns `pending` (still looking when the 25 s wait ran out); stand-ins read "still looking" / "couldn't get a look — …" / "tried … didn't come through". **Image→threat scoring (0.9.2, ward-signed §15.1):** scoreImageDescriptionThreat scores the ward's OWN image's DESCRIPTION with the ward's scoreMessage and feeds recordThreat(source:'vision') — FULL weight, RAISE-ONLY, ward-private only; crisis-signals.js/threat-tracker.js unchanged. Fired fire-and-forget from the chat path on the ward's live turn (server.js visionThreatScoringOn gate); off-switch PROTO_FAMILIAR_VISION_THREAT_DISABLED=1. **Video patch (0.11.33, docs/video-build-spec.md):** a `video` media kind rides the same seam — `materializeAttachments` emits a `{type:'video_url', video_url:{data:…}}` part for a **video-capable** connection (`resolveVideoCapable` — a TIGHT heuristic `looksVideoCapable`: Gemini/Qwen-VL/**GLM 5.3 Flash**/explicit-`video`, plus the ward's `videoCapable` tri-state — the connection-editor "Can watch video?" control, 0.11.36; much narrower than vision since a wrong attempt ships megabytes) within a newest-first `DEFAULT_MAX_LIVE_VIDEOS`=1 budget, else a text stand-in with the same blind-confabulation guard + a video legibility line. **`zai-coding` is model-aware for both image and video (0.11.40), not blanket-blind** — GLM 5.3 Flash rides live on the coding chat endpoint. **Describe is image-only and guards at the door (0.11.39):** `describeAsset`/`ensureDescribed` refuse a non-image kind before touching a connection, so a shared video never reaches the image describer (the reported coding-plan `HTTP 400` image-parse error). Inline only (`VIDEO_MAX_BYTES`=20 MB); the modality-reject fallback means a provider that can't take `video_url` degrades to a stand-in, never a 500. `POST /api/media` accepts `video/*`; the web composer attaches short clips raw (no downscale) with a `<video>` thumbnail chip. Off-switch `PROTO_FAMILIAR_VIDEO_DISABLED=1`. **Discord ingest (0.11.34):** `ingestDiscordImages` → `ingestDiscordMedia` also fetches video attachments RAW (no resizer) at arrival, size-capped, under the same audience rule + caps as images (`isDiscordVideoAttachment`, octet-stream→ext fallback). **File-API path for longer clips (0.11.35, `gemini-file-api.js`):** a clip over the inline cap can't ride the OpenAI-compat endpoint, so a longer video goes through Google's native File API + `generateContent` — kept ENTIRELY isolated behind `POST /api/video-understand` (never the `/api/chat` handler), default-OFF (`videoFileApiEnabled`), ward-only, Gemini-only, every failure → `{ok:false}` fallback. Store split: `VIDEO_MAX_BYTES` (20 MB) = inline eligibility; `VIDEO_STORE_MAX_BYTES` (300 MB) = what the store holds; the materializer only inlines ≤ the inline cap, a bigger clip stands in and the endpoint uploads it. Web composer shows a 🎬 "watch full clip" action on a too-big pending video. Unit-tested against a stubbed Google; the live round-trip needs the ward's key (shakeout). Discord long-video + other providers are follow-ups; no video-describe yet
├── unruh/ templates.py      Requirement templates (stewardship Pass 2b, 0.8.20) — a `templates` table (migration 0004, keyed by obstacle tag UNIQUE, one bundle per barrier) + upsert/list/delete accessors, exposed as MCP tools template_upsert/list/delete. Storage ONLY — deliberately NOT schedule nodes, so templates never leak into the schedule window. APPLYING a template is JS orchestration in cerebellum's template_apply: reads an event's payload.obstacle_tags, matches templates, resolve-or-creates each prerequisite task (findScheduleNodes exact-label reuse of an open task, else addScheduleNode — never duplicates) and links a `requires` edge (addScheduleEdge) — SUGGESTED + prunable per instance. schedule_add_event hints (loud) when a tagged event has a matching template. Templates are the Familiar's own editable objects (no ward UI, per spec §3.2)
├── surface-context.js       Consumer pipeline — hard gates + candidate selection + block format. Consequence-aware scoring reads schedule edges (summarizeConsequences: requires/depends_on/blocks/causes → priority pressure + plain "why"). Stewardship Pass 2a (0.8.19) adds an obstacle-radar nudge: a task whose `payload.obstacle_tags` names a real barrier (e.g. "outside") gets +1 pressure and a "worth keeping on the radar" reason, so an outside-the-house errand doesn't slide under the easier tasks
├── surface-events.js        Event store (offers + outcomes) + pure-code tagger + reflection inputs. Store path resolves from REPO_ROOT (tomes/.surface-events.json) — NOT __dirname (that pointed at src/pondering/tomes/ after the 2026-09-07 refactor and froze the real store; §2 fix). `migrateStraySurfaceEvents()` runs once at boot to fold any pre-fix stray file back in (merge by event id, keep newer last_reflection_at, then delete it)
├── village.js               Village registry (V1) — categories/grant sets, villagers (name/nicknames/pronouns/aliases/relation/stance/comm-style/notes/privateNotes/remember consent map/graphNodeId), locations; local mirror (`village.json`) + Phylactery write-through sync (see docs/village-support-design.md). The canonical copy lives in Phylactery's **`meta` KV store** via the `village_registry_get`/`village_registry_set` tools (`village_registry.py`) — routing/gating machine state, deliberately NOT an identity file, so it never appears in `identity_get_all`, the always-injected identity block, or the Knowledge editor's Identity tab. (It used to piggyback on the identity file `custom/village-registry.md`; the get/set tools self-heal that legacy row — move its JSON into `meta`, delete the identity row — and `stripVillageRegistry` in thalamus.js is the belt-and-suspenders guard for the pre-heal window.) The Familiar reaches the registry via the village_lookup / village_upsert tools (privateNotes field-gated to ward-private turns)
├── village-card.js          Shared field-gating for a villager's disclosable registry fields (`disclosableVillagerFields`). ONE policy used by BOTH `village_lookup` (cerebellum.js) and the [Village] presence block, so the two can't drift on what's ward-only: privateNotes ride a ward-private turn and are withheld the instant anyone else is present; pronouns/relation/comm-style/public-notes are always fair game (ward decision 2026-09-16). Surfaces registry fields ONLY — never memories, so recall's own content/audience gate stays the sole path for those
├── village-presence.js      The injected [Village] block — who from my human's Village is in play THIS turn, so pronouns + distinguishing facts are in context at the moment of speaking (the fix for misgendering / can't-tell-people-apart: registry facts used to reach the model only via an on-demand village_lookup it rarely ran). `detectRelevantVillagers` = two signals: `present` (a registered participant the Discord classifier already resolved — high confidence) + `mentioned` (a villager's name in the turn text — whole-word, case-insensitive, name-parts ≥3 chars so short names don't collide with ordinary words). `buildVillagePresenceBlock` renders a lean first-person block via the village-card gate (empty when nobody's in play, so prompts stay lean by construction); rides the existing turn (no new LLM call). Wired at three seams: server.js /api/chat (text) + discord handleTurn (participants+text) + discord revisit (participants). Off: `villagePresenceEnabled` (default ON) + `PROTO_FAMILIAR_VILLAGE_PRESENCE_DISABLED=1`; fail-closed (a bad registry read → empty block, never a broken turn)
├── own-files.js             Sandboxed read-only access to the Familiar's own checkout — resolves repo-relative paths inside the root, denies secrets (settings.json, .env) + build noise (node_modules/.git/.venv), size-caps + text-only. Backs the list_files / read_file tools (list_files pages a long folder, 500 entries each, and can sort newest-first or filter by name; it used to stop at 500 in disk order without saying so, 0.14.160) AND `searchSessions` (content search across `logs/*.json`, recency-ranked snippets + the log path to read next; same denylist) behind the search_sessions tool — all ward-private only. `readOwnFileBytes` (0.14.134) reads a whole binary file through the same fence, capped, for measure_image to decode in code; bytes never reach the model. `loadSessionLog` loads a log through the same fence for read_file, which reads a long file in parts via `src/files/` (`file-parts.js` cuts and formats, `part-labels.js` writes what each part is about, `read-file-parts.js` puts them together; see "Long files in parts")
├── websearch.js             Web access (opt-in, 0.7.0) — backs the look_up / web_search / read_webpage tools. look_up (0.7.19) answers definitions/facts/overviews from keyless official reference APIs (Wikipedia action API + DuckDuckGo Instant Answer API), no scraping/no setup. web_search finds pages; searchWeb resolves the human-chosen backend: webSearchBackend ∈ {basic → in-box keyless DuckDuckGo HTML scrape (no setup); api → a provider adapter (Marginalia/Tavily/Brave/Google) via webSearchApiProvider+key}. ANY backend failing falls through to the keyless floor — a wrong key / down provider never leaves the human without search. Each search logs which backend actually served (`[websearch] "q" — served via …` / `… failed […]; fell back to built-in keyless search`) so a silent fallback is visible (0.7.28). Owns the SSRF guard (scheme allow-list + resolved-IP block of loopback/private/link-local/metadata + redirect re-validation), the fetch timeout, and the linkedom→@mozilla/readability→turndown extraction with provenance stamping — the html→framed-markdown half is `extractReadable(html,{url,maxChars})`, SHARED with the browser read path (browser.js) so live-DOM and static reads produce byte-identical output. cerebellum registers the defs + delegates; gated by webSearchEnabled / PROTO_FAMILIAR_WEBSEARCH_DISABLED=1. (The managed local engines — SearXNG/4get/LibreY — were removed in 0.7.38; Marginalia + APIs + the floor cover the same ground without the install/spawn machinery.)
├── reddit-reader.js         Reddit via its JSON API (0.11.29). Reddit's anti-bot wall 403s automated BROWSER traffic before render (and the datacenter-IP `.json` too), so `read_webpage` routes any reddit URL here BEFORE the browser/static path. `redditApiPath` normalises a front-end URL to its `.json` endpoint (bounded `limit`, `raw_json=1`); `fetchRedditJson` fetches it through websearch.js's `guardedFetch` (SSRF guard reused; a `headers`/`method`/`body` override was added there for a descriptive UA + JSON Accept + the OAuth POST). Two tiers: **public `.json`** (default, zero setup — works from a residential IP where the browser fingerprint is blocked) and, when `redditCredentials` is complete, the **sanctioned OAuth API** (script-app password grant → bearer on `oauth.reddit.com`, token cached in-memory, never persisted) which never touches the anti-bot wall. `parseRedditReadable` renders a comments page (post + threaded top comments) or a listing (numbered posts) into clean text, then `readReddit` runs it through injection-guard (comment bodies are user-authored) and returns `{ok,text,hard}` — a definitive block/auth outcome (`hard`) is surfaced honestly instead of falling through to the also-walled browser. Credentials + UA come from env FIRST (`PROTO_FAMILIAR_REDDIT_CLIENT_ID` / `PROTO_FAMILIAR_REDDIT_CLIENT_SECRET` / `PROTO_FAMILIAR_REDDIT_USERNAME` / `PROTO_FAMILIAR_REDDIT_PASSWORD` / `PROTO_FAMILIAR_REDDIT_USER_AGENT`) then Settings (`reddit*` keys, synced); off-switch `redditReaderEnabled` (default ON) + `PROTO_FAMILIAR_REDDIT_DISABLED=1`. **Browser-session tier (0.11.30):** Reddit also blocks server-side `.json` at the network layer (not just by IP), so `fetchRedditJson` inserts an authenticated **`browser-session`** backend between OAuth and public — `deps.contextFetch` (→ `browser-driver.contextRequest`, the ward's real browser fingerprint + logged-in session) fetches the `.json`, trusted only if it returns real JSON; `read_webpage` wires `contextFetch` on the ward's own turn only (the session is theirs).
├── reader-router.js / reader-doctor.js  Gated-site reading (0.11.30, docs/reader-router-build-spec.md). The durable answer to "AI can't read this site" is per-site "primary + fallback" backends off the ward's authenticated browser, plus a way to SEE what's open. `reader-router` is the site REGISTRY (`READER_SITES`: hosts + ordered backend chain + the one-line unlock; `readerSiteFor`, `runReaderChain`). `reader-doctor` runs bounded live probes and renders "🟢 reachable / ⚫ blocked (+ what unlocks it)" — the `reader_doctor` tool (first-person) + `GET /api/reader-doctor`. Reddit is the first wired site (oauth → browser-session → public-json); LinkedIn/Quora/Medium/Twitter are follow-up passes via `browser-session`/`browser-read` off the logged-in profile.
├── browse-gate.js           Import-free answers to "is browsing on?" (`browseEnabled`) and "is my browser how I read pages?" (`browserReadsPages` = on + `webReadBackend` not 'static'; `pageReaderTool`) — shared by `composeActiveTools` (which keeps the browser engine out of cerebellum's static graph) and `browser.js` (re-exports them). 0.14.65
├── page-read.js             The page-reading ladder, moved out of the read_webpage executor (0.14.65): a registered gated site's own reader (Reddit) → the live browser read → the static floor. `readPageText(url, {settings, ctx, liveRead, deps})`; read_webpage runs all of it, browse_open's fallback runs it with `liveRead:false`. Never throws
├── browser.js               Internet navigation — Pass 1 spine + Pass 2 eyes/hands + Pass 3a safety gates (docs/browser-build-spec.md; 0.11.x, opt-in/default-OFF). Pass 3a (0.11.3): site modes (`siteModeAllows` — open/blocklist/allowlist, subdomain match, fail-closed; enforced at browse_open + browseRead AND on page-TRIGGERED top-level navs via a driver route interceptor that aborts a disallowed main-frame navigation), hardened credential/payment fill refusal (autocomplete cc-*/current-password + name/inputmode heuristics in browser-lens.isProtectedField, over autocomplete/inputmode now captured by the DOM walk), and a Settings "browser activity" viewer (GET /api/browser-actions + /api/browser/status). A site-blocked read returns a DISTINCT `blocked` signal so read_webpage honours the block instead of falling through to the static floor (and browse_open's plain-read fallback never runs for a blocked site). **0.14.65:** browse_open takes a `level` (`text` = read the page in one call) and an injected `fallbackRead` — the browser-first reading rule, see "Web tools" below; the driver now records the page's HTTP status (`pageData.httpStatus`) so a 401/403/429/5xx turn-away is recognised as a failure. Pass 2 (0.11.1) adds: browse_screenshot (saves a PNG media asset, returns an id the executor pushes to _pendingImages so it rides the SAME turn on a vision-capable connection — capable-turn-gated like view_image), browse_tabs (list/switch/close), browse_history (query the audit log), and downloads→media on an act (size-cap + mime allow-list, never an executable). **read_webpage re-backing (0.11.2):** browseRead reads the LIVE JS-rendered DOM (driver.readPage → an ephemeral, cap-exempt tab → page.content()) through websearch.js's SHARED extractReadable, so browser + static output can't drift; the read_webpage executor routes here when shouldBrowserRead (browseEnabled + a browser exists + webReadBackend != 'static') and falls back to the static floor on any failure. The executor-facing browse_open/see/act/close ops: tie the engine (browser-driver.js) to the pure lens (browser-lens.js), sanitise every string leaving the lens through injection-guard, FRAME page content as Stranger-tier external speech (read, never obeyed), audit-log every action, and degrade any engine failure to a calm first-person line (never a throw into the turn). browseEnabled gate + PROTO_FAMILIAR_BROWSE_DISABLED=1. cerebellum's browse_* executors dynamic-import this (heavy engine out of the static graph); WARD-ONLY (a gated villager turn is refused). read_webpage is NOT re-backed this pass (Pass 2, spec §11). **Reader mirror (0.11.28):** `browse_open` takes an optional `reader:true` — a per-browse opt-in that swaps a URL to a lighter, reader-friendly mirror when a well-known one exists (`readerMirrorUrl`: Reddit's www/new/np/amp/m front-ends → old.reddit.com, path/query/hash preserved), noted in the result and a safe no-op elsewhere (old.reddit/media/api hosts and non-reddit URLs return null). The Familiar chooses it per browse when an app-style page reads badly; nothing is auto-rewritten.
├── browser-driver.js        The engine: lazy playwright-core (optionalDependency — server boots without it), Chromium channel-detect (findChromium: PROTO_FAMILIAR_CHROME/CHROME env → PLAYWRIGHT_BROWSERS_PATH cache → browser/pw-browsers → system installs) with a BACKGROUND auto-fetch when none is found (startChromiumFetch shells out to playwright-core's own install CLI into browser/pw-browsers — it owns the version pin + checksum; the first browse call kicks it off and returns "setting up", status() surfaces install state, a later call finds it ready — never blocks a turn), one persistent context (browser/profile, git-ignored) launched THROUGH the guarded proxy, tab registry + hard cap (browseMaxTabs), idle reaper (browseIdleMin), crash supervision, GET /api/browser/status. extractPageData runs ONE in-page DOM walk → the lens shape with a code-computed unique CSS path per node (the act-time resolver; no held ElementHandles — verified against playwright-core 1.62.1 where page.accessibility is gone). extractPageData also emits IMAGE nodes (0.11.15: img/[role=img]/named-svg/figure/canvas, named or ≥100×100, capped 40, each with a css) so the model can perceive pictures and scope a screenshot to one. act() enforces the §4.1 dialog policy (confirm defaults dismiss; on_dialog:'accept' only for a benign one) + protected-field refusal + act-time unique-match-or-error + a generation guard (a nav / DOM rebuild bumps the page generation via framenavigated; a ref from an older generation errors to a re-observe). **JS-render settle (0.11.23):** navigate/readPage/act go through `settlePage(pg)` after `domcontentloaded` — a bounded (best-effort, can't hang) wait for `load` → a short `networkidle` → a small floor, so an SPA / framework / Carrd-style page finishes loading + WIRING its interactivity before the first read or after an act. Without it the snapshot read a half-built page and a click landed on an un-wired element and appeared to do nothing (the reported "sees some links, nothing reacts" on a JS-driven site); the fixed 150ms post-act wait is now this settle, so a client-side route / hash-nav / section-swap lands before the re-snapshot (a URL/hash change is surfaced by `computeDelta`'s before/after url diff). **Open shadow-DOM piercing (0.11.28):** the in-page walk collects every OPEN shadow root (nested included) and queries nodes/images across all of them, and appends each shadow root's own `innerText` — because `document.querySelectorAll` AND `innerText` both skip shadow content, so a web-component site (Reddit's `shreddit-*`, many framework apps) used to read as empty chrome. A shadow-DOM node can't be addressed by a document-rooted CSS path, so such elements are stamped a unique `data-pfsx` marker and addressed by `[data-pfsx="…"]` (Playwright's locator pierces open shadow roots — verified live); light-DOM nodes keep their natural `uniqueCss` path unchanged (zero regression). **Page-level scroll (0.11.15):** `scroll` with NO ref moves the viewport (value up/down/top/bottom via window.scrollBy/To) to reveal below-the-fold / lazy-loaded / infinite-scroll content, then re-snapshots — distinct from `scroll` with a ref (scrollIntoViewIfNeeded). Pass 2 adds screenshot({scope}), tab ops (list/switch/close), and download capture (page 'download' → takeLastDownload). **`contextRequest(url,{headers})` (0.11.30):** an authenticated fetch THROUGH the persistent context (`context.request`) — the ward's real browser fingerprint + profile cookies + logged-in session, still tunnelling the guarded proxy — the door past network-layer blocks / login gates (Reddit's browser-session backend; the general primitive for the gated-site reader router). **CDP mode (0.11.31, `browser-cdp-arm.js`, docs/browser-cdp-mode-build-spec.md):** `ensureContext` branches to `connectOverCDP('http://127.0.0.1:9222')` (loopback ONLY) and drives a DEDICATED tab in the ward's OWN running Chrome when a per-task arm is live — the natural way past login walls / anti-bot on sites the ward is signed into. Inert by two independent human gates: the ward launched Chrome with `--remote-debugging-port=9222` themselves AND armed a scoped, time-boxed grant (`POST /api/browser/cdp-arm {domain,minutes}`, 15-min default / 60 ceiling; the model has NO tool to arm — it can only ask). Under CDP the SSRF launch-proxy floor is gone, so the network gate degrades to a per-tab URL allowlist == the armed domain (`armAllowsHost`, fail-closed, private/loopback literals refused). **Hard invariant:** teardown DISCONNECTS (closes only our tab, then the CDP connection) — NEVER the ward's context/browser. Arm expiry mid-task drops to the owned profile, audit-stamped (`mode:'cdp'→owned`) with a first-person note (RULE B). Every other §5 guardrail (injection/Stranger-tier, no-purchase/credential, ward-only, autonomy-grants) holds unchanged app-side. Settings `cdpModeEnabled` (default OFF, gates arming) + hard off-switch `PROTO_FAMILIAR_BROWSER_CDP_DISABLED=1`. **One-click setup (0.11.32, `cdp-launcher.js`):** `POST /api/browser/cdp-setup` writes a double-clickable launcher to the Desktop (`.cmd`/`.command`/`.desktop`, pure `launcherPlan` per OS) that opens Chrome with the debug port on a **DEDICATED profile** (`--user-data-dir`, not the ward's everyday Chrome) — so the setup step needs no command-line surgery AND the ward's real profile (bank/email) is never exposed to the port (a ward-approved safety improvement over the spec's "your everyday Chrome"). The app writes a shortcut; it still never launches Chrome itself (gate 1 intact — the ward chooses to run it).
├── browser-lens.js          The cognition layer (spec §3) — PURE, no playwright: PageData → leveled, ref'd, token-capped snapshots (outline/actions/text/full) + code-computed delta verdicts. **Refs are MEANING-BEARING slugs (0.11.14):** buildRefTable/mintRef assign each interactable a slug of its accessible name (role when unnamed), collision-suffixed (add-to-basket, quantity, button-2) via the shared slugifyLabel — the readable-slug-id law applied to page elements, so an LLM picks the right handle far more reliably than an opaque r14 (still code-minted, ephemeral, resolved by the code-held locator). **resolveTarget** powers select-by-text: browse_act may name a `target` (visible label, optional `role`) instead of a ref — exact-name→substring→slug match, unique→ref / several→candidate refs / none→re-observe; code owns disambiguation. **Images are perceivable (0.11.15):** the DOM walk emits image nodes (img/[role=img]/named-svg/figure/canvas, meaningful ones only), buildRefTable refs them, and renderSnapshot adds an `[images]` section — so the model KNOWS pictures are on the page and can `browse_screenshot scope=<image-ref>` to look at one (it reads text, not pixels, so without this it couldn't decide to screenshot). isProtectedField flags password/file/credential fields. Fixture-tested without a browser.
├── browser-proxy.js         The SSRF enforcement floor (spec §5.1) — a small in-process CONNECT proxy Chromium launches through: the SINGLE DNS-resolution point, runs websearch.js's isBlockedIp over the real connect target and pins the checked IP, so main-nav + subresources + DNS-rebinding are closed together (context.route can't see the resolved IP; a pre-goto check races a rebind).
├── browser-audit.js         Append-only audit of every browse action → logs/browser-actions.jsonl (GET /api/browser-actions). The mirror of discord-write-log.js; never throws.
├── browser-grants.js        Sovereignty surfaces (Pass 3b, spec §5.9): the autonomy-grants reader + credentials vault. readGrants() re-reads browser/autonomy-grants.json per call, requires the `acknowledgment` sentence to match ACK_SENTENCE exactly (surrounding whitespace tolerated) or every grant is false (the shipped state); returns {credentials, payments, captchas, autoSubmit, active}. readVaultEntry(name) reads browser/credentials-vault.json (site→user/secret) ONLY under a credentials/payments grant, returns {user, secret} for CODE to type — the secret never enters a prompt/log/audit; the model only ever names the entry. Both files are git-ignored AND on the own-files.js denylist so no Familiar tool can read them. Grants are logged loudly at every browser launch and surfaced in browserStatus(); browse_act stamps the grant it used on the audit entry. The fill-source decision itself is pure in browser-lens.evaluateFill (protected field → vault secret under the matching grant only; a payment field needs `payments`, a credential field `credentials`; a plain field takes model bytes and refuses a stray secret). browse_handoff hands a moment back to the ward: with a display it opens the page HEADED on the SAME profile (openHeaded closes the headless context first — one Chromium per profile — and holds a module-level `handoff` state), the ward acts + clicks "hand it back" (POST /api/browser/handback → completeHandback: close headed, relaunch headless at the same URL, now signed-in via the persisted cookies); while awaiting handback the browse ops wait (isAwaitingHandback) and a failed headed launch parks honestly. Without a display it parks + is honest (0.11.6); the [CONFIRM]-domain submit gate (browseConfirmDomains) refuses a submit-shaped act on a listed domain unless the autoSubmit grant lifts it. browseConfirmMode (0.11.5): 'refuse' (default) hands back; 'ask' HOLDS the act as a pending confirmation (driver state.pendingConfirms) the ward resolves OUT-OF-BAND via POST /api/browser/confirm (a Settings button, never a model tool arg — so a page can't talk the model into self-approving); approval resumes the stored act generation-guarded, decline drops it, and the held tool-result never claims it acted.
├── websearch-providers.js   Proper search-API adapters (0.7.20; marginalia 0.7.37) — braveSearch / tavilySearch / googleSearch / marginaliaSearch, one small JSON client each (no scraping), all returning the same {rows}|{error} shape searchWeb dispatches through (API_PROVIDERS registry). Marginalia is an INDEPENDENT small-web index whose "public" key needs no signup (API-Key header; 503 when the shared key is rate-limited). Provider hosts are sanctioned public endpoints (not the SSRF-guarded read path); missing/bad key → {error} → searchWeb degrades to the floor
├── guide-chat.js            In-modal web-search explainer (0.7.29) — the SAME Familiar, scoped to explaining the search-backend options in plain language. buildGuideSystem() assembles a STRIPPED context (framing + identity layer via enrich staticOnly + the four prompt fields + a tools-info block with honest per-option trade-offs and Brave/Tavily signup steps + a no-jargon block), macro-resolved. Explainer only: no tools, no memory/graph/temporal/care-check, not persisted/memorised. Backs POST /api/guide-chat. Off-switch PROTO_FAMILIAR_GUIDE_CHAT_DISABLED=1
├── web-fetch-util.js        timedFetch — a shared fetch-with-AbortController-timeout used by the search-API provider adapters (one place, not copy-pasted). Not the SSRF guard; just the timeout + JSON defaults for sanctioned backends
├── audience.js              Audience grant resolution (V3) — union/intersection/ladders, fetch eligibility, identity section markers; consumed by thalamus.enrich() and the Discord router
├── discord-gateway.js       Discord gateway adapter (V4+V5+V6) — bot-token WebSocket presence; DM policy + mention-only guild replies, per-location sessions, V3 gate applied before every reply; text written alongside a tool round is posted when that round ends (`postRoundText`, 0.14.144, web-stream parity: a whole answer written with tool calls was never posted), through the same cleaning as a reply (`prepareRoomText`: room gate, timestamps, mood tag, written-out calls, control tags); history per turn (buildHistoryForPrompt): the whole session in my human's own room, like the web chat (0.14.139, ward decision: the 30-line cap was never signed off), the last 30 conversation lines in a shared room; V5: per-location connection routing (location.connectionId → settings.connections → primary fallback; a room's or feature's own connection whose model the provider retired is passed over for the main one, `src/util/models-gone.js`, 0.14.164: the first "model gone" answer (410 / "retired" / model not found) is recorded in `tomes/.models-gone.json`, my human gets one note, and a Discord turn that hits it retries on the main connection) + hourly token-bucket rate limiting (tomes/.rate-limits.json, ward outbox notice on exhaustion — once per window, 0.14.157: keyed on the window's reset time with `enqueueOutbox` `onceForOrigin`, because the open page acknowledges each notice as it shows it and an unseen-only dedup sent one per blocked message); V6: relayToDiscord() REST send (DM-open or channel post) backing the relay_message tool; with `record` (relay_message, warm villager reach-outs; never the pushes to my human's own DM) the sent line is added to the recipient's own conversation as mine (`relayed: true`, queued behind any turn in that room, not awaited) and to `logs/relays.jsonl` (0.14.160: a relay used to leave nothing I could read back, and my turn in their DM never saw what I'd sent); **vision Pass 3 (0.9.4): arrival-time image ingest** — ingestDiscordImages fetches image attachments AT ARRIVAL (CDN URLs are ephemeral) via the media proxy's own resize params (discordResizeUrl, long edge 1568, no image lib), saves through saveAsset with origin.surface='discord' + origin.speaker + the room's audienceTag; ward always, registered villager yes, stranger never; caps MAX_IMAGES_PER_MESSAGE + discordMediaPerHour (default 20, per-location hourly, in-memory); observeMessage ingests too; materializeAttachments wired into handleTurn's apiMessages (once, rides every tool round, fail-closed on the room's visible audiences); failed fetch → [image failed to load] note; both history .map() blocks preserve attachments; off-switch PROTO_FAMILIAR_DISCORD_DISABLED=1
├── knocks.js                Village knock list (V4.x) — contact attempts from unregistered people, captured for one-click registration in the Village editor; tomes/.village-knocks.json, capped, metadata only
├── blocklist.js             Village block list (0.14.97) — accounts the ward never wants reaching the Familiar; a context filter, not a platform block. Stored as `registry.blocked` [{platform:'discord', id, label?, names?, addedAt}] (village.js normalizes + syncs it to Phylactery with the rest of the registry; blockAccount/unblockAccount are the ward-only mutations). Pure helpers: sanitizeBlocked, blockedIds, isBlockedAccount, withoutBlockedLines, BLOCKED_NAME. Enforced at every seam: discord-gateway.classifyMessage returns `{action:'ignore', reason:'blocked'}` before storage, knock capture, media ingest, threat scoring, observe or call-text interleave (the ward is checked FIRST, so no list can silence them; the dispatch counts drops in `status.blockedDropped`, never content); stored Discord user lines now carry `authorId` (never rendered to a prompt) so buildHistoryForPrompt + carriedExchange drop a blocked account's pre-block lines (older lines without an id match the entry's listed `names`); memorization.processJob filters the slice the same way; resolveMentions/directedAtOthers name a blocked account `someone I've blocked` (their display name is their own text); relayToDiscord refuses to DM one; voice: the call adapter never subscribes to a blocked speaker (joinSpec.isBlocked → village.isBlockedAccountSync, a cache of the last registry read/write), runTurn drops one blocked mid-utterance, and the roster names them neutrally with no greeting. The voice AUDIENCE still counts a blocked listener (they can hear), so blocking never loosens what is said aloud
├── injection-guard.js       Prompt injection immunization — pattern scanner + sanitizer (span-surgical, conservative false-positive budget; escape-tolerant bracket markers). WIRED (0.8.57) at the two genuinely-external inbound boundaries: web text (websearch.js — search titles/snippets, look_up reference text, read_webpage extraction; URLs deliberately untouched) and Village communications (discord-gateway.js inboundContent() — villager/stranger text only). The ward's OWN words are never sanitized on any path (threat scoring must read them raw; a redacted distress line could read as a jailbreak to triage), and no OUTBOUND path (replies, relay_message, relay_to_ward, trusted-contact delivery) passes through it — the guard is inbound-third-party-only, which is what keeps relay and triage structurally unblockable by it. NOT applied to Phylactery/Unruh recall (first-party stores; villager-written memories carry provenance labels instead) or gcal event titles (the ward's own calendar)
├── memorization.js          Persistent per-session memorization queue + worker; V7: buildSharedRoomPrompt variant selected when audienceTag !== 'ward-private' — focuses on ward-only facts, skips unregistered-third-party detail. Source-aware consent (0.8.88): direct ward-self facts kept on implied consent, only third-party/group-room facts ask; extractor tags temporality (episodic→daily dated / standing→ward register). Deferred follow-ups: the ward-private `buildPrompt` also asks for `follow_ups` (things I said I'd do this session but never backed with a tool) on the SAME call — `parseFollowups` + `createSessionFollowup` (recent-ponderings.js) store each; gated by `followupsEnabled` (default ON) / `PROTO_FAMILIAR_FOLLOWUPS_DISABLED=1`. **Villager legend (2026-09-16):** `buildVillagerLegendBlock` injects a compact "People here" card for each Village member who appears in the slice (a speaker, or anyone named in the transcript — word-boundaried), so the extraction gets their **names + pronouns** right and doesn't re-note standing facts. Fields come from `disclosableVillagerFields` (the ONE shared disclosure policy — pronouns/relation/comm-style/public-notes always fair game; privateNotes ride a ward-private slice only, withheld in a shared room). Registry loaded once per job (reused by the remember gate); returns '' when no villager appears → the prompt is byte-identical to before. Passed as a trailing arg to both `buildPrompt` and `buildSharedRoomPrompt`
├── session-bindings.js      The shared "current conversation" pointer (`ward-private → {sessionId,lastTurnAt}`, `tomes/.session-bindings.json`, in-process locked). Auto-unify: the ward's web private chat and their Discord DM resolve THE SAME session through this — a DM appends to the web's current conversation and vice versa. Villager DMs + guild rooms are never unified (they keep per-location sessions in `.discord-map.json`). Off-switch `PROTO_FAMILIAR_SESSION_UNIFY_DISABLED=1` + the ward toggle `sessionUnifyEnabled`. The web claims it on send via `POST /api/session/active` and ADOPTS it on open via `GET /api/session/active` (scoped — never a villager DM); the gateway's ward-DM path resolves it in `sessionForLocation({bindKey})`. **Live sync:** the open web session polls `GET /api/logs/:id?afterCount=N` (~3s, tab-visible + not-mid-send) and APPENDS new turns from the other surface — a hard composer-safe invariant (`pollSessionDelta` in `public/app.js`): it never re-renders or touches `#user-input`, only appends bubbles to `#messages` (a rare tool-carrying turn re-renders the message list, still never the composer).
├── proactive-session.js     Records the Familiar's OWN proactive messages (reminders, event/weather alerts, "a thought from me", triage check-ins — `WARD_CONVERSATIONAL_KINDS`) into the unified ward session as assistant turns, so it knows it sent them (no re-sending the same reminder) and a Discord DM reply isn't context-less. `appendWardProactiveTurn` lands the message in the currently-bound ward-private session (merge-by-id), minting + binding a fresh one when there's none or it's idled past `SESSION_IDLE_ROTATE_MS` (so the reply threads to THIS message). Wired at the one seam every proactive item passes — `cerebellum.enqueueAndDispatch` — gated by kind (relays/notices/page-watch excluded). Discord reads history from the log each turn so the DM reply continues a real thread. **Web reconciliation (0.11.90):** the browser already injects proactive items into the transcript (`injectOutboxAsChatMessage`), so the server append and that injection share ONE stable id — `proactiveMessageId(outboxId)` → `outbox:<id>`, hand-mirrored in `public/app.js` — so the log merges them to a single copy and the browser shows them once: `pollSessionDelta` skips `outbox:`-prefixed turns (the injection owns their display, with the ping + ack), and the injection no-ops when the id is already in `state.messages` (loaded from the log on open). Without the shared id the two paths double (log-level → Discord, and on web). Never throws — a failure never sinks delivery. Off-switch `PROTO_FAMILIAR_PROACTIVE_SESSION_DISABLED=1`
├── session-search.js        Raw-transcript search — the companion to `recall` (which searches Phylactery's distilled memories): `searchSessionLogs({logsDir,query,sinceMs,beforeMs,days,limit})` reads the actual session logs so the Familiar can find what was literally SAID. With no `days` or `sinceMs` it searches every log (0.14.141, ward decision: the old 14-day default and 60-day ceiling were never signed off and put everything older out of reach); `days` only narrows when asked for. Two ways in: a text query (words we'd have used) OR a time window (`sinceMs`, `beforeMs`) read back keyword-free, newest first and a batch at a time — the reliable "did my human already tell me how it went?" check for the noticing loop, since an answer ("wasn't as scary") often carries none of the event's keywords. Scope (`isWardReadableLog`): the ward's own chats (web + ward DM), private voice, AND the GROUP rooms they share are read — the tool only ever RUNS on a private ward turn (the executor fail-closes on a gated villager turn, `discordReadAudiences(ctx) !== undefined` → refuse), so results never reach a villager regardless. A villager's 1:1 DM is the one line held back (private to that villager) unless `includeVillagerDms` is set. Tool is `core` (ward chat + noticing toolset); never granted to villagers. Pure over the fs, never throws.
│                            **Reading further back (0.14.195, `src/sessions/read-back.js`):** a stretch stopped at its newest 20 messages with no way to the older ones. Each batch now ends with the exact `before` that brings the next (code-made, offset and milliseconds included; a batch never stops in the middle of one moment, since imported logs hold many messages with the same time). `limit` is the Familiar's own choice, 1–200 (ward decision; default 20 for a stretch, 8 for words). The butler stays at 20 a batch because it reads whole messages, and pages the same way. Times the Familiar writes in `before` are the ward's clock. Messages without a timestamp only match by words. Who may be read is unchanged.
│                            Sessions list search (0.14.141): `GET /api/logs/search?q=` returns the session ids whose messages contain every word (own-files.js `searchSessions`, the same helper as `search_sessions`); the Sessions list (chat sidebar + Knowledge) filters by place, date (local and English month names) and model at once, and by what was said once that returns; the newest-first view has month headings. `search_sessions` (the `files` module) also surfaces on "do you remember…" phrasing.
├── session-log.js           Shared `writeSessionLog(data,{logsDir,merge})` — **per-session in-process lock + atomic tmp+rename**, and with `merge:true` reads the on-disk log first and **unions messages by id** (`mergeMessages`, timestamp-ordered, id-less legacy = earliest prefix) preserving set-once `location`/`startedAt`, so the ward's UNIFIED web+Discord session never loses a turn one surface appended while the other was writing. Plus `stampMessages` (id/timestamp safety net), and `turnMessages(user,assistant,{speaker})` (the one place a call's turn pair is built — id + real accumulation-time timestamp + a `speaker` on the user turn when known). The one place a conversation lands in `logs/` as a reviewable session. Used by the Discord gateway AND both voice-call servers: a voice call (web + Discord) lands as a reviewable session log the ward can open in the Sessions tab, not only as extracted facts — web at `ward-private`, each Discord segment stamped with ITS audience tag (a villager's segment never ward-private), written on hang-up before memorization, each half independent. Each voice log carries a real `location` (web: `{platform:'voice'}`; Discord: `{platform:'voice',kind:'discord',label:'Discord voice call'}`) so the Sessions tab labels + types it as a voice call rather than "Web chat" — and `sessionLocationLabel` re-labels legacy Discord voice logs (origin `voice-call-discord`, no location) too (0.11.82). GROUP calls: the room session attributes each turn to the villager who spoke (`speaker`, matching Discord text) so memorization and the reviewer both read who-said-what; `createMessageEl` renders the speaker's initial + name. Off-switch `PROTO_FAMILIAR_VOICE_SESSION_LOG_DISABLED=1`
├── outgoing-filter.js       Pillar D outgoing gate — semantic check before delivery; retries up to budget then safe-refusal
├── providers.js             Shared chat-completions URL map (used by server.js + thalamus.js) + `resolveReasoningEffort(conn)` (0.11.20): always-on-thinking models (GLM-5.3 made thinking mandatory, `reasoning_effort` defaulting to `max`) spend their whole token budget reasoning and return empty content — surfacing as a raw "thinking dump" and, on the empty/throw paths, dropping the user's own message. Per-connection `reasoningEffort` (`low`/`high`/`max`/`off`): explicit values sent for any provider; UNSET → auto-`low` ONLY for the z.ai family (zai/zai-coding), nothing elsewhere (so a Gemini or non-reasoning NanoGPT model can't get an unknown-param 400 from a default). Applied in the Discord turn (callChatRaw) + the web `/api/chat` payload; the client sends the active connection's `reasoningEffort` (rides the existing connections sync)
├── llm-call.js              One chat-completion call for the autonomous background loops (pondering / reach-out / memorization / tome-graduation) — replaces four byte-identical `defaultCallLLM` copies. THINKING-MODEL handling lives here: a reasoning model bills its chain-of-thought against `max_tokens`, so a small cap returned an empty `message.content` (the "Provider returned empty content" the loops logged). `callProviderChat` uses a generous default cap (free for non-thinking models — they stop when done), falls back to `reasoning_content`/`reasoning` when `content` is empty (`extractContent`, shared with memorization which keeps its own finish_reason handling), and throws a diagnostic naming `finish_reason` (=length → raise the cap) instead of a bare mystery. The safety-critical triage call in `cerebellum.js` (silence-triage) now routes through this too (ward-signed, 0.8.82): its cap was 600 with no reasoning handling, and its empty-content path returns `action:'wait'` — so a thinking model there degraded to a SILENT no-op on a distressed ward (the 1.5-hour-silence class). The call now uses `callProviderChat` (cap 4000 + reasoning recovery); the decision logic is unchanged — a genuine transient failure still degrades to the safe `wait`, never a fabricated decision. **`extractTurnReply(choice)` (0.11.20)** is the INTERACTIVE-turn counterpart to `extractContent`: content wins, but an empty content at `finish_reason='length'` returns `''` (budget exhausted mid-thought — NOT an answer) so a caller never surfaces raw chain-of-thought as the reply (the GLM-5.3 thinking-dump); only a non-length empty falls back to `reasoning_content` (the legitimate proxy-parking case). `callProviderChat` gained an opt-in `reasoningEffort` param — passed by chat callers, NOT by the ward-signed triage call (its request stays byte-identical). **Bounded by default (0.14.64):** every call carries a wall-clock deadline over headers AND body (`timeoutMs`, default `PROVIDER_CALL_TIMEOUT_MS` = 300s, override `PROTO_FAMILIAR_LLM_CALL_TIMEOUT_MS`; only an explicit `0` opts out) plus an optional caller `signal`; expiry throws an error named `TimeoutError` naming provider/model + seconds. `deadlineSignal` / `isTimeoutError` are the one shared implementation (the Discord turn path uses them too) — see *Provider-call deadlines*. **Reasoning goes back across tool rounds (0.14.119):** `reasoningOf(message)` reads a thinking model's chain of thought from either field (z.ai/DeepSeek `reasoning_content`, NanoGPT `reasoning`), and `assistantToolTurn({content, toolCalls, reasoning})` builds the assistant message both tool loops (`runToolCallLoop` and the `/api/chat` streaming loop) send back on the next round, with the reasoning as `reasoning_content`. DeepSeek requires this whenever tools are offered (its API 400s without it; NanoGPT silently accepted the omission, so the model read its own tool calls without the thinking behind them). Probed 2026-10-30: NanoGPT and z.ai both take `reasoning_content` into the context and ignore `reasoning`. Only reasoning the provider sent is echoed, so a provider that sends none sees the old shape. Within a turn only: reasoning from earlier turns is not stored or replayed (DeepSeek asks for that too; it changes the stored message shape, so it waits for the ward).
├── (write results)         A WRITE executor's success branch returns `okResult(fullText, {id})`, which the `executeToolCall` boundary renders as `ok: <what happened>` (+ ` (id: …)` when the text doesn't carry it). It rendered as a bare `ok` from 0.8.13 ("quietOk") to save tokens that recurred every turn; that reason went away in 0.12.4 when `collapseToolTurns` stopped carrying results into later turns, and the bare "ok" hid what a write did, so 0.14.113 shows the full text within the turn (the next turn's app record still reads "ok", via `resultLabel`'s `^ok`). The contract: ONLY genuine success branches opt in (the boundary never classifies text, so a failure can never read as success); READ tools never opt in (the result IS the payload); load-bearing successes keep their own text (contact_trusted_person, show_crisis_resources, schedule_push_to_google, schedule_export, memorize_now, village_upsert, convert_ids_to_slugs). The old escape hatch PROTO_FAMILIAR_QUIET_TOOLS_DISABLED is gone.
├── schedule-availability.js Coarse availability (stewardship Pass 4, 0.8.24) — LABEL-FREE-by-construction free/busy per day-part (morning/afternoon/evening) for coordinating with a villager the ward permitted. computeAvailability(nodes,{nowMs,days}) marks a part busy when an event or `hold` overlaps it (tasks/reminders don't block time); formatAvailabilityLines renders coarse rows; availabilityNodes (0.14.158) reads what a view needs: the window from the start of today to the end of the last day, plus each occurrence of a repeating event or hold (both views used to read Unruh's default window, the 24 h around now, so a week's view saw about half a day); buildAvailabilityBlock is the villager-DM block, gated on the `schedule` grant ('coarse'|'full'). The derivation NEVER emits a label — structural privacy, not model discretion; 'full' additionally names items (ward's choice). Pure. Permission tier = the EXISTING audience.js `schedule` grant (category-level, V3 model); injected on villager-DM turns in discord-gateway (availabilityBlockFor) as context, and — since the clearance-gated Discord tools (V10, below) — also reachable as the `schedule_availability` tool when the speaker's grant authorises it. Familiar-facing: schedule_availability (own free/busy check) + schedule_add_hold (a 'hold' node — new SCHEDULE_NODE_TYPES member, keep-a-time-free, counted busy)
├── routine-review.js        Routine review (stewardship Pass 3, 0.8.21) — pure ledger + due-check + the pivot-menu prompt section. buildNeedsLedger counts met/missed per tracked need over the week (from each need anchor's payload.resolutions); isRoutineReviewDue is true only when the cadence (routineReviewDays) has elapsed AND ≥1 routine actually slipped (a good week manufactures nothing); buildRoutineReviewSection is the first-person pivot-menu text (keep/shrink/move/make-enjoyable/swap/shelve — "not ready yet" a finding, both costs named). RIDES one reflection tick, no new LLM call: server.js's shouldReflect lets a due review claim the tick, getReflectionInput attaches the section, the reflection prompt (pondering.js buildReflectionPrompt) emits a first-person `routine_review` finding, and runPonder's follow-through stamps the cadence + stashes the finding via stewardship.recordRoutineReview. Off-switch routineReviewEnabled + PROTO_FAMILIAR_ROUTINE_REVIEW_DISABLED=1; borrows the reflection slot without colonizing the pondering loop
├── stewardship.js           The executive layer over the temporal world model (0.8.18, Pass 1 of docs/stewardship-build-spec.md; default-ON, injection-only). The temporal window / consequence graph / needs ledger are truthful but, injected every turn, habituate into scenery — this picks a TINY conditional agenda instead (hard cap 3 items, block ABSENT when nothing qualifies; the salience lives in the absence). buildStewardshipBlock() is orchestration over pure selectors (selectDocket, buildOpeningBrief, medianHHMM, tierAtLeastModerate): (1) opening brief on the first REAL contact of the ward-local day — two conditions, past the dayStartAnchor AND after a dayStartGapHours inactivity gap (lastUserMessageAt); (2) docket — aging floating tasks (type='task', no when, unresolved) past docketMinAgeDays, oldest-first with a 3-day re-offer cooldown, at most once/ward-day; (3) anchor learning — after ≥14 first-contact samples it surfaces a >90-min drift so the Familiar adopts the observed rhythm via set_day_start_anchor. Since 0.14.155: daytime only (past the day-start), the observed time is the median of the last 5 samples, and samples are watched against one day-start (`samplesAnchor`): a set_day_start_anchor call (`restartRhythmWatch`) or a change in Settings starts the samples afresh, so a picked time isn't questioned until 14 new mornings disagree. Code selects WHAT; the Familiar owns HOW it raises each item. Stands down at moderate+ threat (tierAtLeastModerate — deferral to triage, same posture as warm reach-out/needs-tracking). All facts code-computed (days-floating, the gap, the median) so the Familiar can't soften a record it didn't author. State (brief-fired flag, rotation cursors, first-contact samples) in tomes/.stewardship-state.json, mutated ONLY on liveTurn (a debug preview never fires a false opening); every path degrades to "" and never throws into the chat path. **0.14.199, only when it's my human talking and nobody else reads along (`withMyHuman`):** `selectUnprepared`/`matchChecklist` bring one prerequisite template along as words for an item inside readinessLeadHours that carries `obstacle_tags` and has no `requires` link (once per item in 20h; templates are only read, with a 3s limit, when such an item exists; `template_apply` stays the Familiar's choice because it adds open tasks), and, last in line, one synced calendar without an owner (`ownerlessCalendars` in gcal-attribution.js, once a week per calendar). Assembled in thalamus.enrich() between careBlock and temporalLines. Off-switch: stewardshipEnabled + PROTO_FAMILIAR_STEWARDSHIP_DISABLED=1. **Pass 2a (0.8.19):** adds selectReadiness — for an event/task inside its readinessLeadHours window, walks the schedule EDGES (temporalPayload.schedule.edges, threaded in as scheduleEdges) for `requires`/`depends_on` prerequisites (direction: edge reads "src requires dst", so prereqs are the dst of edges whose src is the item) and surfaces any still-unresolved one it can see in the window (~6h per-event cooldown, never invents a blocker). Reads `payload.obstacle_tags` (a barrier vocabulary like "outside") to annotate readiness items
├── (regex/trigger tracer)   Ward-facing diagnostic (0.8.25) for tuning the keyword/regex surfaces. tool-surfacing.js exports explainSelection({turnText,dynamicBlock,villagerNames}) → per-module which regex matched which substrings / which block markers / villager names. POST /api/diagnostics/session-trace runs the REAL server modules per turn — explainSelection (surfacing) + scoreMessage (crisis-signals threat, with the matched text). The tome-keyword analyzer runs client-side in public/app.js (runSessionTrace) via the real matchKeyword over state.tomeCache entries, since tome/world-info lives client-side. Two Debug-section buttons (surfacing-only quick + a configurable modal: signal checkboxes + last-N-turns), plaintext output, copy/download. Localhost-gated like all endpoints; nothing stored
├── tool-surfacing.js        Context-sensitive tool surfacing (0.8.15; default-ON since 0.14.6) — decides WHICH tool modules travel on a chat turn, all in cheap code (no LLM picks the tool set): TOOL_MODULES maps every builtin to exactly one module (a strict two-way parity test guards the map); CORE (time, recall/save/file, schedule_find, interests, both crisis tools, request_tools) is ALWAYS advertised; other modules surface via TRIGGERS (regex over user message + previous reply, marker-block presence in the injected dynamic context, villager names, any tool's exact name via `toolsNamedIn`, and for `files` a text file's name or a folder, 0.14.173) + a per-session sticky TTL (toolStickyTurns, default 2). Recovery contract: the always-visible request_tools tool carries the full MODULE_INDEX in its description and pulls a module into the SAME turn (next loop round grows the tool list via runToolCallLoop's getTools hook / the streaming round's payload.tools) — a miss costs one round and logs `[tools] surfacing miss` for trigger tuning. Gated by toolSurfacingEnabled + PROTO_FAMILIAR_TOOL_SURFACING_DISABLED=1. See docs/tool-surfacing-build-spec.md
├── src/tools/tools-at-depth.js  Tools at depth (0.14.147, cache-stable prompts pass 2): `planTurnTools` splits a turn's tools into a fixed provider list (core, web, weather, gcal write, view_image, surface/custom tools, `use_tool`) and the surfaced rest, listed as JSON at the end of the per-turn section; `executeCall`/`runUseTool` open `use_tool` before the surface's executor; `requestedToolsText` is request_tools' answer. `src/util/effective-call.js` names the tool inside a `use_tool` call for every bookkeeping reader. Off: `toolsAtDepth` / PROTO_FAMILIAR_TOOLS_AT_DEPTH_DISABLED=1
├── macros.js                Shared macro substitution — `substituteMacros(text, settings)` resolves `{{user}}`/`{{char}}` to configured names. Applied at three boundaries: (1) LLM prompts at each call site (triage, reachout, pondering, tome-graduation, guide-chat), (2) tool results (`executeToolCall` result boundary — all executors covered automatically), (3) tool descriptions (`composeActiveTools`). Server-injected static/dynamic context blocks (temporal-format, surface-context, CARE CHECK, presence) bypass all three, so they author the literal 'my human' — never a macro. Lowercase fallbacks ('my human', 'the Familiar') are intentional for mid-sentence inline prose.
├── entity-ref.js            Validate phylactery:self/file.md#section refs; accepts legacy entity-core: prefix as alias
├── package.json
├── .gitignore
│
├── logs/                    Session JSON files (auto-created, git-ignored)
├── tomes/                   Per-Tome JSON files (auto-created, git-ignored on UUID names)
│
├── phylactery/              In-tree Python module (Phylactery — canonical self-store)
│   ├── pyproject.toml       uv-managed Python project, deps locked in uv.lock
│   ├── src/phylactery/server.py  FastMCP server (identity / memory / graph / snapshots / lifecycle / backup)
│   ├── src/phylactery/identity.py + memory.py + graph.py + consolidate.py  (consolidate: weekly→monthly→yearly rollups + distillation, all through `_call_llm` — RULE-A-parity as of 0.12.8: `reasoning_content` fallback via `_extract_message_content`, retry-once on timeout, and cfg-driven `max_tokens`/`timeout_s`/`chunk_chars` defaulting to 8000/240s/60000. Oversized periods are date-sorted and summarized in lossless chunks folded via the existing `prior_summary` path (`_summarize_entries`) so a drained backlog's huge week never truncates or times out. Tunables ride PHYLACTERY_LLM_MAX_TOKENS / _TIMEOUT_S / _CHUNK_CHARS env, forwarded by `loadPhylacteryEnv` from the ward's `phylacteryLlmMaxTokens`/`phylacteryLlmTimeoutS` settings; a blank/too-small setting is not forwarded, so the robust defaults stand)
│   ├── src/phylactery/graduation.py  Pillar H — signed-off graduation-eligibility rule + Familiar-led audit. Revised 0.14.70 (ward-signed, docs/identity-lean-build-spec.md): protected self core never audited; a file is audited when its category is over my human's identity budget (`identity_budget_set`, default 6k tokens) and it's above its share — regardless of recent edits — or by the original 30-day rule; all four categories; care lines move out as HIGH-CARE `ward` facts instead of pinning the file. Pausable (0.14.72): my human's "Pause automatic identity cleanup" setting (`identityGraduationPaused`, pushed via `identity_graduation_pause` at boot and on change → meta `identity_graduation_paused`) or the hard env switch `PHYLACTERY_GRADUATION_DISABLED=1` makes the audit leave every file alone. Propose-only (0.14.78): the audit writes `cleanup_proposals` rows (migration 0007) and never edits identity or memory itself; `list_cleanup_proposals` / `apply_cleanup_proposal` (save the fact, then cut exactly the passage) / `dismiss_cleanup_proposal` back the `identity_cleanup_*` MCP tools
│   ├── src/phylactery/care.py        The one care-critical matcher (`contains_care_critical`, `CARE_CATEGORIES`) — used by graduation, `memory.create` (auto high-care for a care-matching `ward` fact) and `memory.list_care_facts` (the care block's source, `memory_list_care_facts`)
│   ├── src/phylactery/canaries.py    Identity canary stamp registry (0.14.79, migration 0008 `identity_canaries`): `add` (the stamp must be in its file exactly once, verbatim), `list_all`, `remove`. Backs the `identity_canary_add/list/remove` MCP tools; the check itself runs in Node (`src/memory/identity-canaries.js`)
│   ├── src/phylactery/scheduler.py   Pillar H — volume-gated lifecycle worker (off-switch PROTO_FAMILIAR_CONSOLIDATE_DISABLED). Pass 4 = distill-only memory lifecycle (temporal-bridges Piece 4): rides the pass, ADDS standing pattern-memories out of aged episodic facts, never demotes/deletes an original (distilled_at breadcrumb). Opt-in via memoryLifecycleEnabled → PROTO_FAMILIAR_MEMORY_LIFECYCLE_ENABLED env; hard off PROTO_FAMILIAR_MEMORY_LIFECYCLE_DISABLED=1
│   ├── src/phylactery/snapshot.py    Auto-snapshot before every destructive op (a full `VACUUM INTO` copy in data/snapshots). **Kept by rule (0.14.166, ward decision):** nothing used to remove a copy (1,121 copies, 14 GB by December). Now a burst of destructive ops within 60 s shares the snapshot from before it (a batch delete makes one copy, not one per item); after each new copy `prune_snapshots` keeps the very first, the newest five and the newest one under each 0.X version (each copy records `app_version`, migration 0009, from the `PROTO_FAMILIAR_VERSION` thalamus passes at spawn), so the copy from right before each big update stays; copies from before versions were recorded (NULL) were curated by hand once (June's, the ones right before 0.13 and 0.14) and are never removed here; a row whose file is gone is dropped
│   ├── src/phylactery/backup.py      Pillar H — passphrase-encrypted single-file export/restore
│   ├── src/phylactery/remember.py    Pillar I — ward remember-consent map (true/false/ask) + time-boxed standing consent
│   ├── src/phylactery/snapshot.py + audience.py + embed.py + db.py
│   ├── src/phylactery/stdin_pipe.py  the server reads its requests from a handle of its own (0.14.192). On Windows numpy asks about stdin while it loads and waits as long as somebody is reading it, so the first call after a start hung until the next one came in
│   ├── data/                SQLite database + snapshots + backups + remember_map.json + remember_standing.json (auto-created, git-ignored)
│   └── tests/               pytest contract tests (test_graduation.py + test_retrieval_decay.py)
│
├── unruh/                   In-tree Python module (Unruh — temporal context)
│   ├── pyproject.toml       uv-managed Python project, deps locked in uv.lock
│   ├── src/unruh/server.py  MCP server exposing every temporal tool
│   ├── src/unruh/schedule.py + interest.py + handoff.py
│   ├── src/unruh/tracker.py   Trackers (0.14, T-A) — the ward's private ledgers over `trackers`/`tracker_entries` (migration 0007). Four archetypes: state / inventory / series / gauge. Pure fns over a Connection: validate_schema + validate_entry (the code gate every log/§5.2-ingest passes — drops unknown, rejects bad types, reports missing required), create/log (entry_cap_per_day refuses, never drops; inventory default 100, only 'set' entries count) / read (archetype-shaped code summary) / adjust (additive schema only) / supersede / drop (ward-only, not over MCP). Inventory items come back off with use_item (0.14.108, migration 0009 `op` column: 'set' / 'use' / 'remove'): no amount = gone, an amount is subtracted in code from the item's quantity field (a unit mismatch or no logged amount refuses, nothing changes), an unknown name returns the real item names. current_items replays the entries in ts order and is the one list every inventory reader uses (read, expiring_items); items match ignoring case/spacing; a partial use keeps the item's stock_ref so the expiry projection doesn't re-nag. gauge_level derives a decaying-upkeep band in code (never model-set); stale_trackers + entry_rate_flag (watchdog) + predict_windows (menses, ≥2-cycle honesty gate) are derived signals. Templates are data files (templates/trackers/*.json). MCP tools tracker_create/_from_template/_log/_use_item/_read/_list/_adjust/_supersede (tracker_drop is UI/HTTP only). Ward-private wholesale; Node bridge + chat wiring is T-B
│   ├── src/unruh/ical.py      iCal (.ics) parse → normalized-event contract (0.8 inbound; RRULE subset-map + 90-day fallback expansion)
│   ├── src/unruh/gcal.py      normalized events → schedule nodes; change-classifying upsert/reconcile keyed by gcal_uid. `cap_superseded_series` (0.14.80, the doubled-events fix): an iCal-link sync stores a recurring event as ONE series node (`<id>@google.com` + rule); Google's API (singleEvents) delivers it as one event per occurrence (`<id>_<date>`, plus `series_uid` from the adapter). After a source switch both lived on and every occurrence showed (and alerted) twice — the series node is never in the API snapshot and its anchor is past, so deletion reconcile never touched it. Every ingest now ends such a series node one second before its first separate occurrence (local-naive `recurrence.until`, history and per-occurrence resolutions kept), unless this snapshot still sends the series itself. Matched across calendar ids (0.14.81): one shared calendar has one id under the iCal link and another under the Google account, so the old series node can sit under an id no snapshot uses any more; Google series ids are globally unique, so this can't touch another calendar's events (deletion reconcile stays scoped). Idempotent; reported as `series_capped` and logged by the sync loop
│   ├── src/unruh/icalwrite.py schedule node → .ics + Google-render URL (0.8 outbound; local→UTC at this one boundary)
│   ├── src/unruh/location.py  Weather-location store (W-A) — pure fns over a `locations` table (migration 0006) + a `weather_cache` table. PRIVACY SPINE: coords never leave the store toward the model. location_public returns {id, label, is_current} ONLY; location_private / weather_locations_private carry lat/lon and are called by NODE CODE ONLY (never bound as a model tool). First location auto-current; delete reassigns current; ingest validates + replaces the per-location cache (JSON times are local-naive, same frame as the forecast). Unruh never fetches — Node owns the network (the gcal precedent)
│   ├── data/                SQLite + state (auto-created, git-ignored)
│   └── tests/               pytest contract tests
│
├── scripts/
│   ├── import-entity.js     Import an entity-core data directory
│   ├── import-tome.js       Convert SillyTavern lorebook export → Proto-Familiar tome
│   ├── ensure-unruh-deps.mjs npm prestart hook: materialise unruh/.venv if missing
│   ├── ensure-port-free.mjs  npm prestart hook: auto-recycle stale Proto-Familiar
│   ├── ponder-once.mjs       CLI: one-shot ponder via TEMP_KEY
│   ├── ponder-from-interests.mjs CLI: live demo of the pondering loop
│   ├── pondering-loop-demo.mjs   CLI: autonomous loop demo (fast-forward cadence)
│   ├── chat-with-ponderings.mjs  CLI: demo of pondering reference in chat
│   ├── threat-demo.mjs            CLI: end-to-end detection + care-check rendering
│   ├── seed-test-interests.mjs    CLI: seed Unruh interests for the pondering demo
│   └── _unruh-mcp.mjs             Shared MCP-client helper for the CLI scripts
│
├── tests/                   Node test suite (`npm test`)
│
├── public/
│   ├── index.html           App shell — sidebar, chat pane, Temporal editor modal, all modals
│   ├── style.css            All styling — dark/light themes, modal/tab styles
│   ├── graph-map.js         Shared force-directed graph-map engine (createGraphMap) — behind
│   │                        BOTH the Phylactery knowledge graph and the Unruh schedule map
│   └── app.js               All frontend logic — state, API calls, rendering, topics, Tomes,
│                            temporal editor, outbox delivery polling (tool registry + execution
│                            moved server-side to cerebellum.js in 0.4.0-alpha)
│
└── docs/                    This documentation (incl. research/ for design-input notes)
    ├── architecture.md      You are here
    ├── consequence-priors.md Generic curves for what lapsing costs (read by surface-context.js)
    └── research/            Design-input notes (task-handling, personalization-and-tracking)
```

## Component responsibilities

### `server.js` — the HTTP surface + autonomous-loop boot

The Express server handles every external request and manages the
lifecycle of the autonomous loops:

**Chat / enrichment:**
- `POST /api/chat` — validates request, fires `recordUserActivity()`
  (fire-and-forget timestamp) + `scoreThreatMessage()` → `recordThreat()`
  on the user text (the regex floor combined with the ML classifier — see
  `crisis-classifier.js`), then `thalamus.enrich()` to assemble static +
  dynamic context. **After the context is assembled and before the
  provider fetch, `materializeAttachments` (vision.js) runs ONCE** on
  the full message array — a message carrying `attachments` gains live
  `image_url` parts or a text stand-in, and every tool round carries
  that forward (the loop reuses the materialized `baseMessages`). A
  modality rejection triggers the mid-turn hard fallback (retry with
  stand-ins, cache the connection `no`); a successful live-image turn
  caches `yes`. Returns the `_thalamus` envelope so the prompt
  inspector can show what was actually injected. With
  `runToolLoop: true` (sent by the app when tools are enabled) the
  server also runs the multi-round tool-call loop here, executing via
  cerebellum and emitting `_toolRound` SSE events / a `_toolRounds`
  response array — see "Data flow" below.
- OpenAI/SillyTavern compatibility: `POST /v1/chat/completions`,
  `POST /v1/completions`, `GET/POST /v1/models`, and `GET /v1/model`
  are accepted as aliases. They resolve provider/key/model from
  request body + Bearer token + saved primary connection, then route
  through `/api/chat` with `enrich:false` so external clients get
  plain OpenAI-shape traffic without Proto-Familiar `_thalamus` extras.
- `POST /api/debug-prompt` — offline preview (no upstream call).
- `GET /api/last-prompt` — the verbatim message array last sent to the model,
  per surface (web / voice / discord), captured at the send boundary
  (`prompt-capture.js`). Ground truth for the prompt inspector; localhost-only,
  same as `/api/debug-prompt`.
- **Media (vision build spec §2):** `POST /api/media` (its OWN
  `express.raw({type:'image/*'})` body parser, so image bytes never
  touch the global JSON limit), `GET /api/media/:id` (streams bytes for
  a thumbnail, slug or sha), `GET /api/media?limit=N` (inventory),
  `DELETE /api/media/:id`. `POST /api/media/:id/link` /
  `DELETE /api/media/:id/link/:nodeId` (§6.5 — the ward tags an image to
  a graph node; the link POST also fires description→node graduation).
  All refuse politely when vision is off.
- `POST /api/interest/engage` — fire-and-forget engagement bump.
- `POST /api/session/new {sessionId?, reason?}` — end my human's conversation
  and start the next, server-side (0.14.148, cache-stable prompts pass 3): the
  old one gets its end stamp and goes to memory, the shared pointer moves to a
  fresh session at once, and the Familiar's handoff note opens it. Clear chat
  and the web's idle end call it; Discord's `!new` and 6-hour rotation and an
  idled-out proactive message run the same function (`src/sessions/`:
  `handoff.js` writes the note from the WHOLE conversation, in parts when it's
  too big for one call, on the `handoff` feature connection;
  `new-conversation.js` is `startNewConversation`; `conversation-endings.js`
  wires both). The note is an app note (`noteType: 'handoff'`), the
  conversation's first message, so it's in history (and cached) for the whole
  conversation; a note that can't be written leaves a plain failure note
  (`handoff-failed`). Unruh keeps a copy for the Temporal editor's Handoff tab,
  marked consumed once placed. A shared room's note is written from that room's
  transcript alone, without the identity block; villager DMs get none. An open
  page follows a moved pointer through its poll (`followMovedPointer`), and
  before it records an incoming outbox item (0.14.153): the server already keeps
  that item in the current conversation, and a page left on an older one (an
  idle background tab, which doesn't poll) used to write a second copy into it.
- `POST /api/session/handoff` — store a handoff in Unruh directly (the browser
  no longer writes one; kept for external callers).
- **Rollover (0.14.149, `src/sessions/rollover.js`, pass 3b):** a provider
  rejection for context length (`isContextOverflow`: a 400/413 whose body says
  so) never ends a turn empty. `/api/chat` (both loop paths and both non-loop
  paths) and the Discord turn path call `rollOverConversation`
  (`conversation-endings.js`): my line (one small call with my identity and a
  10 s budget, or the plain default; a shared room always gets the default),
  stored as the turn's reply (or, when tools already ran, as the words of a
  cut-off turn so my handoff says what ran), then the `rollover` app note, then
  the fresh conversation through the same ending as Clear chat, opening with
  my handoff. The web gets `_rolledOver {sessionId, messages, resend}`: the
  page moves to the new conversation and sends my human's message again there
  (or offers "Go on" when tools had run); Discord re-runs the turn in the
  room's new conversation, once per message. A rollover that can't start the
  fresh conversation leaves a `rollover-failed` note and tells my human how to
  start one by hand (`_rolloverFailed`). The Claude Code bridge follows a
  rollover to the new conversation; a voice call keeps its own short history,
  so its rollover is just the spoken line. `newWardConversation` only moves the
  shared pointer when the conversation ending is the one it points at.

**Logs / Tomes:** familiar endpoints for session JSON and Tome CRUD.

**Memorization:** `POST /api/memorize` (session scope is day-anchored) +
`GET /api/memorize` + ack/cancel — see `memorization.js`.
**Coverage (day-anchoring Phase 3):** `GET /api/memory-coverage` (per-date
status for the calendar) + `POST /api/memorize-day {date,force}` ((re)feed a
day's slices) — see `memory-coverage.js`.
**Dedup health:** `GET /api/memory-health` — is semantic dedup live or degraded
to the lexical fallback (`{healthy, dedup_mode, embed_ok, vec_ok, vec_rows,
memory_rows}`, from Phylactery's `memory_health`). A dead vector stack
(fastembed/sqlite-vec) silently disabled dedup and flooded the consent queue;
the fallback keeps dedup working and this surface + a loud boot log make the
degradation visible instead of silent. `POST /api/memory-backfill` embeds
memories that never got a vector — the entity-core migration imported rows
without embeddings, leaving them invisible to semantic dedup (a "healthy" stack
can still show `vec_rows < memory_rows`); the backfill also auto-runs in the
background at boot when that gap is detected. Idempotent.
**Import (day-anchoring Phase 4):** `POST /api/import-logs` — without `commit`
PREVIEWS (parse + segment, no writes); with `commit` places foreign logs by date
(one imported session per date) and enqueues them for immediate ingestion.
`POST /api/import-logs-batch` does the same for MANY files in one request (each
resolves its own date from a per-file `fallbackDate` or its filename; preview
returns a per-file breakdown; commit ingests every file that resolved and SKIPS —
never fails the whole batch on — any that need a date or didn't parse). Both share
`resolveImportSegs` (parse→date→segment) + `commitImportSegs` (write+enqueue) so
the rules can't drift. Parsers in `log-import.js` (Proto-Familiar JSON,
SillyTavern & OpenClaw `.jsonl`, **ChatGPT copy/share export** — `**You:**` /
`**ChatGPT:**` markdown with `* * *` separators, standalone-header-only so an
inline `**Reminder:**` stays content — and timestamped text; rejects unknown loudly).

**Diagnostics (ward-facing, localhost-gated):** `POST /api/diagnostics/session-trace`
— the regex/trigger tracer (0.8.25); per turn, runs the real tool-surfacing +
crisis-signal modules and reports which regex matched which text. Nothing stored.
**Google Calendar (0.8):** the OAuth endpoints (`/api/gcal/google/*`) plus
`GET /api/gcal/calendars` — discovered calendars + their attribution, for the
multi-calendar panel.

**Provider models:**
- `POST /api/models` — proxy the provider's own `GET /models` (URL derived from `providers.js`, normalised in `provider-models.js`) so the Connections modal can show a live, clickable model list. Falls back client-side to the curated per-provider suggestions.

**Temporal editor (M9):**
- `GET /api/temporal/interests` — live + standing with decay metadata
- `POST /api/temporal/interests/bump` — manual engagement bump
- `POST /api/temporal/interests/:id/demote` — demote standing value
- `POST /api/temporal/interests/set-standing` — promote topic to standing
- `GET /api/temporal/schedule[?from&to&limit]` — windowed events/tasks
- `POST /api/temporal/schedule` — add event/task/state/phase/reminder
- `PATCH /api/temporal/schedule/:id` — partial update
- `POST /api/temporal/schedule/:id/resolve` — mark done/cancelled/etc.
- `POST /api/temporal/schedule/:id/resolve_occurrence` — resolve ONE occurrence of a recurring node (leaves the series alive)
- `DELETE /api/temporal/schedule/:id` — hard delete (edges cascade)
- `POST /api/temporal/schedule/edge` — connect two nodes into the consequence graph (`{src, dst, kind}`, optional consequence `payload`)
- `PATCH /api/temporal/schedule/edge/:id` — merge consequence metadata onto an edge (`{payload}`)
- `DELETE /api/temporal/schedule/edge/:id` — remove one consequence link (both endpoint nodes survive)
- `GET /api/schedule/:id/export.ics` — stream a schedule node as a downloadable `.ics` (calendar export, 0.8 §2). Built in Unruh's code from the node's stored fields (local→UTC at this boundary); the model never types a calendar artifact. Source-independent — works on any node, gated by nothing
- Native Google OAuth (0.8.1, all UI-driven — no terminal): `GET /api/gcal/google/status` (redacted), `POST /api/gcal/google/credentials` (upload the Cloud-Console client), `GET /api/gcal/google/auth-url` (consent URL + CSRF state; loopback redirect derived from the request host), `GET /api/gcal/oauth/callback` (exchange code → store token → close-tab page), `POST /api/gcal/google/token` (paste a refresh token minted on Google's side), `POST /api/gcal/google/disconnect`
- `GET /api/temporal/phases` — **date-independent** routine surface
- `GET /api/temporal/handoff` + `POST .../handoff/:id/consume`
- `GET /api/temporal/reminders/health` — observability on the loop
- `GET /api/temporal/ponderings[?limit&sinceDays]` + DELETE
- `POST /api/ponderings/intents/acted-on` — mark a deferred intent as filed (body: `{ uid, index }`); called by the `acknowledge_deferred_intent` LLM tool

**Weather locations (W-A — ward-facing, coords never modelled):**
- `GET /api/locations` — the ward's saved weather locations, PUBLIC shape only (`{id, label, is_current}` — never coordinates)
- `POST /api/locations/geocode` — resolve a city/ZIP to `{place_name}` for the ward to confirm before saving (the geocode runs server-side; coords stay in the response envelope the UI posts back, never surfaced to the model)
- `POST /api/locations` — save a location (label + resolved coords + timezone); first one becomes current; forces a weather refresh
- `POST /api/locations/current` — switch the current location; forces a refresh
- `DELETE /api/locations/:id` — remove a location (current is reassigned); forces a refresh

**Village surface (V1 — registry only; gating lands in V3):**
- `GET /api/village` — full registry (categories + villagers + locations, normalized)
- `POST /api/village/categories` + `PATCH /api/village/categories/:id` + `DELETE /api/village/categories/:id?reassignTo=` — built-ins not deletable; Strangers locked
- `POST /api/village/villagers` + `PATCH /api/village/villagers/:id` + `DELETE /api/village/villagers/:id` — saving a villager auto-dismisses knocks matching their aliases
- `POST|PATCH|DELETE /api/village/locations` — keyed by body `key` (location keys contain `:`)
- `GET /api/village/knocks` + `DELETE /api/village/knocks/:platform/:id` — pending contact attempts from unregistered people (captured by the Discord gateway; identity metadata only, never message content)
- `POST /api/village/blocked` `{platform:'discord', id, label?, names?}` + `DELETE /api/village/blocked/:platform/:id` — the block list (blocklist.js; the list itself rides `GET /api/village` as `blocked`). Ward-only, not a Familiar tool; refuses the ward's own `discordWardUserId`; blocking settles a knock from the same account
- `GET /api/discord/status` — gateway connection state, bot identity, turn/failure counters, a `fatal` flag (token/intents rejected — the UI shows red instead of a perpetual "reconnecting"), plus `webSocketSupported`/`nodeVersion` so the Settings UI can warn proactively when the runtime is too old (Node < 22) to open the gateway
- `POST /api/discord/apply` — apply the saved Discord settings and (re)connect immediately (the Settings "Apply & connect" button), clearing any fatal state; returns the resulting status. Saves the ward waiting for the 30s supervisor tick or reloading the page
- `GET /api/identity-cleanup-proposals[?all=1]` — the identity cleanup proposals (0.14.78), read-only for the ward: open ones, or with `all=1` the decided ones too (applied / dismissed / stale), newest first. The Familiar applies or dismisses them with its own tools; this endpoint changes nothing.
- `POST /api/chat` body field `speaker` (0.14.87): the current turn's listed other speaker (`webSpeakers`), set from the composer's "Speaking as" picker. **Picking someone hands them the chat (0.14.122, ward-signed):** the picker stays on them until my human taps "Me again" in the hand-over banner or `HANDOVER_IDLE_MS` (10 min) pass with nothing sent; a new conversation or a reload is my human again; and the person is put in "who's here" (`audienceAddName`: by name at once, so the very next message is gated as a stranger, then their villager entry once the registry loads), so the room is gated for them while they read the replies. `speakerOf` (fail-closed to my human) gates threat scoring + `recordUserActivity` for that turn; `labelSpeakers` renders every listed speaker's history turns as `[Name]: …` and drops the field before the provider. On that turn the time anchor (`[Now]`, re-appended every tool round) also carries `speakerAnchorLine(otherSpeaker)` — "[Who's typing: this message is from Claude Code, not my human. …]" — because the label alone lost to a context that is otherwise all about my human (0.14.104). History messages carry `speaker` too (stored on `state.messages`, persisted in session logs). Memorization labels a listed speaker's lines `[Name]: …` in the transcript TEXT (`conversationMessages` with `settings`, via the shared `labelAsSpeaker`) and adds an "Others in this conversation" note to the prompt (`otherSpeakersNote`), on private and shared slices alike (0.14.100). The `name` field (`speakerNameField`) still rides beside it, but it isn't enough on its own: providers accept it without the model going by it, and Claude Code's bridge lines were being filed as my human's words. **Day markers (0.14.159):** the extraction transcript carried no dates, so a fact that named a day was the model's guess (one day's morning lines filed under the next day's name). `buildExtractionMessages` now puts a system line `[Day: Tuesday, 5 March 2030]` (`dayMarkerText`, on `wardTimeZone`) before the first message of each ward-local day, and both extraction prompts say to take day names from those, never to work a weekday out.
- `GET /api/bridge/claude-code/inbox` → `{enabled, waiting, notes}` and `POST /api/bridge/claude-code/inbox/take {via}` → `{ok, name, notes}` (0.14.93, `src/bridge/claude-code-mailbox.js`): the other direction of the bridge. The Familiar's `message_claude_code` tool (core, composed only while the bridge is on) leaves a note in `tomes/.claude-code-inbox.json` AND in the bridge conversation's session log (an assistant message with `bridgeNote`, so the ward sees it and the Familiar has it next time). Claude Code is handed waiting notes once each: at session start by the project hook (`.claude/settings.json` SessionStart → `scripts/claude-code-inbox.mjs`, which asks the server and falls back to the live install's inbox file found via git, always exiting 0), in the bridge reply's `notes`, or by `scripts/claude-code-inbox.mjs --wait` run in the background. Sending: `scripts/claude-code-bridge.mjs` (message on stdin or `--message`, `--new` for a fresh conversation; prints the reply, returned notes and tools used; exits 1 with the reason). Talking with the Familiar is the `familiar-liaison` project agent's job (`.claude/agents/familiar-liaison.md`, Sonnet, 0.14.94): sessions hand it notes and messages and it reports back. The script reads `PROTO_FAMILIAR_PORT` (default 8742) for the server and `PROTO_FAMILIAR_INBOX_FILE` (overrides the inbox path; tests use it) for the server-down fallback. `take` is 403 while the bridge is off. The mailbox also owns the bridge conversation's id + history (`createClaudeCodeMailbox`), shared with the bridge so both directions are one conversation.
- `POST /api/bridge/claude-code {message, newConversation?}` → `{ok, reply, toolsUsed, sessionId, notes, usage}` (0.14.88, `src/bridge/claude-code-bridge.js`): a Claude Code session's direct line to the Familiar. One ongoing conversation (id in `tomes/.claude-code-bridge.json`, `newConversation` starts another), stored as an ordinary session log (`location: {platform:'bridge', label:'Claude Code bridge'}`) with tool rounds in the web client's shape. Each turn goes through the real `/api/chat` (tools, enrichment, `[Now]`, turn log) with `speaker: 'Claude Code'`, `injectCorePrompts`, ward-private audience, the chat connection's own reasoning effort, max_tokens = the ward's own reply cap (`bridgeMaxTokens`, floor 8000: a fixed 8000 starved an always-on-thinking model at max effort into empty "length" turns, 0.14.96, and that failure now says what ran out), a 9-minute bound (both the bridge and the send script wait through `src/util/patient-fetch.js`, 0.14.195: Node's `fetch` gives up after five minutes without headers and can't be told otherwise, which cut long turns off mid-work). 403 unless "Claude Code" is on `webSpeakers`.
- `GET /api/identity-canaries` — the Familiar's canary stamps (0.14.79), read-only for the ward: each registered stamp with its state right now (checked against its file and against a ward-context `enrich('', {staticOnly:true})` identity block) plus recent state changes from `logs/identity-canary-events.jsonl`. The Familiar registers and retires stamps with its own tools.
- `GET /api/turn-diagnostics?limit=N` — per-turn tool-loop diagnostics (each entry carries `tokens`, the turn's whole token cost summed over every round by `addUsage`, 0.14.96) (`src/diagnostics/turn-log.js` → `logs/turn-tools.jsonl`, rotated past 2 MB, 0.14.74): per live turn (web, voice, Discord) the tools offered and surfaced/requested modules, per round the finish reason, the calls the model sent, whether they ran or were **dropped** (calls on a round that didn't end with `finish_reason: 'tool_calls'`), and whether the web client was retrying after tools had already run (`clientAttempt` in the `/api/chat` body). Newest first. Diagnostics only; off-switch `PROTO_FAMILIAR_TURN_LOG_DISABLED=1`.
- `GET /api/butler-orders?limit=N` — one line per order the Familiar gave its butler (`src/butler/butler.js` → `logs/butler-orders.jsonl`, 0.14.180), newest first; the page shows it under Loops & logs → Butler. See "The butler" below.
- `GET /api/model-calls?limit=N` — one line per request to a model (`src/diagnostics/model-log.js` → `logs/model-calls.jsonl`, rotated past 4 MB, 0.14.177), newest first; the page shows it under Loops & logs → Model requests. See "Request log" below.
- `GET /api/cache-rates?days=N` — that log added up per provider and per ward-local day (`src/diagnostics/cache-rates.js`, 0.14.193, default 7 days, at most 60); shown above the request list. See "Request log" below.
- `GET /api/voice/call-events?limit=N` — one line per finished piece of a call (`src/voice/call-events.js` → `logs/voice-call-events.jsonl`, 0.14.167): outcome, engine, clip/speech seconds, captions removed; no words.
- `GET /api/discord-writes` — the villager-write audit trail (`discord-write-log.js` → `logs/discord-writes.jsonl`): every state-mutating tool a villager triggered through the Familiar on Discord, with who caused it. Newest first.

**Web search (the Settings "Configure search backend" modal):**
- `POST /api/guide-chat` — the in-modal Familiar explainer (0.7.29): same entity, stripped context (identity + the four prompt fields + tools-info/no-jargon), non-streaming, no tools, not persisted. Degrades calmly. Off-switch `PROTO_FAMILIAR_GUIDE_CHAT_DISABLED=1`

**Threat surface:**
- `GET /api/threat` — current tier + weight + last_touched + disabled
- `GET /api/threat/history?limit=N` — audit trail
- `POST /api/threat/reset` — manual reset to calm (always works)

**Outbox surface:**
- `GET /api/outbox[?pending=1&limit=N]` — UI polls this; pending items are injected as assistant chat messages in the active session (since 0.3.9-alpha; before, they rendered as banners)
- `POST /api/outbox/:id/acknowledge` — fired automatically by the client after each item is rendered into chat
- `POST /api/outbox/clear-acknowledged`
- Since 0.4.0-alpha every user-facing enqueue goes through
  `cerebellum.enqueueAndDispatch`, which ALSO pushes the item to each
  configured push channel and records the per-channel outcome on the
  item as `delivery: { '<adapter>': { status, at, error? } }`. Channels:
  the human's own Discord webhook (`discord-dm`, Settings → Trusted
  contacts → "My Discord webhook") and — since 0.8.x — the gateway
  bot's DM to the ward (`discord-bot-dm`, active whenever
  discordEnabled + bot token + ward user id are set; registered by
  server.js via `registerPushAdapterFactory` so cerebellum never
  imports the gateway). The browser stays pull-based; its confirmation
  signal is the acknowledge.

**Settings + Tailscale gate:** as before.

**Self-update (`updater.js`, 0.8.86; download mode 0.8.91):** two install shapes behind one seam (`getRepoInfo` returns `mode`), so the HTTP/UI surface is identical for both.
- **`mode:'git'`** — a cloned checkout. Repo/branch-agnostic: everything keys off `origin` + the checked-out branch read live from git, so a fork tracks the fork and an upstream clone tracks upstream. `git fetch` + compare + `merge --ff-only` (**refuses on a dirty tree**). Pure git → private repos + non-GitHub hosts.
- **`mode:'download'`** — a release archive with no `.git` (the default macOS/Windows install). No git history to read, so it keys off the `repository` field baked into **package.json** (a fork sets its own — same repo-agnostic property). Check = GET the remote branch's `package.json` version over HTTPS (`raw.githubusercontent.com`) and `cmpVersions` against the local one. Apply = **download-and-replace**: pull the branch tarball (`codeload.github.com`), extract with the system `tar` (in the base OS on macOS/Linux + Win10+; unlike git, needs no Xcode tools), and `fs.cp` it over the install with `force`. **User data is safe by construction** — the tarball holds only tracked files, so gitignored data (`settings.json`, `tomes/`, `logs/`, venvs, `node_modules`) is never in the source and is never overwritten or deleted. Refuses if the archive has no root `package.json` (junk-guard). Branch override: `PROTO_FAMILIAR_UPDATE_BRANCH`.
- `GET /api/update-status` — the cached last check `{ ok, repo, branch, mode, current:{version,commit}, remote:{version,commit,subject}, behind, updateAvailable, dirty, checkedAt }`. The UI polls this (60s) so the topbar indicator lights up in near-real-time on a left-open tab; the server refreshes the cache on its own 30-min timer (and once at boot).
- `POST /api/update-check` — force a fresh check now (the popover's "Check again").
- `POST /api/update-apply` — fast-forward (git) or download-and-replace (download); never restarts the process (launcher-agnostic; the restart re-runs dependency install); returns `{ ok, version, restartRequired:true }` and the UI/Discord tell the ward to restart.
- **Surfaces:** the topbar update button + popover (next to the prompt inspector; `initUpdateChecker` in `public/app.js`), and a ward-only `/update` / `/update now` Discord command (`discord-gateway.js`, intercepted before any LLM turn — villagers never reach it). Hard off-switch `PROTO_FAMILIAR_UPDATE_DISABLED=1`.

**Autonomous-loop boot** (`app.listen()` callback). Every loop has a
Settings toggle + `PROTO_FAMILIAR_*_DISABLED=1` env off-switch (the ones that
write to the canonical self default OFF):
- `startMemorizationWorker()` — drains the session-memorization queue
- `startAutonomousPondering()`
- `startRemindersScheduler()` — due reminders + event lead-time alerts
- `startGcalSync()` — Google Calendar sync (0.8; opt-in). Multi-calendar +
  attribution since 0.8.22; DST-correct since 0.8.23
- `startSilenceTriage()`
- `startReachout()` — warm non-crisis reach-out
- `startMemorySweep()` — passive coverage sweep, enqueues idled/uningested
  day-slices into the memorization pipeline (default ON)
- `startVillageSync()` — village registry boot reconciliation + default-category seeding
- `startDiscordGateway()` — supervisor idles until Settings carry a bot
  token + the toggle; follows Settings changes within 30s; hard
  off-switch `PROTO_FAMILIAR_DISCORD_DISABLED=1`
- `startTomeGraduationLoop()` — tome→Phylactery graduation (opt-in, default OFF)
- `startNeedsTrackingLoop()` — needs-fulfilment ledger worker (opt-in, default OFF)

(Stewardship and the routine review are NOT standalone loops — the block
rides `enrich()` on chat turns, and the weekly review rides a pondering
reflection tick; see stewardship.js / routine-review.js.)

Each loop has a `stop*()` function called from the SIGTERM /
SIGINT / SIGHUP handler so clean shutdown awaits any in-flight tick.

### `thalamus.js` — the cognitive-module mediator

Spawns and reconnects **Phylactery** (Python via uv, `./phylactery/`) + **Unruh**
(Python via uv) as stdio MCP children. Phylactery is the canonical self-store
(identity + memory + graph + trackers); entity-core (Deno) is retired as of Pillar I.
Exposes:

- **`enrich(userMessage, { liveTurn, staticOnly, lastUserMessageAt, audience })`**
  — the central per-request call. Fans out to identity + memory + graph
  (Phylactery) + temporal_context (Unruh) + local-disk reads (recent
  ponderings, threat state). Returns `{ static, dynamic }`. The
  `audience` option (Village V3) is the resolved grant object from
  `audience.js`; when present, ungranted knowledge classes are never
  fetched (gate-before-fetch) and ward-private blocks (ponderings,
  deferred intents, care check, surface candidates) are skipped
  entirely. Absent/null audience = ward-private = full context. See
  [Prompt assembly](#prompt-assembly) below for what goes where.
- **Interest helpers:** `recordInterest`, `bumpInterest`, `demoteStanding`,
  `setStandingInterest`, `listLiveInterests`, `listInterests`.
- **Schedule helpers:** `getScheduleWindow`, `addScheduleNode`,
  `updateScheduleNode`, `resolveScheduleNode`, `deleteScheduleNode`,
  `getDueReminders`, `getRemindersHealth`, `listPhases`.
- **Handoff helpers:** `recordHandoff`, `getHandoff`,
  `markHandoffConsumed`.
- **Phylactery spawn / reconnect:** auto re-spawns when settings
  change the Phylactery connection.
- **Standing-value bridge (M7):** on every liveTurn, reconciles
  standing values whose `value_ref` points at a now-gone Phylactery
  identity fact (demotes them to live interests).

### `cerebellum.js` — the motor module (outbound counterpart to Thalamus)

Thalamus owns everything flowing inward; cerebellum owns everything
flowing outward — the Familiar's actions and deliveries. The boundary
is strict: Thalamus assembles context and never executes actions;
cerebellum executes actions and never assembles prompt context.
Cerebellum never opens its own MCP connections — every write to
identity / memory / temporal state goes through thalamus.js's exported
wrappers (the single enforcement point for "writes go through
Phylactery's MCP").

Currently owns:

- **Tool dispatch** — `BUILTIN_TOOLS` (the full registry of tool
  definitions, first-person descriptions authored with `{{user}}`/`{{char}}`
  macros — raw source form; substitution happens at send time) +
  `TOOL_EXECUTORS` (server-side implementations; writes ride
  thalamus's wrappers) + `executeToolCall()` (never throws — failures
  become structured strings into the loop; applies `substituteMacros` from
  `macros.js` to every tool return value at the result boundary, so all
  executors are covered even if they forget substitution individually) +
  `composeActiveTools(customTools, settings, opts)` (built-ins + the user's
  advertise-only custom tools; deep-clone walks every `description` string
  through `substituteToolMacros` → `macros.js` before the tool list is sent
  to the provider; optional `settings` param defaults to `readSettingsSync()`;
  `opts.modules` — a Set from `tool-surfacing.js` — narrows the built-ins to
  core + the selected modules, applied BEFORE the web/gcal gates so surfacing
  can only ever narrow, never widen)
  + `runToolCallLoop()` (the non-streaming multi-round loop; the
  streaming variant lives in /api/chat because it is SSE transport; its
  `getTools` hook lets /api/chat re-compose the tool list between rounds so
  a `request_tools` call grows the set within the same turn).
  **One reply's calls (0.14.142, `src/util/round-calls.js`):** both loops run
  a reply's calls through `runRoundCalls`: identical calls (same tool, same
  arguments in any key order) run once, at most the loop's round budget run
  (`toolRoundsPerTurn` on a live turn, `MAX_TOOL_ROUNDS` in the background),
  and every call id still gets a result (a held one a plain app note), so the
  provider never sees a missing result. A held call sets the same
  `_roundCapHit` "Go on" offer. Since 0.14.164 a held call's note says which
  number it was of how many and how many before it ran, and the tool roster
  states the per-reply limit up front (`formatToolRoster` `perReply`).
  **Several at once (0.14.165, `src/tools/batch-delete.js`):**
  `schedule_delete_many` (ids, or a label pattern / type / from-to range),
  `intention_drop_many` (ids, a what pattern, a pondering thread, source,
  trigger) and `memory_delete_many` (ids, a search, a content pattern, a date
  range). Patterns are plain text or `/regex/`, case-insensitive. Two calls each,
  like the calendar push (shared one-time codes, `src/util/confirm-codes.js`): the
  first removes nothing and lists exactly what matches with a code bound to that
  exact set; the second removes exactly those, or shows the new list if the set
  changed. At most 100 at a time; every batch needs something narrowing (never a
  type alone). Removed items are written to `logs/batch-deletes.jsonl` first
  (memories also keep Phylactery's snapshot). Calendar-synced items and repeating
  series are never batch-deleted; reminders with a set time, and memories in
  bulk, only on a turn with my human (not from noticing), by ward decision. The round budget alone counted rounds, and a
  live test on 2026-12-05 got 990 calls out of one GLM reply.
  **`use_tool` (0.14.147, `src/tools/tools-at-depth.js`):** with tools at
  depth, both loops run each call through `executeCall`, which opens a
  `use_tool({name, arguments})` call (checked against what the turn may use,
  required arguments checked) and hands the real tool to the surface's own
  executor. A `use_tool` call counts like any other call, and `callSignature`
  signs it as the tool inside. With tools at depth the `getTools` regrow adds
  only what `request_tools` pulled in, for the rest of that turn (see "The
  request layout, front to back").
  **Calls written as DSML markup (0.14.98, `src/util/text-tool-calls.js`):**
  DeepSeek writes tool calls in its own markup (`<｜DSML｜tool_calls>` →
  `invoke name=…` → `parameter name=… string="true|false"`). When a provider
  doesn't turn that into structured `tool_calls`, it arrives as reply text:
  nothing runs, and the person gets markup. Both loops settle every round with
  the same pure helper, `settleTextToolCalls`. On a working round with no
  structured calls, the DSML calls become real ones (ids `textcall-r<round>-n`,
  complete invokes only; a wrong tool name gets the ordinary unknown-tool
  result). On the closing round (tools off), or beside real calls, the markup
  is stripped and nothing extra runs. A closing reply that was ONLY markup gets
  one retry with `CLOSING_WORDS_NOTE`; if that is markup too, the reply is
  empty, never markup. The streaming loop also runs each content delta through
  `createDsmlStreamGuard`/`guardStreamEvent`, so the markup is held back and
  never renders in the browser. `collapseToolTurns` strips it from history,
  `findTextToolCalls` names DSML calls in records, and Discord delivery strips
  it as a last resort. The turn log records `recoveredFromText` /
  `textCallsNotRun` per round. Only DSML is recovered: its fullwidth-bar tags
  never occur in prose. `<tool_call>{…}` and bare JSON blobs stay
  detection-only.
  **Claimed actions with no tool run (0.14.118, `src/util/claimed-actions.js`):**
  a reply that says "Reading the newest copy, then fixing. … Re-filed." on a
  turn where nothing ran (seen three times on the bridge, 2026-10-28/29). Both
  loops check the round that would end the turn with the same pure gate,
  `unbackedClaims`: no tool ran this turn, the round has no calls, tools were
  on offer, not the closing round, and a narrow first-person matcher finds an
  announced or finished tool-shaped action (saving, filing, reading, and since
  0.14.174 opening a file or looking in a folder). Then ONE more round runs, tools
  still on, with `claimCheckNote` (a plain app fact) after the claimed reply.
  `runToolCallLoop` (web non-stream, voice, the bridge, Discord, noticing) holds
  the reply back meanwhile and then sends it out word for word
  (`withKeptReply`, 0.14.175): with the words of the round whose tools then
  ran, or with whatever I add behind it, or alone when I answer `[as is]`, when
  the check gets no answer, or when there's no time left for it. Until 0.14.175
  the retry REPLACED the reply, so a false hit lost what I'd written and sent my
  remark to the app out in its place. The streaming loop has
  already shown it, so it stays, stored by `rec.claimCheck` with a
  `claim-check` app note and a `_claimCheck` event that freezes the bubble.
  If the retry still runs nothing, the turn ends: `unbackedClaim` comes back
  from the loop, `rec.unbackedClaim` stores an `unbacked-claim` note under the
  reply, and the web client (`_unbackedClaimNote`), the bridge
  (`unbackedClaim`, printed by `scripts/claude-code-bridge.mjs`) and the
  turn log (`claimedWithoutCalls`) all show it. Surface matrix: web stream
  / web non-stream / bridge: retry + note shown; Discord ward and villager:
  retry + note in the session log (not posted to the channel); noticing:
  retry, logged only (nothing goes to a person).
  **A turn that ends on an empty message** (`src/util/turn-end.js`, 0.14.176).
  An empty last message normally falls back to the reasoning field, where some
  models park a finished answer (`extractTurnReply`). Once words of mine went
  out earlier in the turn, that fallback is off: it sent my thinking out as a
  second reply. `emptyEnding` says `done` (with or after those words I only
  filed things, `FILING_TOOLS`, and it worked: the turn just ends) or `ask` (a
  lookup, a message to someone or a failed save came after them: one closing
  round for words; still nothing means the "Go on" offer on the web and the
  honest no-reply line on Discord). Surface matrix: web stream (server.js) and
  `runToolCallLoop` (web non-stream, voice, bridge, Discord) wired; noticing
  and project sittings N/A (`background: true`, nobody reads their words).
  A tool missing from `FILING_TOOLS` costs one extra round, never a silence.
  **A turn that ends while filing** (`answeredWhileFiling`, 0.14.182). When my
  answer and a `butler` call with `answered: true` come in one message and
  every call beside those words was filing that went in without anything to look
  at, neither loop asks for a last message; the turn ends as `done`. I say so
  myself: going by the text alone would cut off turns that still have something to do. A short line that only leads in ("Let me
  save that.") never counts. The turn log has `endedOnFiling`. Same surfaces as
  above; background turns never end this way.
  **Words beside a tool call go through the room gate too** (0.14.176): in a
  room with someone else in it, `/api/chat`'s non-stream loop runs them through
  `gateRoomReply` before the round is stored, so the page, a group call and the
  log all get the checked words (Discord checks them as it posts them). If the
  check throws, they're kept back.
  `request_tools` itself lives here as a core builtin: it validates the
  requested module names against `tool-surfacing.js` and stashes them on
  `toolCtx._requestedModules` for the recompose step.
  **Provider-safe ceiling + default-ON surfacing (0.14.6):** the full registry
  is ~110 tools / ~110 KB of schema, which breaks tool-calling on some providers
  (z.ai/GLM). So surfacing is **default-ON**, and `tool-surfacing.js` adds
  `shouldSurface`/`toolCeiling`/`enforceToolCeiling`: whenever the composed list
  would exceed the ceiling (`maxToolsPerTurn`/`PROTO_FAMILIAR_MAX_TOOLS`, default
  64) it auto-trims via surfacing **even if the ward's toggle is off**, and a
  final `enforceToolCeiling` hard-caps while always keeping CORE (safety +
  `request_tools`). **Discord parity:** a ward Discord turn now runs the same
  surfacing + ceiling (`composeDiscordTools` takes a `modules` Set), with
  `request_tools` recovery wired through `getTools` (`recomposeDiscordTools`);
  villager turns keep their grant allowlist and only get the ceiling guard.
  **Intentions are CORE (0.14.9, ward directive):** the six `intention_*` tools
  always ride every turn (self-maintenance, like interests) — no longer a
  surfacing module — so closing one out never costs a `request_tools` round.
  The Discord `toolCtx` also carries `sessionInfo` now (it was omitted, so
  `get_session_info` returned all-nulls on Discord).
  `initCerebellumTools()` receives the tome-storage capability, **the
  Village read/upsert functions, and `relayToDiscord`** from server.js at
  boot so `save_to_tome`, `village_lookup` / `village_upsert`, and
  `relay_message` work without cerebellum ever importing server.js (the
  last would be a cycle — discord-gateway imports settings helpers from
  cerebellum).
- **Familiar-kept tomes (2026-09)** — beyond the single default tome,
  the Familiar keeps its own THEMED tomes. `create_tome` starts a named
  collection; `list_tomes` shows what it already has (so it reuses a
  collection instead of coining a near-duplicate — the discoverability half);
  `save_to_tome` gained an optional `tome` name that files into that collection,
  creating it if new. Backed by `createNamedTome` / `addTomeEntryByName` /
  `listTomesSummary` in server.js over the existing `findOrCreateTomeByName` +
  `readAllTomes` plumbing (one shared `buildTomeEntry` builds the ST-shaped entry
  for both the default and named paths — no 16-field copy-paste). A Familiar-made
  tome is `enabled` + `graduationExempt` (the runtime-tome convention: a tome it
  deliberately keeps isn't drained by tome graduation). All three are `'core'`
  tools (always advertised). Bounded by the prompt (reuse before create), never a
  hard cap.
  **`edit_tome_entry` / `delete_tome_entry` (0.14.116, `src/tomes/tome-edits.js`,
  core, refused when `ctx.wardPrivate === false`)** are the fixing half: an
  entry is named the way `read_tome` shows it (same `findTome`/`findEntry`
  lookup), the manual (`isProtectedTome`, tome-store.js) refuses, and every
  change first appends the entry as it was to `tomes/.tome-edits.jsonl`, which
  the Tomes window lists under "Recently changed by my Familiar" with Restore
  (`GET /api/tome-edits`, `POST /api/tome-edits/:id/restore`). An edit clears
  `graduationReviewedAt` and re-checks the share tag: a ward-set tag stays, a
  sorting-pass tag is cleared for re-sorting, the Familiar's own is held by
  `checkTomeTag` when the new text names someone, and a tag the checker can't
  read is left alone. Writes go through `modifyTomeFile` (lock + atomic write).
  **`read_tome` (0.14.101, `src/tomes/tome-reader.js`)** is the reading half:
  keyword activation is the only other way an entry reaches the Familiar, and a
  quiet moment (noticing) has no conversation to wake one, so notes it filed
  itself (a draft it was working on) were out of reach there. With a tome
  name it lists entries newest first (25 a page); with `query` it searches one
  tome or all of them (every word must appear, with a snippet); with `entry` it
  reads one in full, a long entry in 16k-char parts whose `from` offset code
  computes. Entries show as readable aliases, `slugifyLabel(title)` plus a tail
  taken from the uid (grown within a tome until distinct), derived on every read
  so nothing is stored; a lookup also accepts an older shorter alias, the raw
  uid, or the title, raw or with macros filled in. Tome macros are resolved for
  the read (`resolveTomeMacros`, the same boundary as injection). Ward-private
  only, like `read_file` (`ctx.wardPrivate === false` refuses); `'core'`, so it
  reaches noticing turns, and absent from `villagerToolNames`. Backed by
  `readAllTomes(TOMES_DIR)` passed in as `readTomes`. `list_tomes` points at it.
- **Village tools (0.6.x)** — `village_lookup` / `village_upsert` let the
  Familiar see and edit the Village and link villagers to graph nodes
  (`graphNodeId`). Gated via `ctx.wardPrivate` (threaded into `toolCtx`
  from the session audience tag in /api/chat): `privateNotes` disclosed
  and mutations allowed only on ward-private turns; lookups still surface
  the person and ordinary notes when others are present, with the
  sensitive bucket stripped. Mutations: editing an existing record or
  writing `privateNotes` is ward-private only and deferred for consent
  otherwise; *creating* a just-met person is allowed even with others
  present. See docs/village-support-design.md ("Field-level gating —
  privateNotes").
- **Own-file tools (0.6.x)** — `list_files` / `read_file` give the
  Familiar sandboxed read-only access to its own checkout (tomes, logs,
  docs) so it can look things up on purpose. Sandbox + secret denylist
  in `own-files.js`; ward-private only (file contents are shared
  history, not for gated rooms). **`read_file` on a session log
  (`logs/*.json`) returns a compact markdown transcript, not raw JSON
  (0.11.51)**: a one-line header + `[HH:MM] speaker: text` lines (day
  dividers on change), with no per-message ids or JSON scaffolding.
  Non-session files are read as text; a corrupt or non-session-shaped
  log falls back to text. **Times are on my human's clock (0.14.186)**: logs
  store UTC, and the transcript used to show it as it was, an hour or two off
  and past midnight on the wrong day. Each message is converted on its own
  (`wardTimeZone`, summer and winter right), the header says so, and
  `search_sessions` dates and handoff notes go by the same clock. Raw files
  (`.jsonl`, `.outbox.json`) are shown as they are. Part labels are still keyed
  by the UTC text, so the ones already written fit and nothing is asked again.
- **Long files in parts (0.14.145, `src/files/`)** — `read_file` used to
  show only the newest 48k characters of a log (and the first 64 KB of
  anything else), so the front of a long conversation was out of reach.
  Now a file longer than one read is cut into numbered parts in code
  (`file-parts.js`: ~16k characters each, a log breaks at a 30-minute
  pause once a part is 6k long, a markdown doc at a heading; parts are
  cut front to back, so new messages only ever change the last part).
  The read starts with the list of parts (time span or line range, plus
  what each is about, ▸ on the ones shown), then the parts asked for:
  `part` ("3" / "3-5"), or by default the newest parts of a log and the
  first parts of anything else, whole parts only, within the old 48k /
  64k per read. "What it's about" for a log part is a short label from
  the model (`part-labels.js`): written the first time the log is
  opened, on the memorization connection, in batches of 8 parts cut to a
  4k digest each, kept for good in `tomes/.part-labels.json` keyed by a
  hash of the part's text. Only settled parts get one (not the last part
  of a log active in the last 6 h). A read waits up to 20 s; a part with
  no label yet shows how it opens, and a failed call isn't retried for
  10 min. Off-switch `PROTO_FAMILIAR_PART_LABELS_DISABLED=1` (parts
  still work). Docs label parts with their headings, other files with
  their first line; no model call. `read-file-parts.js` composes the
  read and `partsForHits`, which tells `search_sessions` and
  `search_conversation` which part each hit is in, so a hit points at
  the stretch around it.
- **`search_sessions` (0.11.50)** — the "let me glance back and find
  where that was said" capability: a content search across every session
  log (`logs/*.json`, web + Discord, DMs + group rooms), so in a DM the
  Familiar can locate a moment the ward mentioned elsewhere without
  already knowing which log holds it. `searchSessions` in `own-files.js`
  (same sandbox/denylist; recency-ranked, snippets carry the speaker, and
  each hit names the log path to open next with `read_file`). Ward-private
  only — the executor refuses when anyone else is present, and it's absent
  from `villagerToolNames` so a villager can never reach it. Surfaces via
  the `files` module (glance-back trigger phrasing).
- **`relay_message` (Village V6, 0.6.15-alpha)** — carries a message from
  the ward to a villager (DM) or a Discord location. Resolves the target
  against the registry, runs the composed text through the
  restricted-memory gate at the *target's* audience tag (`searchRestricted`
  dep, defaults to `searchMemoryRestricted`; fails open), delivers via
  `relayToDiscord` (injected dep), and mirrors every relay to the ward's
  outbox (`mirrorToWard` dep, defaults to `enqueueAndDispatch`) — no covert
  contact. The gate/mirror/delivery deps are injectable so tests run
  without spawning MCP children or touching the real outbox. Both target
  kinds are made enumerable to the Familiar by `village_lookup`, which
  (V8) reports a **Places** roster + per-villager Discord-reachability so
  the Familiar can always name a valid relay target. **The tripwire
  (0.14.110, `src/village/outgoing-tripwire.js` + `held-relays.js`)** runs
  first, after a referral code that was my human's legal name in handle form
  went to a group channel. `checkRelay` tests the message against my human's
  keep-between-us list (`privateIdentifiers` in settings.json, edited in
  Knowledge → Prompts, read only by code, never in a prompt; matched with
  separator/order/trailing-digit variants) and then a shape check (a name
  welded into a handle, a code or id, contact info, an invite/referral link,
  known names welded with digits). A hit → `holdRelay` keeps it in
  `tomes/.held-relays.json` (7-day life), mirrors a `relay_held` outbox item
  (chat notice with **Send it as written** / **Drop it**, Discord push with
  `!send <id>`), and tells me plainly. Only my human releases a hold
  (`POST /api/held-relays/:id/send|drop`, `!send <id>` / `!held` in their DM
  — I have no tool for it, so text I was handed can't talk me into it). A
  list match is never sendable as-is, is never shown back (the notice
  swaps it for "[private]"), and the list is checked again at release. A
  failed check holds (fails closed). The restricted-memory search stays as
  the second gate.
- **Web tools (opt-in, 0.7.0-alpha; `look_up`/`web_search` split 0.7.19-alpha)** —
  `look_up` / `web_search` / `read_webpage`, thin executors that delegate
  to `websearch.js` (SSRF guard, timeout,
  `linkedom`→`@mozilla/readability`→`turndown` extraction with provenance
  stamping). `look_up` answers definitions/facts/overviews from keyless
  official reference APIs (Wikipedia + DDG Instant Answer), no scraping;
  `web_search` finds pages. Unlike every other built-in they are
  **conditionally advertised**: `composeActiveTools` filters them out via
  `webSearchEnabled(settings)` unless the human has enabled web access
  (and `PROTO_FAMILIAR_WEBSEARCH_DISABLED=1` forces them off). A page the
  Familiar reads persists in session history for the rest of the session;
  to carry it across sessions the Familiar keeps the gist via the existing
  `save_to_tome` (the read return is provenance-stamped so the source
  rides along). See docs/websearch-setup.md and docs/websearch-build-spec.md.
  **One page reader per turn (0.14.65, ward decision):** when browsing is on
  and plain reading isn't pinned (`browserReadsPages` in
  `src/browser/browse-gate.js`), `composeActiveTools` offers `browse_open`
  and NOT `read_webpage` — the reader was winning by default because the
  tool descriptions sent the Familiar there first. `browse_open` takes
  `level: 'text'` so reading is one call, and falls back IN CODE to the
  plain reader (`page-read.js`, live-browser step skipped) when the browser
  can't open a page (not installed/launch failure/navigation error, or the
  site answers 401/403/429/5xx), saying so and that no live page is open. A
  registered gated site (reader-router — Reddit) read at `level: 'text'`
  goes straight to its own reader. With browsing off, `read_webpage` is the
  reader and the `browse_*` tools aren't offered (browser spec §10 —
  previously they were advertised while off and answered "turned off").
  `webReadBackend: 'static'` (no UI yet) offers both. A `web` turn pulls in
  the `browser` module when the browser reads pages, and a `browser` turn
  (a pasted link) pulls in `web` when it doesn't (`withPageReaderModule`),
  and the `web_search` results footer names whichever reader is offered.
- **Tracker tools (ward-only, 0.14.x; trackers build spec §3)** —
  `tracker_list` / `tracker_list_templates` / `tracker_create` /
  `tracker_create_from_template` /
  `tracker_log` / `tracker_remove_item` / `tracker_read` / `tracker_adjust`, thin executors over
  the `thalamus.js` wrappers (`createTracker`, `logTrackerEntry`,
  `readTracker`, …) that bridge to Unruh's `tracker_*` MCP tools (the store
  + `tracker.py` derivation shipped in T-A). Trackers are the ward's private
  ledgers — four archetypes (`state` / `inventory` / `series` / `gauge`) —
  so they are **conditionally advertised** (`composeActiveTools` filters
  them out via `trackersEnabled(settings)` /
  `PROTO_FAMILIAR_TRACKERS_DISABLED=1`, default ON) **and ward-only**: never
  in `villagerToolNames`, so a gated Discord turn can never reach them (T2,
  fail-closed). They surface via the `trackers` tool-surfacing module
  (tracking vocabulary, the `[Tracker cues]` block, or any existing
  tracker's own label through `trackerTermsRegex` — the `villagerNameRegex`
  precedent). A failed/refused log is a visible "nothing was recorded", never
  a silent drop (RULE B); the entry-validation gate itself runs in Unruh
  (`validate_entry`). **Using items up (0.14.108):** `tracker_remove_item`
  (→ `useTrackerItem` → Unruh `tracker_use_item`) takes an eaten / used-up /
  tossed item off an inventory, or just the part used (`amount` + `unit`; code
  subtracts). An unknown name hands back the real item names. Before this an
  inventory only grew, and I offered my human food they'd already eaten. The
  Trackers tab has a "Used up" button per item (`POST /api/trackers/:id/items/use`,
  `source:'ui'`), and `tracker_read` shows quantities as "4 pcs" plus how long
  ago each item was noted. The trackers trigger includes eating and running-out
  words. Memorization's backstop: a `used: {name, amount?, unit?}` observation
  takes the item off unless the slice's own `tracker_remove_item` calls already
  did (`itemsTakenOffLive`). **Passive capture (§5.2, T-B.2):** on a ward-private
  memorization slice, `buildPrompt` offers a compact tracker legend and an
  optional per-fact `tracker_observations` array (riding the same extraction —
  no extra call, like `schedule_refs`/`follow_ups`); `parseTrackerObservations`
  code-gates each observation against the legend (off-legend id or non-object
  payload dropped) and `processJob` logs the survivors as `source:'inferred'`.
  `buildSharedRoomPrompt` never sees the legend (T2, fail-closed). **Cues
  (§5.3, T-B.3):** Unruh `cue_candidates` (stale trackers + each one's
  `ask_cap_per_day`, gauges excluded) → the `tracker_cues` tool → `trackerCues`
  wrapper; `src/tracker/tracker-cues.js` (`nextTrackerCue`) paces the
  `[Tracker cues]` block by the gcal-projection aging shape (per-id state,
  prune-on-arrival, `MAX_RENDERS`=3, `MAX_PER_TURN`=2) plus the per-tracker
  per-day ask-cap (`ask_cap 0` = never, e.g. erp). Wired into `enrich()`'s
  dynamic sections (ward-private, live turns only, `trackersEnabled`-gated),
  travelling with the `trackers` surfacing module. The gcal + tracker cue
  stores share `src/util/json-state.js`. The "incomplete-entries" half of §5.3
  is deliberately deferred (nag risk — see the build spec). **Gauge cues (§10.5,
  G-B.1):** Unruh `gauge_cue_candidates` (gauges in the `low`/`overdue` band;
  `extreme` opens a check, never cues) → `tracker_gauge_cues` → `trackerGaugeCues`;
  `enrich()` merges them with the stale candidates into the SAME `[Tracker cues]`
  block (`buildTrackerCueBlock` renders a band-aware line for a `band`-carrying
  candidate), same aging/dedup pipeline. **Gauge archetype (§10, G-A):** decaying
  upkeep — `gauge_level(lastRefillTs, config, now)` derives a pure `{level, band,
  hoursSince}` (bands: fine/fading/low/overdue/extreme); refills log like series;
  the safety ladder (extreme → check → crisis) is G-C, ward-signed. **G-C.1
  (the CHECK, 0.14.19):** `src/schedule/gauge-escalation.js` — an escalation-enabled
  gauge reaching `extreme` opens a warm code-built "are you okay?" reach-out
  (outbox `gauge-check`); a refill/recovery closes it. This module stays
  crisis-free by design (structural pin). **G-C.2 (the TEETH, 0.14.21):**
  `src/schedule/gauge-crisis.js` (the ONE gauge crisis-call site) +
  `src/schedule/active-hours.js` (pure quiet-hours-aware deadline math). Rides
  the same needs-loop timer STRICTLY AFTER the check tick and shares the check
  state via the check module's `readCheckState`/`writeCheckState`. **G1
  (check-first) is behavioural:** it escalates only a gauge still `extreme` with
  an OPEN check unanswered for its `checkin_deadline_hours` in ACTIVE time
  (`activeMsInInterval` — quiet hours excluded), once (`escalatedAt`). Then
  `flagDistress({reason:'gauge-critical:…'})` floors threat to severe (the
  silence-triage loop then deliberates — no added call) and, OPT-IN per gauge,
  `deliverToTrustedContact` reaches `escalation.contact_id` with its own outbox
  mirror (no covert contact). Both halves share off-switch
  `PROTO_FAMILIAR_GAUGE_ESCALATION_DISABLED` and run independent of the needs
  threat stand-down; the crisis half also stands down under
  `PROTO_FAMILIAR_THREAT_DISABLED`. Unruh `gauge_escalation_candidates`
  (via `gaugeEscalationCandidates`) feeds both; the Node loop owns every decision.
  **Gauge UI (G-B.2):** the Trackers tab renders a calm band-coloured **fill
  meter** + a **one-tap refill** (gauge only) → `POST /api/trackers/:id/entries`
  (`source:'ui'`; an empty payload is a valid refill), returning the fresh read
  so the meter updates in place. Refills also arrive via passive memorization
  (a `{}` `tracker_observation`, existing gate) and the live `tracker_log`. **Projections
  (§4, T-C.1):** Unruh `expiring_items` (pantry-class items within
  `EXPIRY_LEAD_DAYS`=3 of expiry, code-owned day maths) → the `tracker_expiring`
  tool → `trackerExpiring` wrapper → `buildEatFirstBlock`
  (`src/tracker/tracker-projections.js`) renders the `[Pantry — use first]`
  block in `enrich()` (ward-private, live turns, pure derivation — no loop).
  **Menses window (§4, T-C.2):** Unruh `predictions` (scans `config.predict`
  trackers through `predict_windows`, honesty gate ≥2 cycles) → `tracker_predictions`
  → `trackerPredictions` → `buildMensesWindowBlock` renders a hedged
  `[Likely period window]` line (code owns the dates). **Projection nodes
  (§4, T-C.3a):** the `tracker-projection-loop` + Unruh `tracker_project`
  reconcile mint the persistent expiry *reminder* nodes + the menses *hold*
  node (see the loops table). **Reflection inputs (T-C.3b.1):** `reflection_series`
  feeds `windowSeries` + watchdog flags into the pondering reflection (see the
  Reflection loop section). **Offer-a-tracker (§5.4, T-C.3b.2):** a recurring
  lapse class from the needs ledger (missed ≥3× in 30 days, no tracker covering
  it) earns ONE gentle `[Might be worth offering to track]` cue in `enrich()`,
  then rests 30 days per class (`src/tracker/offer-tracker.js`, state in
  `tomes/.offer-tracker.json`). Miss counts ride the recurring anchors enrich
  already fetched; the one tracker read happens only when a fresh candidate
  survives cooldown. Care-first, never deficit-framed; sensitive-health concerns
  (menses/compulsion) never offered. Readiness-miss as a second source awaits a
  durable readiness-lapse ledger (stewardship's readiness flag is ephemeral).
  **Mood-tagged send (§6, T-D, learning-only — T-D.1a 0.14.15):** a `moodTag`
  rides beside a web send as its own `/api/chat` field (never inside `messages`).
  Server-side it fire-and-forgets two learning-only writes — `ensureTrackerFromTemplate('mood')`
  (idempotent find-or-create on the `template` column) + `logTrackerEntry`
  (`source:'send-button'`, Unruh's `validate_entry` gates the palette).
  **Mood→threat (T-D.2, 0.14.30, ward-signed):** a DISTRESS mood also raises the
  threat tier, bounded — `src/tracker/mood-threat.js` `applyMoodThreat` (energy-
  weighted raw 0.6 / stressed 0.45 / low = numb 0.3; RAISE-ONLY; clamped below
  HIGH at `MOOD_THREAT_CEILING` 3.5; ≤2 per ROLLING HOUR; decays) via the existing
  `recordThreat` seam (crisis-signals/threat-tracker logic untouched). Off-switch
  `PROTO_FAMILIAR_MOOD_THREAT_DISABLED`; no-ops under `PROTO_FAMILIAR_THREAT_DISABLED`.
  **INVARIANT T1 (compounding guard):** `moodTag` is never STORED in chat history
  or re-injected — `collapseToolTurns` (the provider-history boundary) + the
  client `toApiMessage` whitelist keep it out. **T-D.1c (0.14.29):** whether it's
  ALSO shown to the Familiar on its own turn is `moodVisibleToFamiliar` (default
  on) — a per-turn system note, read that turn only, never stored (so T1 holds). **UI (T-D.1b, 0.14.16):** a one-tap
  **circumplex (mood × energy) palette** beside the composer — a 3×3 grid
  (energized·good·calm / stressed·angry·raw / low·numb·done; `MOOD_PALETTE` in
  `public/app.js`, keys match the Mood template enum). `sendMessage(userInput,
  moodTag)` posts `moodTag` as its own `/api/chat` field + stores it on the
  `state.messages` user message (never in `apiMessages`; `toApiMessage`
  whitelists fields, the client-side T1 belt). A **14-day soft lock**
  (`moodSendOnboardedAt`) shows it to fresh installs; existing installs are
  stamped past + opt-in (`moodSendEnabled`, Settings toggle) so it never hijacks
  a composer in use; plain send is untouched. The `raw` (high-energy grief) vs
  `low` (low-energy depression) split is recorded for the deferred threat pass —
  high-energy distress is the higher-acuity, self-harm-adjacent signal.
  **Ward-facing management (§7, 0.14.10):** Unruh `archive_tracker` (soft-pause —
  keeps data, drops out of the active list/cues/projections/capture; `archived_at`
  column, migration `0008`) + `drop_tracker` (hard delete, CASCADE) behind the
  `tracker_archive`/`tracker_drop` MCP tools + `archiveTracker`/`dropTracker`
  thalamus wrappers, reached ONLY from the HTTP layer (`GET /api/trackers` incl.
  archived, `GET /api/trackers/:id`, `POST …/archive`, `DELETE …/:id`) and a
  **Trackers tab** in the Knowledge editor. The Familiar never reaches
  archive/drop — a ledger is the ward's to retire; `tracker_list` gained
  `include_archived` (default off = the Familiar's active view).
  **Tracker-tab UI pass (0.14.32):** the tab now also renders a per-schema
  **add-entry form** (inputs matched to each field's type; POST to the existing
  `POST /api/trackers/:id/entries`, Unruh's `validate_entry` still the gate — its
  structured refusal shown inline), a **series sparkline** (inline SVG over
  `read.entries` — first numeric field, else an enum's ordinal, else per-day
  count; `read_tracker` now carries the full `schema`), and a **create-from-template**
  picker (`GET /api/tracker-templates` via `tracker_list_templates` →
  `trk.list_templates` over `templates/trackers/*.json`, `exists`-annotated so a
  live template reads "already added"; `POST /api/trackers/from-template
  {template_id}` creates via `createTrackerFromTemplate`). Both new routes are
  ward-only/localhost-gated like the rest.
  See docs/trackers-build-spec.md.
- **`decideTriageViaLLM({threat, silenceMs, signals})`** — the triage
  deliberation: assembles the [Now]-anchored prompt (identity context,
  recent conversation with relative times, threat signals, trusted
  contacts, candidate tasks), calls the model, parses the
  `wait` / `reach_out` / `contactHuman` decision. The call walks every
  connection worth trying (0.14.168, see "When a connection fails").
- **Channel adapters (push delivery)** — `activePushAdapters()` returns
  the configured push channels: the built-in `discord-dm` (the human's
  own webhook) plus whatever registered factories produce
  (`registerPushAdapterFactory` — server.js registers `discord-bot-dm`,
  the gateway bot DMing the ward via relayToDiscord's REST path).
  `dispatchOutboxPush()` runs every adapter (a failing
  one never blocks the rest) and records per-channel
  `delivery: { status, at, error? }` on the item. Delivery detection is
  channel-agnostic: `contactDeadlineFor` starts the escalation veto
  clock at the EARLIEST confirmed delivery on any channel, and
  `formatDeliveryNote` reads "delivered" if any channel landed;
  `enqueueAndDispatch()` is the default enqueuer for everything
  user-facing. `formatDeliveryNote()` renders one line of delivery
  state into the prompts the Familiar reads — a failed push is visible
  to it, so "they never saw me" and "they're ignoring me" are
  distinguishable signals. `sendDiscordWebhook()` is the shared
  primitive under both the user push channel and trusted-contact
  delivery.
- **`deliverToTrustedContact({name, message, channel})`** — Discord
  webhook delivery with the "no covert contact" invariant enforced
  structurally: every outbound to a third party mirrors an
  `outbound_alert` into the user's outbox (and out the push channel),
  even on delivery failure.
- **`checkAndFirePendingContacts()` + `contactDeadlineFor()`** —
  escalation deadlines. The acknowledgement clock starts at FIRST
  CONFIRMED push delivery of the check-in (the human can only veto
  what they could have seen), falling back to the enqueue time when no
  push channel is configured, the push failed, or no delivery record
  lands within `DISPATCH_GRACE_MS` — a dead adapter can never block
  escalation forever. Pre-0.4.0 items with a precomputed
  `contactDeadlineTs` are honored as-is. Marks `delivered` *before*
  the async fire (double-delivery guard). All I/O injectable; covered
  by deterministic clock tests in `tests/cerebellum.test.mjs`.
- **`CONTACT_ESCALATION_DELAY_MS`** — the per-tier acknowledgement
  window (severe 30min / high 2h / moderate 6h).
- **Triage event log** — `appendTriageEventLog` / `readTriageEvents`
  on `logs/triage-events.jsonl`.
- **`readSettingsSync` / `primaryConnectionFrom`** — the single
  settings-reader implementation. `readSettingsSync` + `SETTINGS_FILE` live in
  the `settings-store.js` leaf module (so thalamus, which cerebellum imports,
  can share it without a cycle); cerebellum re-exports `readSettingsSync` so
  server.js's and the loops' imports are unchanged.
- **`writeSettings` (`settings-write.js`, 0.14.109)** — the one writer for
  settings.json: one lock, atomic write, refuses to overwrite a file that won't
  parse, and bumps a per-key revision (`_revisions: {key: n}` in the file) on
  every changed key. A patch may be a function of the current settings (a
  read-modify-write under the lock). Every writer goes through it: the
  `PUT /api/settings` route (via `putSettings`), `writeSettingsPatch` (my own
  settings tools), the Discord `!connection` console (`patchWardSettings`) and
  the voice picker. **Why:** pages used to PUT their whole copy of the synced
  settings, so a page holding an old copy wiped connections saved elsewhere
  (2026-10-28). Now a page (`flushSettings` in public/app.js) sends only the
  keys that differ from `_settingsBase` (the server's copy as it last saw it),
  never before its first read, with the revision each was based on. A key that
  moved since comes back 409 `conflict`; the page folds the server's copy in
  (`rebaseSettingValue`: connections merge by id via `mergeConnectionsByIntent`,
  other keys keep the page's fresh edit) and sends again. A body without `base`
  is a page running the old code and gets 409 `stale-page`. Open tabs re-read
  settings when they become visible and every 5 minutes.

These are the highest-stakes code paths in the system. Behavioral
changes here (not relocations) require explicitly asking the human
before shipping — see CLAUDE.md.

### Caring-spine modules

**`crisis-signals.js`** — auditable, pattern-based detector. Returns
`{ level, signals[] }` per message. 5 tiers (severe / high / moderate /
mild / safety). Damping for negation / hypothetical / others-speech /
hyperbolic context. The patterns are tuned for high precision on
SEVERE (the "cut me off" / "I want to die from embarrassment" false
positives are the regression cases the test suite watches).

**`crisis-classifier.js`** — the ML distress classifier + the tier-asymmetric
combination with the regex detector. Pure-JS inference (TF-IDF sublinear+l2 →
logreg → sigmoid) over a git-ignored, machine-built artifact
(`models/crisis-classifier.json`, produced offline by
`scripts/train-crisis-classifier.py`; recall .93 / precision .94, calibrated
threshold 0.714). `scoreThreatMessage(message, {settings})` is the **one live
seam** every threat-scoring site now routes through (web chat, Discord ward,
both voice paths, the diagnostics tracer) — a drop-in for `scoreMessage`
returning `{level, signals}` plus the ML detail. `combineThreat` is pure and
tier-asymmetric: the ML **raises** distress the lexicon missed (capped so the
classifier ALONE tops out at HIGH, never SEVERE), **softens** only a
MILD/MODERATE over-fire on a confident not-distress read (never severe/high),
and the (future) normalization head raises + arms a pushback posture. The
classifier's say rides the audit trail as an `ml_classifier` signal. Graceful
degradation is absolute and one-directional: a disabled/absent/unparseable
artifact yields NO ML signal, so "no classifier" falls back to the regex floor
— toward the *more* sensitive behaviour, never a softer one. Off-switches:
`PROTO_FAMILIAR_CRISIS_CLASSIFIER_DISABLED=1` / `crisisClassifierEnabled`
(synced), plus `PROTO_FAMILIAR_CRISIS_NORMALIZATION_DISABLED=1` /
`crisisNormalizationEnabled` for the normalization head; also inert under
`PROTO_FAMILIAR_THREAT_DISABLED=1`. The normalizer (`letters-v1`) and tokenizer
are mirrored byte-for-byte against the Python trainer, pinned by a parity test.

**`threat-tracker.js`** — persistent decaying scalar at
`tomes/.threat-state.json` with 3-day half-life. Cap MAX=10, floor 0,
FIFO audit history (50). Off-switches: `PROTO_FAMILIAR_THREAT_DISABLED=1`
silences recording; `resetThreat()` always works regardless.
**`flagDistress`** (ward-signed, safety-critical) is the channel by which the
model's OWN read of distress moves the tier: it floors the weight to
`FLAG_FLOOR_WEIGHT` (8.0 — solidly severe with a real window, then decays like
any threat), dedups repeat flags within `FLAG_DEDUP_MS` (per-turn), and never
lowers an already-higher state. The `flag_distress` executor (cerebellum, CORE
tool + noticing toolset + every villager) raises it, forces an immediate triage
re-check (`resetTriageCooldown`), and — on a villager-triggered flag — always
mirrors to the ward (`enqueueAndDispatch`, no covert safety action). It sends
nothing itself; triage owns what care actually lands.

**`pondering.js`** — pure `ponderOnce({topic, provider, apiKey, model,
grounding})` that calls the LLM as the Familiar and writes a real
first-person tome entry to "Familiar's Ponderings" (entries are
`enabled: false` so they don't auto-fire as RAG lore — they're
inspectable artifacts). **Grounded pondering (0.8.85):** for an interest
ponder, `runPonder` (server.js) first recalls what the Familiar actually
knows — a `searchMemory` on the topic + recent ponderings on the SAME
topic (from `getRecentPonderings`, matched on the stored `topic_pondered`)
— and passes it as `grounding`. `buildGroundingBlock` turns that into a
prompt section: the recalled memories are "the grounded truth I draw on"
(so it doesn't muse from the outside about something its human has a real
relationship to — the confident-wrong-AURORA case), and recent same-topic
ponders become "I already turned this over, so I do NOT reach out asking
the same question a third morning in a row" (the repeated-reach-out case).
No memories recalled → an honest "I don't hold anything concrete about
this yet, so the ponder is the pull and what I'd want to ASK" note, which
steers to not-knowing over confabulation. Best-effort: one cheap recall
that degrades to an ungrounded ponder; reflection mode is already grounded
(windowMemories) and is skipped.

**`recent-ponderings.js`** — reads the N most recent pondering entries
within sinceDays and formats them as a prompt-injection block. Also
owns the deferred-intent consumer (Pillar B): `getUnactedIntents()`
returns unacted `wants_to_save` entries oldest-first; `markIntentActedOn()`
flips one `acted_on` flag under the per-file lock after the chat-turn
Familiar files it; `formatDeferredIntentsBlock()` renders the [Deferred
intents] block for enrich(). **A "tell" auto-consumes in code:**
`getUnactedIntents({ markSurfaced:true })` — passed only on enrich's live,
ward-private surface — stamps a shown `tell` with `surfaced_at`, and on the
next live turn marks it `acted_on` (disposition `'surfaced'`) so it is shown
exactly once. This removes the reliance on the LLM calling
`acknowledge_deferred_intent` after voicing a tell — forgetting that made the
same warm question re-surface every turn. Filing intents (tome/memory/identity)
are never auto-consumed: they carry a real side-effect that must land first, so
they still require the tool call + acknowledge (acting-≠-marking-done). All
read-only callers (`list_deferred_intents`, the reach-out candidate scan, the
noticing wake check) pass `markSurfaced:false` and never mutate.

**Deferred follow-ups** (the "I'll do that later" catch, docs/deferred-
followups-build-spec.md) reuse this same surface with the least possible new
code. `createSessionFollowup({ summary })` (recent-ponderings.js) mints its
own tome entry — `scope:'session-followup'`, one `wants_to_save` entry
`{ kind:'followup', summary, source:'session', acted_on:false }` — so
`getUnactedIntents()` surfaces it with zero new read code, and
`getRecentPonderings()` excludes `scope:'session-followup'` entries so a
caught commitment never reads as "something I've been thinking about."
Unlike a tell, a follow-up is **not** auto-consumed by `markSurfaced` — it
has a real action to perform, so it persists (like a filing intent) until
`markIntentActedOn`/`dropIntent` fires after the Familiar actually uses the
right tool. **Aging:** `getUnactedIntents` drops (in code, on read) any
follow-up older than `followupMaxAgeDays` (default 7) — stamped
`disposition:'aged-out'`, an honest record, never a claim it was done. The
extraction rides `memorization.js`'s existing per-session LLM call (no new
request): `buildPrompt`'s ward-private-only `follow_ups` section (gated by
`followupsFeatureEnabled` — `followupsEnabled` setting, default ON, or
`PROTO_FAMILIAR_FOLLOWUPS_DISABLED=1`) asks the Familiar to name anything it
told my human it would do but never backed with a tool call; `parseFollowups`
parses the same raw response that already produced facts/relations (fail-
safe to `[]`); `processJob` stores each via `createSessionFollowup`, which
dedups lexically against currently-open follow-ups so the same commitment
caught across overlapping memorization slices isn't filed twice. The system
never fabricates the follow-through (no invented reminder time/tool) — it
only catches, persists, and re-surfaces; the Familiar completes it or drops
it.

**Promises get a timed intention (0.14.99, `src/schedule/promise-catch.js` +
`promise-time.js`).** A follow-up used to be timeless and late: the session
had to sit idle for 6 h (`SESSION_IDLE_ROTATE_MS`) before memorization caught
it, and only a later live turn's `[Deferred intents]` showed it, so a promise
for "tonight" came and went with nothing waking the Familiar for it. Now:
- **At the turn.** Every place a live reply finishes in my human's own room
  calls `catchPromisesAfterTurn`: the four `/api/chat` completion points (via
  one `catchPromises` closure; covers web, voice and the Claude Code bridge,
  gated `enrichMode==='full' && audienceTag==='ward-private'`) and the end of
  Discord `handleTurn` for `kind==='ward-dm'`. Surface matrix: web live turn ✓,
  web tool rounds ✓ (final reply + every tool name the turn ran), Discord ward
  ✓, Discord villager/ambient N/A (not my human's room), background loops N/A
  (noticing sets intentions itself). Code gates first (`promiseCue`: one
  sentence with both "I'll/let me/…" and a later-time word; skipped when the
  turn already used `intention_set` or a schedule add tool). Only then one small
  call (memorization connection, `callProviderChat`) over that single exchange
  returns `{what, day, part, time}` in a fixed vocabulary.
- **One backing.** `backPromise` resolves the time in code from when the
  promise was SAID (`resolvePromiseTime`: before 05:00 counts as the night
  before; morning 08:00 / afternoon 12:00 / evening 17:00 / night 20:00; plain
  clock times, not routine-phase names, because those are personal; "soon"
  +30 min, no time +2 h, a later day its morning; a time already begun → +30
  min), pins relative words in the text to that day (`anchorRelativeWords`:
  "tonight" → "Monday night (26 Oct)"), and keeps it as an Unruh intention
  (`trigger {kind:'at'}` or `on_next_contact`, `source:'promise'`, `why` naming
  who was promised, for when, when said, and — if its time had passed — when
  the app caught it). A late promise is simply already due. Deduped lexically
  against every active intention; the open one-shot cap (`openOneShots`, shared
  with `intention_set`) applies. Unruh down / cap full / write failed → kept
  as a tome follow-up instead (`createSessionFollowup`), so it isn't lost.
- **The backstop.** memorization's `follow_ups` items are now
  `{what, quote, day, part, time}` (`parseFollowups` = `parsePromises`), and
  `processJob` hands them to `backPromises`, which finds each promise's said-at
  time from the message its `quote` matches (`saidAtFor`, code lookup; else the
  slice's last Familiar message). The prompt lists promises already held from
  the slice's span (`heldPromisesSince`) so the backstop doesn't re-file them
  under different words.
- `intention_list` marks these `[caught from chat]`; the noticing report shows a
  caught promise's own `why` and, for any `at` intention, `[set for …]` so a
  late one reads as late against `[Now]`. Switch: `followupsEnabled` (Settings →
  "Keep the promises my Familiar makes in chat", default on) /
  `PROTO_FAMILIAR_FOLLOWUPS_DISABLED=1`. Log: `logs/promise-events.jsonl`.

**`pondering-cadence.js`** — pure tiered formula:
`computeRequiredInterval(topWeight, threatLevel, { scale })`. Tiers:
high=30min / mid=60min / low=2h / idle=6h. Threat multiplies (severe
0.15× → calm 1.0×). User scale stretches (≥1×).

**`pondering-loop.js`** — autonomous singleton.
`runOneTick({getInterests, runPonder, getThreat, isEnabled,
getIntervalScale})` is the pure-ish surface; `startPonderingLoop`
wraps it with setInterval + lifecycle. Reentrancy-guarded; stop awaits
in-flight ticks.

A try that fails waits before the next one: 5, 15, 30, then every 60 minutes
(`RETRY_WAITS_MS`, 0.14.190); one that works starts the waits over. A
reflection has its own wait, so a stuck one doesn't hold up ordinary
pondering. Before, a failed try was repeated on every one-minute tick, and a
reflection that spent its whole answer on thinking did that for as long as it
kept failing. The call (`ponderCaller`) gets 16,000 tokens (`PONDER_ROOM`,
0.14.191; a thinking model can use up nearly all of 8000) and the thinking
level set on the connection. A model that refuses that much is asked for 8000,
then 4000; any other failure goes to the wait above. There is no longer deadline
for it: Node's fetch gives up on a silent answer after five minutes anyway. A
reflection that didn't finish is in `logs/reflection-events.jsonl` as `{ failed, error, retryInMs }`, and the
status line in the Temporal editor counts those.

**`pondering-consolidate.js`** — the ponderings tome's rollup (2026-09, the
memory-consolidation analog ponderings never had; before it, ponderings
accumulated forever). **Two tiers share one tier-parameterized engine**
(`selectTierTarget` → `consolidateTier`, one descriptor per tier — a copy-pasted
second tier would be the exact structural mistake the no-copy-paste rule names):
`raw ponderings ──monthly──▶ pondering-digest ──yearly──▶ pondering-yearbook`.
`consolidatePonderings()` folds one PAST month of `scope:'pondering'` entries into
a single `scope:'pondering-digest'` (an LLM distils "what I was thinking about in
<month>", originals pruned); `consolidateYearlyPonderings()` (0.12.26) folds one
COMPLETED past year of those month-digests into a single `scope:'pondering-yearbook'`
("what <year> was about for me"), keyed by each digest's **content** year
(`consolidated_month`), NOT its fold time — a 2024 digest folded late in 2026 still
yearbooks into 2024. A year needs ≥`MIN_DIGESTS_PER_YEAR` (2) digests and must be
DRAINED: the yearly **drained-raw guard** skips a year while it still holds a month
the monthly tier will fold (a month ≥3 eligible raw ponderings), so a yearbook always
covers the whole year — but a sub-threshold straggler month (1–2 stray notes that can
never reach the monthly min) does NOT block it forever; those notes simply ride on
un-deleted. The current period (this month / this year) is never folded. Both tiers
keep the tome bounded and stay LOCAL to the ponderings tome — a digest or yearbook of
per-embodiment thinking is still per-embodiment, never a recallable Phylactery
fact. Pure `selectConsolidationTarget` picks the OLDEST past month with ≥3
eligible entries (the 0.8.89 sweep-all-past shape; one month per call, backlog
drains over ticks); **eligibility excludes any pondering still holding an UNACTED
`wants_to_save` intent** so a pending tell/follow-up is never pruned away, and
re-validates the same uids under the write lock. Rides the pondering tick —
`runPonder` (server.js) calls the monthly then the yearly fold best-effort before
pondering (one period per tier per tick; a month freshly folded this tick just lets
its year become eligible on a later tick — no need to chain); the "any
un-consolidated past period?" gate is its own rate limit (no new loop, no timer).
The consolidation call is given the **identity block** (`enrich('',{staticOnly})`
→ `.static`) so the fold reads its own month AS the Familiar — without it a
capable model breaks frame and interrogates the "roleplay a digest" request
(the reported derail). **Default-ON** (`ponderConsolidationEnabled` !== false) +
`PROTO_FAMILIAR_PONDER_CONSOLIDATE_DISABLED=1`. It DELETES the Familiar's private
writing, so it was briefly flipped opt-in after the data-loss incident — the ward
returned it to default-ON once the fold became reversible (archive + restore) and
truncation-safe (below); the archive is what makes default-ON acceptable.
**Reversibility (the data-loss fix):** the fold ARCHIVES the originals to
`tomes/.pondering-consolidation-archive.json` (append-only, keyed by digest uid)
*before* deleting them, and only deletes what it archived — losing a fold is
cheap, losing the notes is not. One unified archive holds both tiers' folds (each
record carries its `tier`/`periodKey`; the legacy `monthPrefix`/`digestUid` fields
stay set so pre-yearly records and readers keep working). `restorePonderingConsolidation()`
undoes the most recent un-restored fold of EITHER tier — a LIFO unwind: undoing a
yearbook restores its month-digests, undoing again restores the most recent month's
raw ponderings — and drops the fold artifact it replaced (digest or yearbook). Earlier folds hard-deleted
with no backup and the Phylactery snapshot/backup covers only the canonical
store, not local tomes — so pre-archive folds are unrecoverable from inside the
app (a filesystem copy of `tomes/` is the only route). **`parseDigest` is STRICT:**
only a complete parseable `{digest}` object counts; a truncated
(finish_reason='length') or bare reply → null → the fold is refused and the
originals kept, so a cut-off digest can never both store a partial AND delete the
sources (shared by both tiers — both return the same `{digest}` envelope). On-demand
`POST /api/pondering/consolidate` (drains all eligible months, then all completed
years) + `POST /api/pondering/consolidate/restore`; UI "Fold ponderings" / "Undo
the last fold" buttons; Discord `!consolidate ponderings` / `!consolidate restore`.
**On-demand triggers (2026-09):** `runPonderingConsolidationNow()` drains ALL
currently-eligible past months (cap 60/run) and THEN all completed past years
(cap 20/run) in one go — months first, because a year only becomes yearbook-eligible
once its months drain — returning `{months, entries, years, digests}`; exposed as `POST
/api/pondering/consolidate` (the UI's "Fold ponderings" button in the Automation
pane) and as the ward's Discord `!consolidate ponderings` DM command
(`setConsolidationRunners` injects it into the gateway, no cycle). Its memory
twin, `!consolidate memory` / the "Roll up memories" button, calls the existing
`runLifecyclePass({force:true})` (`POST /api/entity/lifecycle`). This is the
console↔UI parity rule in practice: every ward console command has a UI control.

**`reminders-loop.js`** — autonomous singleton. Every 30s, calls
Unruh's `reminders_due` MCP tool for due one-time reminders, enqueues
each into the outbox (idempotent on origin id so retries don't
double-fire), then marks the schedule node `resolution='fired'`.
**A reminder's message and its time (0.14.164, `reminder-text.js`):** `{time}`
in a message is filled with the reminder's own fire time (HH:MM) by code when
it goes out; `schedule_edit` can reword a reminder's `message`, and moving a
reminder whose message still names the old hour says so in the result;
`schedule_find` shows what a reminder will say, in my human's room only.
Re-timing used to leave "11:45" in a message that now went out at 9:30.
**Repeating reminders (0.14.146, `recurring-reminders.js`)** fire on
every date of their series: `reminders_due` leaves them out (their
`when_ts` is only the first date), and `reminderSource` expands
`listRecurring` with the JS expander, picks each series' most recent
arrived date (only that one after downtime; never a date from before
the reminder's `created_at` except its own first date; never a date
that already has a resolution), enqueues it with origin id
`<id>:<YYYY-MM-DD>`, and marks that date alone via
`resolve_occurrence` (`payload.resolutions[date]='fired'`), so the
series stays open until its rule ends. A bare `until` date counts the
whole day (`untilMsOf`). Before this, the anchor came through
`reminders_due` and was resolved whole with `series:true`, so every
repeating reminder fired once and ended. `reminders_health` counts
running series apart (`recurring`) instead of as overdue. The frontend's outbox poller
turns each item into an assistant chat message in the active session.
Health-watch warns when `overdue` climbs across consecutive ticks.
The same tick also carries the **event lead-time alert pass**
(`event-alerts.js`, the timeblindness surface): unresolved
`type='event'` nodes — synced from Google or hand-added — get a
code-built "coming up" outbox ping (`kind='event_alert'`) a
ward-configurable lead before `when_ts` (default 60 min, clamped
5–1440; `eventAlertsEnabled` default-ON; hard off-switch
`PROTO_FAMILIAR_EVENT_ALERTS_DISABLED=1`). Recurring events alert per
occurrence via the JS expander; durable per-occurrence dedup lives on
the node payload (`alerted_at` / `alerts[YYYY-MM-DD]`, written by
Unruh's `schedule_mark_alerted` — atomic merge, enqueue-first
mark-second like reminders). All-day events never ping (their
when_ts is midnight). All comparisons run in the ward-local frame
(nowMs derived from `wardLocalNowISO`).
**Reminders tied to an event (0.14.154, `leaveToTiedReminders`):** a
reminder carrying `payload.event_id` (set with `event_id` on
`schedule_add_reminder` / `schedule_edit`, checked to name an event) stands
in for that event's automatic alert when it goes out in the 12 hours before
the occurrence's start (`TIED_REMINDER_WINDOW_MS`), whether it has fired yet
or not; a repeating one counts per date. The alert isn't marked alerted, so
cancelling or untying the reminder brings it back; the server logs each
stand-in once. The tied reminders come from their own window read (12 h
further back than the events' one, which stays as it was); a failed read
covers nothing, so the alerts go out.

The same pass also carries the **severe-weather heads-up** (W-B §5.4,
`selectDueWeatherAlerts`): an `obstacle_tags:["outside"]` item whose
occurrence-hour forecast turns adverse in the CACHED forecast (the
read-mirror — "within lead range" means inside the ~48h it covers, so
no fetch) gets a code-built `weather_alert` outbox ping. It rides the
SAME window scan (a per-tick memo, `fetchAlertScanData`, shares one
schedule fetch between the two passes) through the SAME enqueue-then-mark
helper (`runAlertStream`), but into a SEPARATE dedup channel
(`weather_alerted_at` / `weather_alerts[YYYY-MM-DD]`, `kind:'weather'`)
so a coming-up ping and a weather ping for one occurrence never suppress
each other. Weather alone (no outside item affected) never pings — this
is a preparation surface, not a weather report. Gated by BOTH weather
and event-alerts being on.

The same tick also carries **elapsed stamping** (causal-chain fix
piece 4, 0.8.108, ward-signed): a pure-code pass, self-gated in
`server.js` to an hourly cadence, that calls Unruh's
`schedule_stamp_elapsed` — one-off `type='event'` nodes whose time
(`end_ts` when present, else `when_ts`) has been past for more than the
ward-configurable `elapsedStampHours` (Settings, default 24h, clamped
1–720h) with no resolution get `payload.elapsed_at` stamped. An
**observation, not a resolution**: the node stays unresolved, nothing
is hidden, and the safety-audit surface (overdue-event noticing) still
reads raw timestamps. Recurring anchors and need-windows are excluded
(their pasts are per-occurrence). Display consumers in
`temporal-format.js`: a stamped event renders under "Past events with
no word on how they went" instead of "Coming days" (all-day entries
get their day in words from `all-day.js`), and the hindsight
question line tags it `[never marked done]`. Idempotent Unruh-side;
hard off-switch `PROTO_FAMILIAR_ELAPSED_STAMP_DISABLED=1`.

The same 30s tick also carries the **weather refresh seam** (W-A,
"ride existing requests, gate in code"): `refreshWeatherIfDue()` is a
self-gated fire-and-forget — it no-ops unless weather is enabled
(`weatherEnabled` default-ON + `PROTO_FAMILIAR_WEATHER_DISABLED=1`
off-switch) and the current location's cache is older than
`WEATHER_REFRESH_MS` (6h); a `_weatherRefreshing` guard prevents
overlap. When due it geocodes-nothing (coords already stored),
`fetchForecast`s the current location, writes the Unruh
`weather_cache` (via `ingestWeather`) and syncs the read-mirror
(`syncWeatherMirror` → tomes/.weather-now.json). It also runs once at
boot and is forced on a location add / set-current / delete. No new
LLM call and no new loop — weather is pure code end to end; the
model only ever reads the code-built [Now] line.

**W-B surfaces (the day at will + preparation).** Two ward-only tools
(gated by `weatherEnabled`, surfaced by the `weather` tool-surfacing
module on leaving-the-house language + the readiness/projection blocks):
`weather_today` (the code-built arc for today+tomorrow, current place or
another saved label — on-demand fetch via `weather-service.js` for a
non-current place; falls closed to the vague tier on a gated turn) and
`set_current_location` (moves the current place; warms the new sky).
`weather_today` also joins the **noticing** toolset (read-only — NOT a
wake condition; weather only flavours a turn already happening) and the
**projection cue** prose (a reminder it can check the sky while thinking
a new appointment's lead time through). The **readiness** note
(`stewardship.js`) reads the mirror synchronously and, for an outside-
tagged item whose hour looks adverse, appends a code-built weather clause
so the prep nudge is weather-aware. The ward manages places in the
Temporal editor's **Weather** tab (add-via-geocode-confirm / set-current
/ delete over `/api/locations`), which only ever shows the public
`{label, is_current}` shape — coordinates never reach the browser list
nor the model.

**`silence-triage-loop.js`** — autonomous singleton. Every 5min, gates
on tier (calm/mild = no-op) and cool-down (LLM-controlled
`nextCheckInMs`, clamped to [30s, 24h], with per-tier defaults if
omitted). Tier-rise preempts the cool-down. The LLM call IS the
decision — `wait` is honored. On `reach_out`, posts to outbox (and out
the push channel via `enqueueAndDispatch`); if `contactHuman` is
included AND the name is a configured trusted contact's (or another one
that person has in the Village, `src/safety/crisis-contacts.js`), schedules
a deferred delivery (a DM or their webhook, held until the user acknowledges
or `CONTACT_ESCALATION_DELAY_MS` elapses — counted from confirmed push
delivery; see cerebellum's `contactDeadlineFor`). The deliberation
prompt includes the Familiar's still-unacknowledged check-ins with
their delivery state, so a failed push reads as "they may never have
seen me," not as silence. **Deadline + failed re-check (ward-signed
0.14.64):** the deliberation call (`callTriageDeliberation`) is bounded at
`TRIAGE_CALL_TIMEOUT_MS` (180s); on expiry it returns the unchanged safe
default — `wait`, marked `failed`, with the reason (recorded in the triage
event log, never counted as a wait). A failed deliberation of any kind gets
only the 30s pile-up floor (`FAILED_RECHECK_MS`), not the tier cool-down, so
the next 5-min tick looks again. Trusted-contact escalation still runs in the
tick's `onTick`, after the deliberation (ward decision) — the deadline is what
keeps it from being held indefinitely.

**`reachout-loop.js`** + **`reachout.js`** — autonomous singleton, the
companionship counterpart to silence-triage. Every 10min, `runOneReachoutTick`
applies cheap code gates *before* any LLM call: crisis-defer (threat at
moderate+ → stand down, triage owns the moment), quiet hours
(`warmthQuietHoursStart/End`, default 23–08 local), and a cool-down
(`nextCheckInMs`, clamped to [15min, 24h], default ~2h). The decision
(`decideReachoutViaLLM`) reuses `enrich(staticOnly)` + recent session
messages for continuity, is given **recent memories (today + yesterday) via
`getRecentMemoryLines`** so it cross-checks whether the thing it would raise was
already answered (the prompt suppresses a redundant re-ask without dampening a
genuinely fresh reach-out — the reported "brings it up even though we discussed
it" fix), and is given the pending tells (since 0.14.164 a quiet moment can deliver them too: see "Tells get delivered" under noticing; since 0.14.130: 'said' next-contact
intentions from my quiet moments, `pendingTellsFrom`, addressed by intention id
as `tellId`; an id that wasn't offered closes nothing) and the warm-villager list
(`getWarmVillagers`: `relationToFamiliar==='warm'` AND Discord-reachable —
the dormant tag's first real use). On `reach_out` it routes to either a
ward banner (outbox `kind:'reachout'`, dedup-bucketed; closes the cited tell
as done, since saying it was its whole action) or a warm-villager DM (`relayToDiscord`, always
mirrored to the ward — no covert contact). The prompt is warm-framed, not
crisis-framed, and follows the proactivity rules (both costs named at equal
weight; no bias-toward-quiet). This loop never gates a *safety* action —
it's purely additive warmth. Off: Settings "Warm reach-outs" or
`PROTO_FAMILIAR_WARMTH_DISABLED=1`.

**`outbox.js`** — `tomes/.outbox.json` persistent queue. `enqueueOutbox`
dedups on `(kind, originId)` while unacknowledged. `listOutbox`
newest-first. `acknowledgeOutbox` / `clearAcknowledged`. `updateOutboxMeta`
for the triage loop's pending-contact deferral.

**`last-activity.js`** — single timestamp in `tomes/.last-activity.json`
stamped from the chat path; consumed by the silence-triage loop.
Discord ward messages stamp it too — the Familiar's sense of "my human
was just here" follows the human, not a particular window. **Contacts
(0.14.129, D2 step 1):** the file also carries `contactStartedAt`. A message
after at least `CONTACT_GAP_MS` (30 min, the chat path's idle line) of quiet
starts a contact, which runs until the next such gap (`contactStartFor`).
`contactSinceFor` gives a live turn the current contact's start, and gives the
same answer whether or not this message's own stamp (fire-and-forget on
Discord) has landed. Only my human's own messages are stamped, so only they
start a contact. `lastUserMessageAt` is unchanged, so triage reads what it
always read.

**Intentions (Initiative Pass 3)** — a first-class "my intention" object the
Familiar writes for its future self: the substrate for planning, follow-through,
and *rounds* (phase-bound standing intentions — self-maintenance as identity).
Stored in Unruh's own `intentions` table (`unruh/intention.py`, migration
`0005`), NOT the schedule layer — intentions are per-embodiment cognition and
the ward's schedule surfaces must never grow Familiar-internal rows. Each has a
`what`, a `why` (read back as the payoff-turn reasoning), `refs` (slug ids kept,
never snapshotted — dereferenced fresh when it surfaces), a `trigger`
(`at`|`phase`|`on_next_contact`|`free_time`|`none`; `recurring` for rounds), an optional
`condition` (a tiny tripwire vocab — `minContactGapMs`/`needsStatus`/
`unresolvedRefs` — the Node side applies the live-signal gate), and a
`visibility` the Familiar itself controls. Unruh owns storage + trigger TIMING
(`intentions_due`); the Node side owns the condition gate and budgets.
**Phase-round matching is forgiving (0.11.17, bugfix):** a `phase` round's
`trigger_phase` is matched to the ward's live routine-phase label via
`phase_matches` — case-insensitive and substring either way — so a round the
Familiar typed as `'evening'` still fires against a phase labelled
`'Evening wind-down'` (the exact match `'evening' == 'Evening'` silently never
fired, so evening check-ins never surfaced). `set_intention` also canonicalises
the typed word to a real phase label at set time (`resolve_phase`, fed the
ward's `list_phases` labels by the MCP wrapper) and, when nothing matches,
returns a `warning` the Familiar surfaces — so a round that can never fire is
visible, not silent dead care.
**When a round is on (0.14.188, ward-signed, `unruh/phases.py`):** a round comes up
whenever its own phase is on. It used to ask `schedule.current_phase`, which names
ONE phase (the one entered last), so a phase another one overlapped never brought its
rounds up. `current_phase` still does the "I am here" mark and the quiet-phase gate;
rounds go through `open_run` instead. Don't route them back.
  - A phase shorter than 45 minutes stays open that long (`MIN_OPEN_MINUTES`): the
    noticing loop looks every 20 minutes and can miss one look.
  - A run belongs to the day it started on, so a night phase is one run.
    `last_fired_date` holds that day (`marked_run`): a mark while it's on counts for
    that run, otherwise for today's coming one or the last one, whichever is closer.
    An evening round marked at 00:05 counts for the evening before.
  - Names match without punctuation too ("slow-evening" ~ "Slow Evening"). A word
    that fits several phases comes up in the first one of the day and isn't warned about.
  - Renaming a phase (`schedule_update_node`) takes its rounds along
    (`follow_rename`), unless another phase still has the old name.
  - An `at` that is only a day means 08:00 that day. One that can't be read is kept
    without a time and said (`unreadable` in the result); on a change, nothing changes.
  - `temporal_context.rounds_without_time` lists what's tied to a phase that isn't
    there (null when the routine couldn't be read). `rounds-without-time.js` says each
    one once, after an hour, on a live turn in my human's own room, together with a
    reflection's dates that couldn't be read (`tomes/.rounds-without-time.json`).
Chat-path tools (`cerebellum.js`, first-person, ward-only, `intentions`
surfacing module): `intention_set/list/drop/done/mark_fired` +
`intention_visibility` (rounds shared/private — renamed from
`intention_set_rounds_visibility` in 0.11.16 so its name no longer collides on
the `intention_set` prefix and mis-routes tool selection). Budget caps enforced at set time, ward-configurable:
`intentionStandingPerPhase` (default 3), `intentionOpenOneShots` (default 30) —
a cap hit tells the Familiar to prune, never a silent drop. Both have controls in
the Temporal editor → Routine (0.14.163; they were synced keys with no UI). The
ward keeps the open cap at 30 on purpose: hitting it is read as a sign the
Familiar isn't getting through what it set, not as a limit to raise. Due intentions
surface in `[Temporal Context]` via `temporal_context` (a payoff turn riding the
existing per-turn call; stripped on gated villager turns — private cognition).
**Next-contact intentions come back (0.14.129, D2 step 1,
`src/schedule/next-contact.js`):** `intentions_due` skips `on_next_contact` by
design (noticing reads it, and its wake conditions stay as they were), so those
intentions used to have no way back. Now:
- `enrich()` passes `contact_since` to `temporal_context`, but only on a live
  turn in my human's own room where my human is speaking (`wardSpeaking`:
  `/api/chat` passes `!otherSpeaker`, Discord passes `decision.isWard`; off by
  default).
- Unruh first closes the `said` items an earlier turn showed
  (`close_said_shown`), then returns `intentions_next_contact`: the ones set
  before this contact started, never fired, and not yet shown if `said`
  (`next_contact_due`, oldest first).
- `enrich()` caps the list (`NEXT_CONTACT_CAP` = 5, the rest as "+N more") and
  renders a `[Next time we talk]` block, each item tagged `say` or `do`. It then
  marks the `said` items it actually showed (`intention_mark_surfaced`,
  fire-and-forget, like the handoff).
- Each intention carries `closes` (migration `0010`, default `done`).
  - `said`: the whole action is saying it, so being shown for a turn closes it
    in code, without waiting on a bookkeeping call (the deferred-tell rule).
  - `done`: needs a real act, so it stays until it's marked done or dropped.
- Intentions set during a contact wait for the next one.
- Off-switch: `PROTO_FAMILIAR_NEXT_CONTACT_DISABLED=1` (no contact passed, so
  nothing is listed or closed).
- **One store for "next time" (0.14.130, D2 step 2).** Pondering's tells to my
  human are kept as 'said' next-contact intentions (`storeTellAsIntention`,
  source `pondering`), not tome entries; the server passes it to `ponderOnce`
  (scripts and tests keep the tome path, so a test never spawns Unruh). An
  intention from a quiet moment (`BACKGROUND_SOURCES`: pondering, reflection,
  noticing, mirrored in Unruh) is due on the next live turn even mid-contact,
  the old tell timing; one set in chat waits for the next contact.
  - At boot `moveTellsToIntentions` moves any unsaid ward tells left in the
    tome (idempotent; one Unruh can't take stays in the tome, where
    `[Deferred intents]` still shows it).
  - Warm reach-out and noticing's aging input read the same tells
    (`pendingTellsFrom`). Noticing still counts every unsaid tell whatever its
    age, plus any still in the tome.
  - Filing intents, session follow-ups and villager tells keep their own
    stores.
Reflection can also END in commitments: the pondering output schema gains
`intentions[]` (≤3/tick, `source:'reflection'`, routed via `setIntention`). Its
prompt says what day it is, which times of day exist and which rounds already come
up, whole (`src/pondering/reflection-when.js`, 0.14.188): without them a reflection
guessed at names, and a round tied to a guess never came up.
**The Familiar's rounds** is a ward-facing read-only view (`GET /api/rounds`, routine
tab) honouring the Familiar's own visibility choice — a private round is counted
(`hidden_count`) but its contents withheld: existence is never hidden, only what
a private round *is*. The autonomous noticing turn that consumes due intentions
with the full condition code-gate is Initiative Pass 4 (not yet built).

**`noticing.js`** + **`noticing-loop.js`** — the Familiar's own turn (Initiative
Pass 4): the organ that lets it *notice* and act without my human spelling it
out. `noticing.js` holds the pure logic — wake conditions (a due intention whose
condition passes, a contact gap past the baseline p90, a readiness gap, an aging
untriggered intention, an aging floating task (`AGING_TASK_MS`), an overdue
unresolved event (`OVERDUE_EVENT_GRACE_MS`, reached via the window's `linked`
endpoints — ward-signed 0.8.98; the Familiar checks what was said and CLOSES the
loop when my human already answered, else asks — it never assumes done/missed);
**no wake condition → no turn**), the condition code-gate (`conditionPasses` —
evaluated here, not left to the model, since no human reads this turn), the
code-built situation report for the non-event conditions, the ward-signed
prompt (`buildNoticingPrompt` — threat-tier line only at moderate+, flag_distress
clause only when that tool is in hand), and the injectable `runOneNoticingTick`.
**Tools (0.14.82, ward-signed):** the noticing turn's toolset matches a live
turn's — `composeNoticingTools` = core + the modules its own text surfaces
(`selectModules` over the wake body) + whatever `request_tools` pulls in (the
loop recomposes per round, growth-only, as live), plus `NOTICING_ALWAYS_TOOLS`
(the few non-core tools its wake conditions rely on, ranked with core under the
tool ceiling) and the noticing-scoped `reach_out_to_ward` / `set_next_check`;
the round budget is the live `toolRoundsPerTurn`. The crisis tools are excluded
(`NOTICING_EXCLUDED_TOOLS`): escalation stays `flag_distress` → triage. Before
this, a fixed allowlist meant an intention set in a full live turn ("walk the
care list, merge the duplicate node, cut the doubled paragraph") fired in a turn
that had none of those tools but did have `intention_done` and the reach-out.
**Role (entity-as-subject, ward-signed 0.11.86):** the prompt is the Familiar's
own reflection, so it assembles as a **`system`** message next to identity
(`noticingMessages`), never a `user` turn (which framed it as being operated); a
bare `(a quiet moment)` cue fills the `user` slot only because several providers
refuse a completion with no user turn. **Loop-closing (0.11.86):** overdue events
render as a *notepad* in `buildNoticingPrompt` — each with its slug id and the
named closing tools (`schedule_calibrate_link` + `schedule_resolve`, now in
`NOTICING_REGISTRY_TOOL_NAMES`), so the Familiar can grade the graph + mark it
done rather than only being told about it. It checks the conversation FIRST and
closes when my human answered (prompted or unprompted), only asking otherwise —
and when the answer scrolled out of the look-back window it digs with
`search_conversation` (session-search.js: raw-transcript search, a `since_hours`
window reads back keyword-free, a batch at a time).
`noticing-loop.js` is the singleton that drives it, self-paced (`set_next_check`,
clamped [5min,6h], adaptive default). **A newly due intention ends the cool-down
(ward-signed 0.14.99):** while cooling down, each 20-min base tick asks Unruh
for due intention ids (`getDueIntentionIds`); one the last look hadn't covered
(`freshDueIntentions`, seen ids pruned to what's still due) runs the tick early.
If that tick finds nothing after all (the intention's condition didn't pass),
the chosen cool-down stays. Recorded as `dueWake` in noticing-events. The bounded, tool-using deliberation runs
in `server.js`'s `noticingDeliberate`, through `runNoticingToolLoop` (ward-signed
0.14.64): each provider call is bounded at `NOTICING_CALL_TIMEOUT_MS` (180s) and
the whole deliberation — every round and every tool call — at
`NOTICING_DELIBERATION_TIMEOUT_MS` (600s). A deadline ends the turn where it is
and keeps what already ran: a reach-out that went out makes the tick `acted`
(flagged `timedOut`); a cut-short turn with nothing proactive is
`deliberation_failed` (no streak change, next tick looks again). Both land in
`logs/noticing-events.jsonl` with `error` + `timedOut`. **The brief shows the
"next time we talk" queue (ward-signed 0.14.131, D2 step 3):** `noticingDeliberate`
lists my open next-contact intentions (`nextContactQueueFrom`, oldest five plus
the total) in a "Waiting for the next time we talk" section, so a quiet moment
checks before setting a duplicate and can drop or merge what's stale (real
writes, so they persist). It's context only: never a wake condition, never a
reason to act, and the "nothing specific is flagged" line still shows when
nothing else is. **The next three days (ward-signed 0.14.163):** the brief also
carries "Coming up in the next three days", one code-built line per open dated
item (event, task, reminder, hold; series expanded) with day, time, label and id
(`src/schedule/schedule-span.js`: `nodesInSpan` + `formatComingUp`, max 40), so
"did I wrap things up" is one read instead of a run of `schedule_find` guesses.
An empty span says so; a failed read leaves the section out, never a false
"nothing". `nodesInSpan` is also what the availability views read through. It
names what it couldn't read in `partial` (repeating items, or a full page of
results), so a caller can say the list isn't whole.
**What's on between two days (0.14.186, `src/schedule/schedule-dates.js`):**
`schedule_find` takes `from`/`to` beside a name. It lists what touches those
days, soonest first, with dates written out: each date of a series, things that
began up to 31 days earlier and are still going, all-day items on their own days
only. `include_resolved` adds finished ones and which dates of a series were
done; a series that ended has no dates after its end. Open tasks without a time and
daily phases stay out. At most 92 days and 60 lines, and it says how many more
there are. Only in my human's own room (`ctx.wardPrivate === true`): a name has
to be guessed, days would lay the whole calendar open. For villagers
`schedule_find` comes with the `full` schedule grant only; `coarse` is
free/busy, and until 0.14.186 it had the name search too, labels included.
**A name that isn't there in one piece (0.14.189, `src/schedule/schedule-words.js`):**
the search wants what was typed side by side, so "tea vaccination" never found
"tea: booster". When nothing has the phrase, `insteadOfNothing` says how many
finished things do, and looks for the words one by one (one Unruh search per
word, no filler, weekdays or months): the items with the most of them, rarest
word first, each saying which words it has. With days, the same on what's there.
A search that finds the phrase reads exactly as before, and so does every search
outside my human's own room. `template_apply` keeps the phrase search: it links
what it finds.
**Tells get delivered (ward-approved 0.14.164):** pondering turned ~27 thoughts
a day into 'said' next-contact tells and almost none closed (warm reach-out,
which used to carry them, stands down at moderate+ concern; a quiet moment's
reach-out couldn't close one; only live turns did, five at a time). Now
`reach_out_to_ward` takes `tell_ids`, and the tells it names close once it's
sent (`tellsToClose`: only ids that are really waiting count); the brief calls
the queue "things I've been meaning to bring to my human" and invites
delivering the "say" ones, and names each waiting tell as a tell with its id
(every waiting tell already wakes noticing as an aging intention). A new tell
from the same pondering thread joins the one already waiting
(`storeTellAsIntention`, a `thread:` ref, Unruh `intention_update`; past 400
characters a new one starts), and Unruh refuses an intention with no words.
Not done, by ward decision: capping or gating how many tells are made. **A failed look isn't a
look (ward-signed 0.14.121, known-issues D1):** only a tick whose look ran (acted /
stood down) or found nothing ready adds due ids to `_seenDue`; a
`deliberation_failed` leaves them unseen. A failed look at a due intention gets
retries 5, 15 and 30 minutes after its first failure (`settleDueLooks`, per
intention; an owed retry runs through a cool-down, armed by a one-off timer);
out of tries, or when every connection said its allowance is used up
(`isUsageLimitError` in llm-call.js → `err.usageLimited`), it's held in
`tomes/.noticing-held.json` (`noticing-held.js`), and my next live ward turn's
`enrich()` carries one plain line, once ("[Came due while the model wasn't
answering, so I haven't acted on it yet: … (due 15:00, id …).]"). A later look
that ran takes its held note back out. An intention an earlier look already had
in front of it gets no tries and no note. Failed looks at anything else keep the
loop's usual pacing. **Fallback connections:** `runNoticingToolLoop` calls through
`chainCaller` (`src/util/connection-chain.js`): noticing's connection, then my
human's `fallbackConnectionIds` in order (`connectionChain`; safety checks and live
replies use the longer `fullConnectionChain`, below), moving on only on a
usage limit, 5xx/429, timeout or network failure (`fallbackWorthy`), sticky for the
rest of the turn, never once the deadline has passed. Setting
`noticingFallbacksEnabled` (default ON). Every provider call lands in the tick's
`calls` (connection name/provider/model, `ms`, ok, error — never a key), with
`tookMs`, `usageLimited`, `retryAt` and `heldForChat`, in noticing-events.
It assembles the same recent context a live
chat turn / warm reach-out gets — identity (static block), the time anchor,
recent conversation and recent memories (`getRecentMemoryLines`, today+yesterday)
— so it doesn't decide blind to what was just said. **When an outcome is open,
`getRecentSessionMessages` reads back to the OLDEST open event (`since`, capped at
`max`) instead of a fixed 6-turn tail** — a day of unrelated chatter can't
otherwise bury the one exchange where my human said how something went. That
context is **information only** (ward decision, no suppression instruction): it
never nudges a stand-down, and yields to the no-look-away posture at elevated
threat. **No-nag ledger (`noticing-outcomes.js`):** an event already ASKED about
(a reach-out actually went out, still unresolved) is suppressed from surfacing for
`ASK_COOLDOWN_MS` (20h) — closing writes a real resolution, so it never depends on
the model's say-so; a per-event closed/asked/left line logs the outcome. This
loop-closing set is a ward-sign-off path. **Does NOT stand down at elevated threat** (ward-signed,
safety-significant — the tier shifts the register, never skips the turn; joins
the safety-critical sign-off set). A proactive act resets the wait streak; a
stand-down increments it (`source:'noticing'`). Every decision-reaching tick —
including quiet-window evaluations — lands in `logs/noticing-events.jsonl` (GET
`/api/noticing-events`). Model via `connectionForFeature(s,'noticing')`. Off:
`noticingEnabled` / `PROTO_FAMILIAR_NOTICING_DISABLED=1`.

**`contact-baselines.js`** — a model of "normal contact rhythm," in code
(initiative-build-spec Pass 2). Turns the contact history the system already
records (ward user-message timestamps in session logs) into per-weekday-class
arithmetic: median gap, p90 gap, longest-observed gap, over a rolling 4-week
window. Ward-contact signal is conservative — only web-chat sessions (no
`audienceTag`) and Discord ward-DMs (`audienceTag === 'ward-private'`) count,
so a villager in a group room is never mistaken for the ward (it under-counts
rather than over-counts, the safe direction for a "should I worry about their
silence" input). Timestamps within 3h coalesce into one contact *episode*; the
gaps that matter are the quiet stretches between episodes, classified by the
ward-local weekday-class of when the quiet began. **Honesty rule:** below ~2
weeks of span or too few samples for a class, `hasBaseline` is false and
consumers render nothing — a fabricated rhythm is worse than none. No loop, no
LLM call: recomputed lazily on read (cached in `tomes/.contact-baselines.json`,
refreshed at most every ~3h). Consumed by exactly two surfaces: the warm
reach-out prompt's rhythm line (`buildRhythmLine`, riding below Pass 0's
silence line) and — once built — the Pass 4 noticing situation report. Triage
and surface-candidates stay untouched (triage has the threat tier; baselines
are companionship territory). Off: `contactBaselinesEnabled:false` or
`PROTO_FAMILIAR_BASELINES_DISABLED=1`.

**`wait-streak.js`** — the ward's wait-streak experiment
(initiative-build-spec Pass 1): a persistent counter in
`tomes/.wait-streak.json` of how many times the Familiar has chosen to
wait/defer since its last proactive act. Increments ONLY on deliberated
wait choices (triage `wait`, warmth `wait`, a Discord `[later:…]` defer,
snoozing a deferred tell); resets ONLY on proactive decisions (triage /
warmth `reach_out` at decision time, a revisit that actually speaks,
acknowledging a deferred intent after acting). Gate-skipped ticks never
count (the Familiar was never asked), and the ward speaking never resets.
Read side: `buildWaitStreakLine` renders ONE neutral verbatim fact line
into the three deliberations that offer the choice — `buildReachoutPrompt`,
`decideTriageViaLLM`, and the ambient Discord presence block — no advice,
no thresholds, no gate changes (the experiment contract: only the
information varies). `streakAtDecision` is stamped into
`triage-events.jsonl` / `reachout-events.jsonl` so the ward can correlate
streak values with decisions. Off: `waitStreakEnabled:false` or
`PROTO_FAMILIAR_WAIT_STREAK_DISABLED=1` — disabled means no recording AND
no line, and the affected prompts are byte-identical to their pre-feature
output.

**`discord-gateway.js`** — autonomous singleton (Village V4). A
supervisor tick (30s) compares Settings (`discordEnabled`,
`discordBotToken`) against the live connection and starts / stops /
restarts to match — no server restart needed. The gateway itself is a
native-WebSocket client (Node ≥ 22) implementing identify / heartbeat /
resume / backoff. Fatal states park it until Settings change (cleared on
token change or via `applyDiscordSettings()`): WS-level fatal close codes
(missing privileged intents) **and** a `401`/`403` on the REST `/gateway/bot`
handshake (rejected/reset token) — the latter sets `fatal` instead of
looping silently, so the UI surfaces "token rejected" rather than a green
light over an endless retry. Inbound `MESSAGE_CREATE` flows
through `classifyMessage()` (pure, tested): ward DM → ward-private
turn; registered-villager DM → gated turn; guild → governed by the
location's **presence mode** (Village V8): `strict` (default — reply
only when @-mentioned or replied-to), `lurk` (read the room, reply only
when addressed), or `active` (may chime in unprompted). The location
ceiling is ALWAYS in the audience (unassigned room = Strangers). Each
location is a session in `logs/` (rotated after 6h idle; map in
`tomes/.discord-map.json`), participants accumulate, and the audience is
re-resolved per turn from the accumulated list. Ward messages also run
crisis-signal scoring + threat recording (`source: 'discord'`) on the
reply path. The Familiar's OWN turns pass `liveTurn: decision.isWard`
(0.12.10) — so a ward turn (DM or a guild they speak in) reconciles ward
state (consume a session handoff, demote a vanished standing value) exactly
like the web chat, and a ward-PRIVATE turn additionally surfaces the
`!gated` proactive/continuity blocks; a villager/ambient turn stays
`liveTurn: false` and never touches the ward's continuity. Reconciliation
writes are idempotent and file writes are serialized (`withLock`), so a ward
turn on the unified web+Discord session can't collide with a simultaneous
web turn. Memorization of Discord sessions is deferred until
memories carry audience tags (see village-support-design.md).

*Turn deadlines (0.14.63).* Turns are serialized per location
(`enqueueTurn`), so an unbounded await anywhere in a turn wedges the whole
room — the reported "the Familiar stopped receiving Discord messages": a provider
sent headers, then held the socket open with keep-alive bytes (undici's 300s
idle timeouts never fire on a trickle), and every later DM queued behind it
unread. Now every provider round-trip carries `DISCORD_CALL_TIMEOUT_MS`
(180s, `callChatRaw` `timeoutMs`), every turn runs under
`DISCORD_TURN_TIMEOUT_MS` (10 min — enqueueTurn's `turn.signal`, threaded
into every call, the tool loop, and the outgoing-filter rewrite), and Discord
REST calls are bounded at 30s. A timed-out turn skips the plain-call retry
and tells my human `LLM_TIMEOUT_NOTE` on their own direct turn (quiet on
villager/ambient turns); a timed-out filter rewrite fails CLOSED to the safe
refusal. A turn that ignores its aborted signal (stuck in non-cancellable
work, e.g. a tool) is abandoned 20s past its deadline: the queue is released,
`turn.onAbandon` delivers the timeout note, and the late finisher drops its
reply rather than answering out of order. Expiries log loudly and set
`status.lastError` (Discord turns only — `callChatRaw`'s `surface` tag keeps a
noticing timeout off the gateway status). The same class of hang on the
background loops is covered by *Provider-call deadlines* (0.14.64) under
"Autonomous loops"; noticing's own `callChatRaw` use is bounded there.
**The time limit closes in words (0.14.156, `runToolCallLoop` `deadlineAt`):**
a turn of slow rounds (a thinking model on a high effort setting, minutes per
round) used to start tool rounds until the deadline aborted it, and my human
got only `LLM_TIMEOUT_NOTE`. The turn now carries `turn.deadlineAt`; before
each new round the loop checks that the time left covers that round and a
closing one (each as long as the slowest round so far, ×1.15). When it
doesn't, it runs the closing round now, tools off, with `TIME_CAP_NOTE` (the
calls so far DID run, unlike the round-cap note) and returns `timeCapHit`.
The timeout note stays the fallback when even the closing round can't finish.
Surfaces: Discord ward, villager and ambient turns (one loop, one deadline):
wired. Web chat: N/A (no whole-turn deadline, only per call).
**One call past its own limit (0.14.165, `closeOnCallTimeout`):** a single
model call can also run past its per-call bound (`DISCORD_CALL_TIMEOUT_MS`,
3 min; the web non-stream per-call deadline) while the turn still has time. When
that happens after a tool round ran, the loop closes the same way, with
`CALL_TIMEOUT_NOTE`, instead of throwing to the bare timeout line. Opt-in: Discord
and the web non-stream loop pass it; noticing doesn't (its timeouts decide its
retries); with nothing run yet, or any other error, it still throws. Voice: N/A (its
90s budget is enforced by the caller's abort). Noticing: deliberately not
wired; how its timeouts end decides its retries (ward-signed).

*Villager consent self-service (0.8.106, `villager-consent.js`).*
`!consent` in a REGISTERED villager's own DM is a pure-code surface (no
LLM): a menu of what the Familiar holds about them (`memory_list_by_subject`
— kept facts where they are a recorded subject, thin briefs), what is
pending review about them, and their per-category remember settings, which
they change themselves (`!consent keep|ask|never <category|all>` →
`setVillagerRemember`). A keep/never answer also settles their PENDING
items in those categories (confirm/drop + queue prune) — the original
meaning of "ask": the person the fact is about answers, not only the ward.
Changes are audit-logged (discord-writes) and visible in the ward's
Village UI; strangers never reach the code (ignored upstream); in a guild
room the command is ignored (personal data never renders in a room); the
ward's DM points at the Village UI. The villager-DM presence block tells
the Familiar the command exists so it can offer it.

*Visual consent menu (0.8.107).* Bare `!consent` now sends a Discord
component message (embed + category select + buttons) instead of the text
wall; the text menu remains the automatic fallback when the component
send fails, and `!consent keep|ask|never …` still works as before
(accessibility + scriptability). One message morphs between views via
interaction callback type 7 (UPDATE_MESSAGE): home (settings summary +
select + "What I remember (N)" / "Waiting for review (N)" / Done) →
category view (keep/ask/never buttons) → paginated memories view →
pending view (Keep all / Ask me later / Never buttons that settle the
backlog). View builders are pure (`villager-consent.js`, `pfconsent:*`
custom_ids); the gateway routes `INTERACTION_CREATE` (component type 3,
`pfconsent:` prefix) through `handleConsentInteraction`, which
**re-resolves identity from the interacting user's Discord id on every
click** — custom_ids carry only actions, never trusted identity; a
non-villager click strips the controls. Set/settle actions run through
the same `applyConsentAndSettle` helper as the text path (shared, not
copy-pasted) and the same audit log. DMs are inherently private, so no
ephemeral flag is needed.

*Ward console — `!queue` + `!connection` (0.11.19, `ward-consent-queue.js`,
`ward-connections.js`).* The ward-facing twins of the villager consent menu,
same discipline (pure builders, gateway does the I/O, no LLM). Shared
component primitives (`btn`/`row`/`EMBED_COLOR`/`expiredView`) now live in
`discord-menu-kit.js`, used by all three menu modules instead of copied.
Both commands are **ward-DM only** (personal data + settings never render in
a room) and intercepted before any turn, beside `!update`/`!call`.
  - **`!queue`** — the pending memory-consent queue as a component menu:
    paginated list, a picker to open one item (Keep it / Drop it), and
    Keep all / Drop all. Keep → `confirmConsentMemories`, drop →
    `dropPendingMemories`, both then `pruneConsentPending` (shared
    `settleQueueItems`). Reads the same `.consent-pending.json` the web
    `[PENDING MEMORY CONSENT]` block shows. `pfqueue:*` custom_ids.
  - **`!connection`** (also `!conn`/`!model`, plurals accepted) — set the
    active connection (`primaryConnectionId`) and route each background
    feature (`featureConnections`, the six `connectionForFeature` keys,
    mirroring `FEATURE_CONNECTIONS` in `public/app.js` — a test guards the
    two against drift). Writes go through `patchWardSettings` → `writeSettings`
    (settings-write.js), the same locked, atomic, revision-bumping writer the
    HTTP `PUT /api/settings` uses, so a Discord change and a web change can't
    tear the file or overwrite each other. `pfconn:*` custom_ids; a `__default__` sentinel clears a
    feature override back to the primary. A **Reasoning effort** submenu
    (0.11.20) sets each connection's `reasoningEffort` (Default/Low/High/Max/Off
    — the Discord twin of the connection-editor dropdown) by rewriting the whole
    `connections` array through the same `patchWardSettings`; `__default__`
    clears the override.
  - Both interaction handlers **re-check that the clicking user is the ward**
    on every event (`interactionIsWard` → `discordWardUserId`) — a villager
    clicking a forwarded control is refused. The gateway's
    `INTERACTION_CREATE` dispatch routes by custom_id prefix
    (`pfconsent:`/`pfqueue:`/`pfconn:`). Ward `!consent` now points at both
    new commands (discoverability) rather than only the web app.

*Connection resolution + readiness (0.11.91).* Every LLM call site — the
chat proxy, both tool loops, and all autonomous loops — resolves its endpoint
through `resolveProviderUrl(conn)` (`providers.js`) and gates on
`connectionReady(conn)` instead of the old scattered `conn.apiKey && conn.model`
checks. `connectionReady` requires a model and a key *only when the provider
needs one* (`providerRequiresKey` → false for `custom` / `ollama` / `lmstudio`),
so a keyless local or custom OpenAI-compatible endpoint is a first-class
connection. A connection may carry a `baseUrl`; for the base-URL providers it is
canonicalised by `normalizeBaseUrl` (bare host / `…/vN` / full endpoint all
accepted). Outbound requests attach `Authorization: Bearer …` via
`authHeader(apiKey)` — present only when a key is set, since local servers
reject a malformed header rather than a missing one. This includes the triage
deliberation (`cerebellum.decideTriageViaLLM`), so the caring spine now runs on
a keyless local model too.

*Clearance-gated tools (V10, `docs/discord-tools-build-spec.md`).*
`handleTurn` runs a tool loop (reusing `cerebellum.runToolCallLoop`;
`callChatRaw` supplies the full provider response with `tool_calls`)
whose toolset follows the SPEAKER: ward alone → full web parity
(`composeActiveTools`); a registered villager → the universal
`relay_to_ward` + a fail-closed allowlist from their `audience.js` grants
(`composeDiscordTools`/`villagerToolNames`; `schedule`/`memories`/`contacts`
ladders → their read/write tools, deletes + Google-push held ward-only); a
stranger → none. The result gate is `discordReadAudiences(ctx)` — a gated
non-ward read scopes to the room's `audienceVisible` set, **fail-closed to
`[]`** (Phylactery `0=1`) so a tool result can never leak ward-private data;
`recall` routes through it, `searchMemory` forwards the Pillar E `audiences`
filter. Villager writes carry provenance (`discordWriteProvenance` →
`source_meta` in `source_json`, surfaced on recall by `_source_label`) and
are audit-logged (`discord-write-log.js` → `GET /api/discord-writes`).
**By-id writes read their target first (0.14.105, `src/village/gated-writes.js`).**
On a gated turn `executeToolCall` reads every item a write in
`GATED_BY_ID_WRITES` names and refuses unless the room could read it: a memory
needs its audience in the room's set AND its `content_tag` passing the topic
grants (`memoryVisibleToVillager`, the Node mirror of recall's
`memory_visible_to_grants`); a schedule item must not be `isSensitiveNode`. A
missing id gets the same refusal as a hidden one; a failed read refuses. A
`full` schedule grant still includes resolving and deleting non-sensitive
schedule items. A
whole-loop failure falls back to a plain reply; a tool chain with no closing
text stays quiet. Default ON (`discordToolsEnabled`); off-switch
`PROTO_FAMILIAR_DISCORD_TOOLS_DISABLED=1`.
**Message persisted before the model call (0.11.20).** `handleTurn` writes my
human's turn to the session *before* the LLM call, not at the reply — so a
thinking model that spends its whole budget reasoning (GLM-5.3) can throw or
return empty without the turn dropping the very message it was answering (the
reported vanishing-message loop). Reply extraction uses `extractTurnReply`, so
raw chain-of-thought is never delivered as the reply; `callChatRaw` sends
`reasoning_effort` (`resolveReasoningEffort`) and its cap is 8000. On my human's
own direct turn an empty result yields an honest note (`THINKING_BUDGET_NOTE`)
rather than dead air or a CoT dump; villager/ambient empties stay quiet. Every
downstream branch reuses the one persisted turn (no double-record).
**Keyword-lore (tomes) server-side (0.11.21).** Tomes are keyword-triggered
lore; the browser matched them against `state.tomeCache`, so a Discord turn
(no browser) was blind to them. `tome-lore.js` is a faithful Node port of
`app.js`'s `activateTomeEntries` (keys / secondary-selective logic / constant /
probability / position / insertion_order / per-entry scanDepth / case+whole-word
/ groups / recursion / delay / triggers / characterFilter — every input
injected, pure, tested). `tome-store.js` `readAllTomes(dir)` reads the same
`tomes/*.json` files the endpoints write. `handleTurn` calls `activeDiscordLore`
(off-switch `PROTO_FAMILIAR_DISCORD_TOMES_DISABLED=1`, reuses the `tome*` scan
settings): it scans prior history + the live message, then injects activated
entries — `sys_top`+`before_char` as the system LEAD (above identity),
`after_char`+`sys_bottom` as the TAIL, `at_depth` as a system message near the
turn. Fail-soft: a bad/corrupt tome degrades to no lore, never throws into the
turn. **Parity is hand-maintained** (app.js is a classic script, no ES modules,
so no single shared source without a build step); tests pin the behavior — change
one engine, change the other. Timed effects (sticky/cooldown) aren't persisted
across Discord turns yet (v1); `delay` works via the session turn count.
**Room gate (`room-lore.js`, 0.14.89–0.14.95).** Lore is gated for the room
BEFORE activation by `tomesForRoom(tomes, { topicGrants, audiences, registry })`
(`topicGrants: null` = the ward's own room, everything) — full parity with
memory recall since 0.14.95 (ward decision). In a shared room an entry must clear
both halves of the memory gate: (1) the circle check — `entryAudience`
(`tome-audience.js`) derives the note's circle with `deriveMemoryAudience`, from
the villagers it names, the room it was made in (`roomTag` from `save_to_tome` on
a shared turn, or `room` = the session audience a web topic-save records; none =
the ward's own room) and its sensitivity (medical / mental-health topics), and
that circle must be in the room's `visibleAudiences` (no set from the caller →
only `ward-content-gated` notes pass); (2) the topic check — `self` passes;
topic tags (`a:x+b:y`, several allowed) need EVERY topic covered; untagged =
`general:sensitive`. Never when it's `wardOnly`; never from a `wardOnly` tome. A
tome's `roomShare`: 'never' blocks the tome; 'always' lets its UNTAGGED entries
through the topic check (an entry with its own topics still follows them).
Shipped: the condition tomes are 'always'; their diagnosis constants are
`mental-health:sensitive` (converted at boot from the frozen shipped `wardOnly`
by `tome-migrations.js`, which never touches an entry the ward set); the Manual is
'always'. Session Memories is an ordinary tome since 0.14.95 (the same migration
drops the tome-level `wardOnly` 0.14.89 gave new ones).
`loreForTurn` reads the files, gates, activates and folds. Every surface uses it.
Discord goes through `activeDiscordLore`. Since the cache-stable prompts pass 1
(0.14.143), `/api/chat` does so on every web turn: the client always sends
`serverLore: true` and assembles no lore; its old in-page engine is gone.
- **Placement:** the fold splits by `isStableLoreEntry`.
  - Only a constant entry with nothing random or timed about it keeps its slot:
    `placeRoomLore` puts `lead`/`tail` in the system message.
  - Every keyword entry and every `at_depth` entry is `perTurn`, joined to the
    thalamus block in the per-turn section at `thalamusDynamicDepth`. On
    Discord, `discordPromptParts` does the same.
- **Sticky/cooldown timers** are kept per conversation (`lore-timers.js`,
  `tomes/.lore-timers.json`, keyed by session id), so the ward's web chat and
  DM share them. Only a fresh keyword activation starts a sticky run (the page
  version restarted a carried entry's timer every turn, so a sticky entry
  never expired), and a run that ends starts the entry's cooldown.

`tome-lore.js` itself stays audience-agnostic.
**Share tags (`tome-tags.js`, 0.14.92; several topics 0.14.95).** An entry carries `contentTag: 'self'`,
`contentTag: 'topic:level'` (or several, `'a:open+b:sensitive'`), `wardOnly: true`, or nothing (unsorted =
`general:sensitive`), plus `contentTagSource` (familiar / review / ward) and
`contentTagAt`; the review stamps `contentTagReviewedAt` for "looked, couldn't
tell". Three writers: `save_to_tome`'s optional `content_tag` (checked by
`checkTomeTag` — a note naming my human or a villager can't be `self` or `:open`;
the result says when it was held), the tagging loop for older notes, and the
ward's "In shared rooms" picker in the entry editor (never second-guessed;
the tome PUT only canonicalises via `canonicalEntryTag`). Per tome, the Tomes
list shows a `roomShare` select (PATCH `/api/tomes/:id {roomShare}`; private
tomes are fixed at never; GET `/api/tomes` returns `roomShare` +
`roomShareLocked`). Every note shows its badge in the entry list; the progress
line under the Tomes-modal toggle reads `GET /api/tome-tagging`
(`tomeTaggingStatus` + recent passes). Ponderings are written `enabled:false`
(never lore), so their write path doesn't tag; any that get enabled go through
the review like any other note.
**Live tome macros + the manual tome (0.11.22).** Tome content can carry macros
that resolve at INJECTION time so the lore reads true now: `tome-macros.js`
`resolveTomeMacros(text, settings)` folds `{{user}}`/`{{char}}` (via `macros.js`)
plus toggle macros (`{{visionActive}}`/`{{voiceActive}}`/`{{discordActive}}`/
`{{ponderingActive}}`/`{{warmthActive}}`/`{{noticingActive}}`/`{{calendarActive}}`/
`{{browserActive}}` → on/off from the ward-facing setting) and value macros
(`{{charName}}`/`{{userName}}`/`{{activeModel}}`/`{{scanDepth}}`). Applied
server-side via `foldLoreForPrompt(activated, resolve)`; the browser mirrors the
same names in `applyNameVars` (**hand-maintained parity**, a test pins the shared
name set). `manual-tome.js` ships the **Familiar Manual** — a protected
(`graduationExempt`), enabled-by-default lorebook whose entries explain each
feature + where its setting lives, keyed to how a ward asks ("send you pictures"),
quoting live macros so "Vision is currently {{visionActive}}" stays accurate.
`ensureManualTome(TOMES_DIR)` seeds it ONCE on boot (flag `.manual-tome-seeded.json`)
so a ward who deletes or edits it is never overridden. Off-switch:
`PROTO_FAMILIAR_DISCORD_DISABLED=1`. Observability: `GET /api/discord/status`.

*Presence modes (V8).* Messages the Familiar isn't addressed in resolve
to `action: 'observe'` (lurk, and active turns it sits out): the message
is appended to the session for context, nothing is sent, no LLM call —
and deliberately **threat-neutral** (observing never moves the ward's
activity clock or threat tier; that stays on the reply path, out of the
safety-critical surface). Active-mode pacing is `decideAmbientReply()`
(pure, tested) over a volatile in-memory `ambientState` (per-location
`lastTurnAt` + recent message timestamps): a hard `activeCooldownSec`
floor on unprompted turns plus one of two ward-toggleable strategies —
`llm` (model decides each time; abstains via a bare `[pass]`, detected
by `isAmbientAbstain`) or `tiers` (pure-code slow/medium/fast cadence
scaled off the cooldown). The V3 knowledge gate runs identically in
every mode — mode is *when* the Familiar speaks, never *what it knows*.

*Active-mode reply batching (V8.x).* An unprompted turn no longer replies
once per message — a burst coalesces into ONE reply to the whole block,
the way a person catches up on a few lines at once. The first reply-worthy
ambient message arms a per-location settle timer (`scheduleAmbientBatch`)
instead of replying; later messages in the burst fold into the session log
via the existing `observeMessage` path (so they land in history) and reset
the timer; when the room goes quiet the single held trigger runs through
`handleTurn`, which already reads the whole log. The settle window adapts to
room pace — `adaptiveSettleMs()` (pure, tested) waits ~1.5× the typical
recent inter-message gap, clamped to [2s, 12s], with a 25s hard age ceiling
so a never-quiet room still gets answered; `markAmbientTurn` (the cooldown)
fires when the batch does. **Only ambient turns batch** — a direct @-mention
replies immediately and `cancelAmbientBatch` folds any pending burst into
history so it isn't answered twice. Off-switch:
`PROTO_FAMILIAR_DISCORD_BATCH_DISABLED=1` reverts to per-message replies.

*Room legibility (V8).* `resolveMentions()` (pure, tested) rewrites
inbound `<@id>` / `<@!id>` tokens to `@Name` (my own char name → a
registered villager's name → the payload display name → `@someone`)
before the text reaches the model, in both the reply and observe paths —
raw snowflakes leave the Familiar unable to tell who a message names. On
an ambient turn `directedAtOthers()` (pure, tested) collects the names a
message was explicitly aimed at (other-user @-mentions + a reply target,
excluding me) and feeds them to the presence block, so an active-mode
Familiar can distinguish "this exchange is between them" from open-room
chatter and weigh both costs (barging in vs. a missed moment of
presence) instead of treating every unaddressed line as its cue.

But the *triggering* line of an exchange is often the only one that's
tagged — "@Nichtschwert, you and I?" is, but Nichtschwert's untagged
"sure, what's up?" that follows is not, even though it plainly continues
their two-person thread. `directedAtOthers()` alone would read that
follow-up as open-room and the Familiar would barge in. So every stored
message (spoken and observed) records structured per-message signals —
`speaker`, `targets` (others it named), `namedMe` (whether it pulled me
in) — and on an ambient turn whose own line names no one,
`carriedExchange()` (pure, tested) walks the recent history for the most
recent message that named only others (and didn't pull me in): its
speaker + named parties are a live exchange, and if the person speaking
now is one of them, this line continues *their* thread, not an opening
for me. It reads only the structured fields — no parsing of display text
— so it stays reliable code, not a guess about tone. A line that names
me cancels the carry-forward (the room turned toward me). The open-room
presence branch is correspondingly worded to make the model *read* for an
untagged exchange between others rather than treating any unaddressed
line as its cue — absence of a tag on one line is not proof the room is
open.

*Other bots & Familiars (V8).* My own messages are ALWAYS ignored (the
inner loop guard, above the opt-in). *Other* bots — including other
Familiars — are ignored by default (`reason: 'bot-author'`); a location
with `readBots: true` lets them through `classifyMessage` as normal, so
they're answered when addressed and paced by the room's mode +
`activeCooldownSec` + rate limit otherwise. For shared Familiar
channels; the loop is the ward's to pace, not a hard block.

*Silence tags are leading-commands (0.8.106).* `[pass]` / `[silence]` /
`[later:…]` count when they LEAD a message, not only when they are the
whole message — the tag is the command; trailing text is the model's
private reasoning (logged, never posted). `deliverReply` additionally
strips any leading control tag on every delivery path and skips the send
when a reply was only tags, so a control token can never reach a room.

*Deferred presence (V9).* Ambient turns now have a third option beyond
speak / `[pass]`: `[later:…]` schedules a revisit. Three syntax forms —
relative (`[later:15m]`), wall-clock (`[later:22:30]`), and named
buckets (`[later:soon]` ~15min / `[later:later]` ~45min /
`[later:much-later]` ~1h). Clamped to [5min, 1h]; may re-defer up to
2× total. Persisted in `tomes/.discord-revisits.json`. A self-arming
timer (`armRevisitTimer`) fires the soonest-due entry and re-arms; it
is armed on every `READY` (so the bot token is present before a timer
could fire, and a disable→enable cycle re-arms) and cleared in
`teardown`. Any real incoming message at a location supersedes its
pending revisit (`cancelRevisitsForLocation`). Revisit turns are
threat-neutral and never move the ward's activity clock.

A revisit speaks into a *shared* room, so `fireRevisit` runs the exact
same safety spine as a live turn: it resolves the knowledge gate from
the room + accumulated participants (`resolveLocationGate` →
`resolveAudience`/`audienceTagFor`, never ward-private context in a
guild), and delivers through `deliverReply` — the shared Pillar D
outgoing-filter → send → persist → rate-slot → status path that
`handleTurn` also uses. The two paths share one delivery function so
neither can drift from the other or skip a gate the other applies.

Session history now renders `[HH:MM]` timestamps (server local time)
before each speaker prefix, so the model can read exchange rhythm and
gaps directly. `carriedExchange` gains a `maxAgeMs` staleness gate
(default 1h) so exchanges older than that are not carried forward as
live threads.

### `memorization.js` — autonomous per-fact memorization (Pillar C)

Persistent queue at `tomes/.memorization-queue.json`, 5-second tick,
exponential backoff, idempotent enqueue on
`sessionId+scope+topicId+messageRange`.

**Extraction** uses a per-fact format: LLM returns
`{facts: [{content, category, subjects, temporality, confidence}], relations: [{from, fromType, type, to, toType}]}`
where `category` ∈ `basics | emotional_content | health_info | relationships | whereabouts`
and `temporality` ∈ `episodic | standing` (default `episodic` when unsure).
Facts with `confidence < 0.4` are silently skipped.

**Source-aware consent (0.8.88).** The remember gate keys on WHO a fact is about
and WHETHER my human told me directly — not category alone. `resolveRememberGate`
takes `{direct, hasNamedSubjects}`:
- **Direct + about my human themselves** (a DM / web chat, `audienceTag ===
  'ward-private'`, no named third party) → **implied consent**: kept without
  asking. They told me on purpose. This only fills the UNSET default — an
  explicit ward `ask`/`false` in the remember map still wins.
- **A third person's private life** (a registered villager subject, or any
  named-but-unregistered person via `hasNamedSubjects`) → still asks for
  sensitive categories, whatever the channel. A stranger's sensitive fact is
  never swept in by implied consent.
- **Indirect** (a group room, `direct=false`) → asks, as before.

This is what stops the confusing flood of date-less asks for things my human
said to me directly. The `[PENDING MEMORY CONSENT]` block now carries each
item's `date` and a `reason` (`shared-room` / `third-party`) so the ask is
explained and time-anchored, and the block states up front that directly-told
self-facts are already kept.

**Memory-integrity gate (0.12.27, cross-channel-continuity Stage 1).** A SECOND
gate sits in the same per-fact loop, beside consent: consent asks "may I keep
this about this person?", the integrity gate asks "is this fact corrupted /
adversarial?". It defends against **memory poisoning** — a crafted message that
survives the live-turn injection guard but gets distilled by extraction into a
stored "fact" shaped like a standing instruction, which then re-injects on every
recall (persistent and silent, worse than a live injection). `scanFact`
(`src/safety/memory-integrity.js`) is pure detection: it reuses
`injection-guard.js`'s `scanForInjection` plus a few patterns that only read as
adversarial in a durable fact (a "fact" phrased as a standing order to me).
`applyMemoryIntegrityGate` applies the provenance policy and the side-effect:
a suspect fact from an UNTRUSTED source (a shared room, `direct=false`) is HELD
in the reversible quarantine (`src/safety/memory-quarantine.js`,
`tomes/.memory-quarantine.json`) and never written; a suspect fact from my
human's OWN words (`direct=true`) is written but FLAGGED for review — their
memories are theirs, and a false positive that hides what they said is the grief
problem, not the security one (the same reason `injection-guard` exempts their
words). Fails OPEN on a scan bug (a scan error must never silently stop memory
forming — that would sever continuity); fails CLOSED on a hold's quarantine-write
error (a known-suspect untrusted fact we can't quarantine is dropped, never
written). The store is ward-visible and reversible — `GET /api/memory-quarantine`
lists held items, `POST /api/memory-quarantine/:id/release` re-writes a false
positive via `createMemoryFull`, `POST …/discard` confirms the drop (row kept for
audit) — surfaced in the Automation pane ("Review held memories") and the ward's
`!quarantine` Discord command (list / `release <id>` / `discard <id>`, the console
twin routed through the same server functions), with a
`logs/memory-quarantine-events.jsonl` audit trail. Off:
`memoryIntegrityEnabled` / `PROTO_FAMILIAR_MEMORY_INTEGRITY_DISABLED=1`. This is
the archive-before-destructive-writes rule applied to memory intake: a suspect
fact is set aside, never silently destroyed. (Stage 2 slots an off-the-shelf
classifier behind `scanFact`'s signature; Stage 3 adds the Hippocampus buffer —
see `docs/cross-channel-continuity-build-spec.md`.)

**Hippocampus — short-term cross-channel buffer (0.13.0, continuity Stage 3).**
`src/memory/hippocampus.js` is a rolling buffer (`tomes/.hippocampus.json`, a
dotfile, never a tome, never memorized) that every surface writes to as things
happen, so the Familiar carries the recent past across web / Discord / voice
instead of starting blank on each. `recordEvent` appends `{id, ts (machine),
surface, locationKey, speaker, audienceTag, text}` — non-ward text injection-guarded
(`sanitizeExternal`), the ward's own words and the Familiar's own lines (`'me'`)
kept verbatim; it self-prunes (retention window + count cap) and NEVER throws into
a turn. `recentElsewhere` filters to the recent, audience-visible, other-location
events and `buildRecentElsewhereBlock` renders the `[Recently, elsewhere]` block —
injected through the ONE shared seam, `enrich()`'s dynamic block (both web `/api/chat`
and Discord `handleTurn` pass `recentKey`/`recentEnabled`), so it reaches every
surface at once. **It is a pure read overlay, NOT a memory store:** it never drains
to Phylactery (each surface's messages already memorize through their own session,
now guarded by the memory-integrity gate — draining would double-count), never
feeds identity (ward decision: identity graduates from established memory +
ponderings, never raw recent input), and is audience-gated + location-excluded
(my human sees all; a villager sees only their shared circles, never ward-private;
the current location is left out — it's already in the live history). Exact-values:
relative phrasing ("12 min ago") is computed in code from `ts`, never authored by
the model. Off: `hippocampusEnabled` / `PROTO_FAMILIAR_HIPPOCAMPUS_DISABLED=1`.
**Excerpts, not trailing-off clips (0.14.69, `src/util/excerpt.js`):** an entry
longer than 280 chars is stored as its start AND its real end around
`[… cut for length …]`, cut at word boundaries — it used to be the first 279
chars + `…`, which read back as my own reply breaking off ("I didn't finish that
sentence"). The same rule covers the noticing / warm reach-out recent lines
(`formatRecentMessagesForContext`, 300 chars) and is the rule for any context
block that shortens a message: never a bare `…`, never a silent mid-word cut.
**Recall excerpts follow it at the source (0.14.114):** Phylactery's
`excerpt.py` mirrors `excerpt.js` (pinned together by the shared fixture
`tests/fixtures/excerpt-cases.json`, run by `tests/excerpt.test.mjs` and
`phylactery/tests/test_excerpt.py`), and every recall result's `excerpt` comes
from `excerpt_fields` (+ `truncated`, `chars` when cut), so the recall tool,
the per-turn memory block, pondering's grounding and the endpoints all show a
long memory as start + marker + end. The recall tool adds "read_memory_by_id
<id> shows all of it" to a cut line (`recallMoreTag`).
Triage (ward-signed) reads its recent lines WHOLE — `renderTriageSliceBody`;
the newest `TRIAGE_UNCUT_LATEST` (5) are never shortened in any way, an older
line only past `TRIAGE_LINE_CEILING` (10,000 chars) so an old giant paste can't
push the prompt past the model's context and fail every deliberation.
Wired writes: web inbound (`/api/chat`), Discord inbound + the Familiar's reply
(`deliverReply`); deferred to a follow-up: web assistant-reply capture (streaming
seam) and observed/ambient Discord messages + voice writes.

**Temporality → storage tier.** `episodic` facts land at `daily` (standalone,
dated — the memory of a day, consolidates + decays). `standing` facts are
"generally true now", not a memory of a day: a standing fact about my human goes
on the **`ward` register** (`register` passthrough in `createMemoryFull` →
`significant`, recalled-when-relevant, never day-bucketed); a standing fact about
a specific person is a durable `significant` person-attached row. The extractor
tags temporality, so a fact already knows whether it's dated or standing before
it's stored.

**Shared graph rubric (`graph-vocab.js`, 0.7.63).** What earns a node/edge is defined
**once** and read by every surface that creates one: the entity-type vocabulary
(`person, place, organisation, pet, condition, project, thing`), the **no-abstractions**
rule (the single biggest driver of graph quality — keeps "stress"/"work-life balance"
from becoming nodes), and the edge rule (both endpoints concrete, never invented,
snake_case type). Both memorization prompts (`buildPrompt` / `buildSharedRoomPrompt`)
and the chat-path tools (`create_graph_node` / `create_graph_edge`) interpolate the same
constants, so a node made mid-chat is held to the same standard as one made during
memorization — closing a drift where the vocabulary differed across three surfaces and
the chat tools lacked the no-abstractions rule. The Python `graph_relate` /
`graph_node_create` docstrings carry the same list by hand (sync comment in both).

**Tiering — standalone `daily` facts (0.8.2):** extracted facts land at the
`daily` tier (the doc's baseline for conversation-derived memory), written with
`standalone: true` so each keeps **its own row** carrying its `category` /
`subjects` / `consent_pending` / `confidence` — instead of being mis-filed as
`significant`. In `memory.create` there are now three storage shapes:
`significant` (own row keyed `date_slug`, a rare deliberate milestone),
`standalone` (own row keyed by the **plain date** so consolidation's range
filter still rolls it up; a `slug` marks it so the journal bucket never absorbs
it), and the date-bucketed journal (`daily`/`weekly`/… with `slug` NULL, content
appended as bullets). Reserving `significant` for true milestones means these
facts now **consolidate** (`daily→weekly→…`), **decay**, and are caught by
exact-dup hygiene (which groups by `granularity,date_key,content` — significant's
unique `date_slug` had escaped it). After a weekly rollup, the consolidated daily
sources are **pruned** (snapshot first, recoverable) so the tier doesn't pile up;
`consent_pending` dailies are excluded from both the summary and the prune, so an
unreviewed fact is never baked into a permanent weekly note before the ward
approves it.

**Day-anchored fact dates + by-id addressing (0.7.61).** Because many standalone
facts share one plain `date_key`, that key **cannot** address a single fact —
`read_memory(granularity, date)` returns whichever row comes first. Two fixes:
- **The date now rides through.** `processJob` passes the day-scoped job's
  `topicId` (the segment's calendar date) as `createMemoryFull({ date })`, so a
  slice from an older conversation files under **its** day, not today. Without this
  every imported fact landed in today's bucket (the "159-into-today" bug).
- **By-id is the unique handle.** `memory.py` gained `read_memory_by_id`,
  `update_memory_by_id`, `delete_memory_by_id`, and `move_memory_date` (re-files a
  mis-dated fact — only the day moves; significant rows rebuild their `date_slug`).
  Exposed as MCP tools (`memory_read_by_id`, `memory_move_date`,
  `memory_update_by_id`, `memory_delete_by_id`), thalamus wrappers, the Familiar's
  `read_memory_by_id` / `move_memory_date` / `update_memory_by_id` /
  `delete_memory_by_id` tools (ids ride in on `recall` / `list_memories`), and the
  HTTP `/api/entity/memories/by-id/:id` surface (GET/PUT/DELETE + `…/move`). The
  Knowledge-editor memory panel now opens, edits, moves, and deletes by id — fixing
  the bug where every row opened the same entry.
- **The mass-overwrite guard (0.7.64, audit finding).** `granularity+date_key` is
  unique ONLY for the journal bucket (`slug NULL`) and significant rows (slug baked
  into the composite key) — **not** for standalone per-fact rows that share a plain
  date. So the by-date `update_memory` / `delete_memory` now scope to `slug IS NULL`
  when no slug is given: a no-slug update was previously an **un-scoped** `UPDATE …
  WHERE granularity=? AND date_key=?` that would rewrite **every** standalone fact
  on that date with the same content. By-date now only ever touches the journal
  bucket; per-fact rows are by-id only, and the Familiar's `update_memory` /
  `delete_memory` descriptions steer it to the `_by_id` variants for a single fact.

> **Tiering is one of two axes; don't conflate them.** `granularity`
> (`daily…significant`) is the rollup tier this section touches. A memory record
> *also* has a **`register`** field — `episodic | me | ward` — which is a
> **separate axis** (`phylactery-design.md:272`). The memorization pipeline only
> produces **`episodic`** facts; the `me`/`ward` registers hold *standing truths*
> about the Familiar (`me`) or the human (`ward`). They are reached two ways:
> by *graduation* (Pillar H proposes moving identity-file detail off the
> always-injected surface and the Familiar applies the proposal, created at
> `significant`), and **deliberately by the
> Familiar** via `save_memory`'s `register` choice (0.8.6 — a me/ward write is
> filed as a standalone `significant` fact on that register; the lighter sibling
> of `update_identity`). `me`/`ward` are **not** `granularity` values.
>
> **Legibility (0.8.6 / 0.7.48):** `memory.search`, `memory.list_memories`, and
> `memory.read_memory` all carry each record's `register`. Thalamus tags
> `me`/`ward` recalls (`a standing fact about my human · …`) so the *Familiar* can
> weight an identity-grade fact differently from a passing episodic moment, and
> the *Knowledge editor* badges them (`standing · self`/`ward`) in the memory
> browse list + detail so the **human** can see them too. Without this the
> register was invisible on both surfaces.

**Semantic dedup-merge (0.8.0):** `memory.create` (Phylactery) runs a KNN
similarity check before inserting a significant / standalone / consent-pending
memory. A near-identical paraphrase (sim ≥ 0.85) folds into the existing entry
(bumps `updated_at`, no new row); an additive near-dup (sim ≥ 0.78) appends the
new detail. A per-fact row only dedups against other per-fact rows
(`slug IS NOT NULL`), never into a journal bucket. Consent-safe: an unconsented
detail is never folded into an already-confirmed memory (it gets its own row).
The merge marker rides back through `memory_create` → `thalamus.createMemoryFull`
→ `memorization.js`, which skips re-queuing a merged dup for consent. This is
what stopped the "82 queued, only 5 new" duplicate pile-up.
`createMemoryFull` reports ok only when the reply says saved, merged or already
there (0.14.182). The MCP client doesn't throw on a refusal, it returns the error
as text, and that used to count as saved: `save_memory` told the Familiar "saved",
and the memorizer dropped the fact and closed the job. Now it's a failed job,
retried up to five times like any other.

**Pending-queue dedup (0.8.27):** the confirmed store's conservative bar leaves
the *review* queue noisier than it should be — a reworded restatement of a
not-yet-reviewed fact lands just under 0.78 and both survive as separate
pendings. So a `consent_pending` incoming fact now takes a distinct path
(`_dedup_merge_pending`, separate from the untouched confirmed-store logic):
a looser threshold (`_DEDUP_PENDING_MERGE_MIN = 0.70`) and **audience-agnostic**
matching (the same pending fact is a dup regardless of the room-tag it was
derived under; audience still gates where a memory *surfaces*). Two directions:
a pending near-dup of another *pending* fact folds together (one queue candidate,
not five paraphrases); a pending near-dup of an already-*confirmed* memory is
**dropped** as `already_known` — the ward already greenlit it, so re-asking is
suppressed — and the confirmed row is left byte-unchanged (unreviewed wording
never folds into a consented memory). The confirmed-store threshold that protects
long-term memory from conflating two real facts is never loosened.

**Ward standing consent (0.8.27):** the middle tier between "ask about every
fact" and flipping a whole category to permanent "Store freely". Per category,
the ward can open a time-boxed window ("trust his judgment for 6h/24h/7d/30d");
while it's open, an `'ask'` category's ward-self facts auto-confirm (stored, not
queued). Stored as an absolute epoch-ms expiry in `remember_standing.json`
(no timezone math — a machine value the server derives from the chosen preset,
never typed). Phylactery tools `remember_standing_get` / `remember_standing_set`
(`remember.py`, returns active-only grants) → thalamus `getStandingConsent` /
`setStandingConsent` → the gate in `memorization.resolveRememberGate`
(`wardStandingActive` promotes `'ask'`→`'true'`; never overrides `'false'`, never
touches villager-subject facts). Surfaced in the Ward · Remember settings panel;
when the pending queue reaches ≥4 items the Familiar's consent block reminds it
it can *offer* the ward standing consent (the grant is the ward's to make).

**Auto-graph (0.8.1):** the same extraction call also returns `relations` —
concrete edges between named entities (person/place/organisation/pet/condition/
thing; never abstractions). `parseRelations` normalises and within-job-dedups
them (never throws — enrichment, not load-bearing), then `processJob` routes each
via `thalamus.graphRelate` → Phylactery `graph_relate` (`graph.relate`), which
resolve-or-creates both endpoints by case-insensitive label and dedups the edge
by `from/to/lower(type)`. Fire-and-forget per edge (Promise.allSettled), gated on
`created > 0` so a fully gate-dropped session doesn't quietly rebuild the graph.
This rides the existing memorization LLM call (no new request) and fixes the
"Familiar almost never saves to the graph unless prompted" gap.

**Graph-node audience derivation (Pillar E, 0.7.x).** Each endpoint's audience is
derived **in code** before routing: `audience.deriveNodeAudience({ label,
registry })` matches the label to a known villager (by name/handle) and takes that
villager's representative Village category, else **`ward-private`** (fail-closed —
places, orgs, the ward, abstractions stay private until deliberately widened). The
edge takes the **narrower** of its two endpoints (`mostRestrictiveAudience`) so it
can't reveal a ward-private node in a wider room. These ride into `graph_relate`'s
`fromAudience`/`toAudience`/`edgeAudience` (and the Familiar's `create_graph_node`
derives the same way). Audience tags only **new** nodes — `resolve_or_create_node`
never re-tags an existing node, so a deliberate override isn't clobbered by ongoing
memorization. The deliberate-override surface is `graph_node_update`'s `audience`
(Familiar tool `update_graph_node`, or the Knowledge-editor node popover's audience
dropdown) — how the ward/Familiar widens a node to a circle or keeps it to just the
two of them. Graph gating is the structural `audience` column + the Phase-1 recall
filter; the `<!-- gate: -->` comments are an **identity-file** mechanism only and
were never used in graph descriptions.

**`remember` gate** (per villager, per category):
- `true` → store freely in Phylactery
- `false` → drop silently
- `ask` (or no `remember` map on the villager) → store immediately with
  `consent_pending=1` and record the ID in `tomes/.consent-pending.json`

When multiple villagers are subjects of a fact, the most restrictive
gate wins (`false > ask > true`). Default when no villager map exists:
`basics=true`, all others=`ask`.

**Standing mutual consent (0.8.3):** a villager record can carry
`standingConsent: { wardAgreed, villagerAgreed }`. When **both** are true
(`village.standingConsentActive`), `resolveRememberGate` clears that villager's
`ask` to `true` — no more per-fact consent prompts about them — but an explicit
`false` category still hard-blocks (a convenience toggle never overrides the
ward's veto). Set two ways: the Village-UI consent checkboxes, or the Familiar's
`village_upsert` tool (`mutualConsentToRemember`, ward-private only).

**Write-time audience derivation (Pillar C → Pillar E, 0.7.x).** Each per-fact row
is now stamped with the audience tag that gates its later recall — derived **in
code** by `audience.deriveMemoryAudience({ category, subjects, sessionTag,
registry })`, never asked of the extractor (a tag the LLM could forget is a tag
that could leak). The rule is **session-bounded by default, widen/tighten by
explicit consent**: with no per-subject preference a fact is capped at the room it
was made in (`audienceTag`), and a sensitive category (`health_info`,
`emotional_content`) is floored to `ward-private`. A subject villager may carry a
`disclosure` map (per remember-category → a Village category id, or
`ward-private`); an explicit entry **overrides** the default in either direction —
widening a ward-private fact out to a named circle, or tightening past the session
ceiling — and even overrides the sensitivity floor, because that is the data
subject's own stated consent. With multiple subjects the **narrowest** circle wins
(everyone named must be comfortable with the room). The ward sets `disclosure` in
the Village UI (a per-category dropdown beside the consent toggles); the Familiar
sets it in first person via `village_upsert`'s `disclosure` argument (circle names
resolved to ids, ward-private only for edits). The derived tag rides into
`createMemoryFull({ audience })`, where it becomes the `audience` column the Pillar
E recall gate filters on.

**Consent flow:** `thalamus.enrich()` reads `.consent-pending.json` cheaply
(no MCP round-trip) and injects a `[PENDING MEMORY CONSENT]` block when
non-empty. The Familiar calls `memory_confirm_consent(ids)` or
`memory_drop_pending(ids)` (both in `BUILTIN_TOOLS`); `pruneConsentPending(ids)`
then removes the handled IDs from the local file.

**Day-anchored coverage (Phase 1 of the day-anchoring keystone, 0.7.x).** Session
memorization is now tracked per **local calendar date**, not per session.
`day-segments.js` `segmentByDay(messages)` derives per-date slices from a session
log (Hybrid model — the live log stays one intact file; segmentation is logical,
at memorize time; a midnight-crossing session becomes two slices). `memorization
.enqueueSessionByDay()` enqueues one job per date-slice (`scope:'day'`,
`topicId:<date>`, `messageRange`), skipping slices the **coverage ledger** already
marks memorized. **Tail-only ingestion:** for a day that's only *partly*
memorized (a session that kept growing on the same date), `enqueueMemorization`
slices to the un-memorized tail via `day-segments.dayDelta(messages,
segmentMemorizedThrough(...))` and stamps `priorThrough` on the job — so the
earlier messages are never re-read, which is what stopped the consent queue
filling with duplicate / already-known facts re-minted from the same
conversation each run. A tail with < 2 readable messages waits rather than
spawning an empty job; the manual `force` re-memorize passes `fullSegment` to
deliberately re-read the whole day. On completion `processJob` calls
`memory-coverage.recordSegmentRun()` with the **cumulative** through-count
(`priorThrough + delta length`), so a tail-only run still advances coverage to
the full day (a day slice with zero kept facts is still *done* — it's recorded,
not retried; shared-room slices get a `'shared-room'` flag). The ledger
(`tomes/.memory-coverage.json`) stores only what's been memorized per
(date, session); `computeCoverage()` reads the logs live and derives per-date
status (`complete | partial | uncertain | empty`) by comparing the two — so the
active day reads `partial` the moment new messages land. Dates use server-local
time, stamped in the ledger. **Phase 3 (calendar UI):** the Knowledge editor's
**Coverage** tab renders a month calendar coloured by status (`computeCoverage()`
via `GET /api/memory-coverage`); clicking a day lists its sessions and offers
"Memorize this day" (`POST /api/memorize-day`, `collectDateSlices` → per-slice
enqueue, `force` to re-run done days). **Phase 2 (always-on sweep):**
`memory-sweep-loop.js` — a 10-min pass that enqueues the missing slices of every
*past* incomplete day (skips today, handled live; skips completed days). Only
enqueues into the memorization worker (no LLM call of its own); default-ON,
Settings "Memory coverage sweep" / `PROTO_FAMILIAR_MEMORY_SWEEP_DISABLED=1`.
**Phase 4 (foreign-log import):** `POST /api/import-logs` (preview → commit) +
`log-import.js` parsers place foreign logs by date (one imported session per
date) and enqueue them for immediate ingestion (confirm-gated in the Coverage-tab
import form). Parsers: Proto-Familiar JSON, SillyTavern `.jsonl` (`is_user`→role, ISO
`send_date`), OpenClaw `.jsonl` (event stream — `type:'message'` events, content
blocks), timestamped text. Undated logs are dated by an explicit `fallbackDate`
or one read from the filename (`dateFromFilename`); if neither exists the preview
asks for a date. *(see `docs/day-anchoring-build-spec.md`.)*

**Triggers** (all session-scope triggers route through `enqueueSessionByDay`;
topic-scope stays whole-range):
- Web: client calls `POST /api/memorize` on session end (fetch or sendBeacon),
  and the sidebar "Memorize now" button (`memorize-now-btn`) for on-demand.
  Always `audienceTag: 'ward-private'`.
- Discord: `discord-gateway.sessionForLocation()` enqueues the old session
  when idle rotation fires (session has been quiet ≥ `SESSION_IDLE_ROTATE_MS`).
  `audienceTag` comes from the stored session log.
- **Familiar self-trigger (0.8.4):** the `memorize_now` tool. When the Familiar
  judges the conversation holds things it must carry across instances — and a
  clean rollover may never happen (the human switches sessions / clears history)
  — it commits the session itself. The executor reads the session id from the
  tool context (`sessionInfo.sessionId`) and delegates to `memorizeSessionNow`
  (server.js, injected via `initCerebellumTools` to avoid the cerebellum↔
  memorization import cycle), which reads the clean on-disk log and enqueues the
  same pipeline. No new request beyond the chat turn it rides; degrades to a calm
  first-person line, never throws into the tool loop. (Single deliberate facts
  still go through `save_memory`; this commits the whole exchange.)

**Off-switch:** `PROTO_FAMILIAR_MEMORIZE_DISABLED=1` (the worker; `memorize_now`
just enqueues, so it honours the same switch — a disabled worker won't drain).

### Migration: entity-core → Phylactery (Pillar F)

One-time, snapshot-first, idempotent conversion run via:

```
npm run import-entity -- --from /path/to/entity-core [--yes]
```

`scripts/import-entity.js` resolves the source data directory (accepts
both an entity-core root with `src/` + `data/`, or a bare data dir with
`self/` / `memories/` / `graph.db`), confirms with the operator, then
invokes the Python migration module:

```
cd phylactery/ && uv run python -m phylactery.migrate_from_entity_core \
    --source <sourceDataDir>
```

`phylactery/src/phylactery/migrate_from_entity_core.py` phases:

- **Phase 0** — Snapshots Phylactery before any writes (recovery baseline via
  `snapshot.auto_snapshot`). Safe to run multiple times: already-migrated records
  (matched by `source_json.originalId`) are skipped.
- **Phase 1a** — Identity `.md` files from `self/`, `user/` (→ `'ward'` category),
  `relationship/`, `custom/` are inserted into `identity_files` with
  `audience='ward-private'`.
- **Phase 1b** — Memory `.md` files from all five tiers (`daily/weekly/monthly/
  yearly/significant/`) are inserted into `memories`, date-key preserved, with
  `audience='ward-private'`.
- **Phase 1c** — `graph.db` nodes and edges are inserted into `graph_nodes` /
  `graph_edges` with `audience='ward-private'`. Schema columns are probed
  gracefully; missing `graph.db` or unrecognised schema is skipped with a warning.
- **Phase 2** — Prints `type='person'` nodes for manual villager-match review.
  No auto-merge of person nodes ↔ villagers.

The `identity_files.category` rename (`'user'` → `'ward'`) is enforced at
migration time (Phase 1a) and by SQL migration `0003_pillar_f_ward_rename.sql`
for any pre-existing rows. After migration, entity-core is not started;
Phylactery is the sole canonical store.

### `outgoing-filter.js` — Pillar D outgoing gate

Post-response, pre-send semantic gate for non-ward-private rooms. Every room
path goes through **`gateRoomReply`** (0.14.110): the filter below, then my
human's keep-between-us list swapped for "[private]" (`redactProtected`,
outgoing-tripwire.js), which catches what was never stored as private. It runs
in the Discord reply path (`deliverReply`) and in BOTH non-stream `/api/chat`
paths: the tool loop and the raw path (a shared-room voice turn with tools off,
which had no filter at all before 0.14.110). The rewrite caller goes through
`callProviderChat` (RULE A; the raw fetch it replaced had no cap and read
`.content` raw). Warm reach-outs to villagers get the restricted search (a hit
isn't sent) and the list swap in `deliverVillagerReach`. Unlike a live reply,
a reach-out doesn't fail open: if the check can't run (village list unreadable,
or the search reports `failed`, which `search_restricted` and
`searchMemoryRestricted` now return beside `hit: false`), it's held and logged
as a failed delivery (`src/warmth/villager-reach-check.js`, 0.14.125). A streamed reply
would be on screen before the gate could look, so **a room with someone else
in it never streams (0.14.122)**: the page asks for a whole reply whenever
`sessionIsSharedRoom()`, and `/api/chat` answers a stream request in such a room
with 409 `_streamRefused` (`uncheckedStreamRefusal`), a page from before that
told to reload instead of handed an unchecked stream.

**Flow:**
1. If `audienceTag === 'ward-private'`, return immediately — no check needed.
2. Call `memory_search_restricted(query, roomAudience)` via Phylactery, which
   searches for ward-private memories semantically close to the draft text.
3. If similarity score ≥ `FILTER_THRESHOLD` (0.70), send a rejection nudge
   (second-person prompt per build-spec §3 — the one sanctioned exception to
   the first-person convention) and retry `callUpstream`.
4. After `FILTER_RETRY_BUDGET` (3) retries without a clean draft, emit
   `FILTER_SAFE_REFUSAL`: "I can't share that here — something in what I was
   about to say isn't cleared for this room. If you need that information,
   ask me somewhere private."

**Failure mode:** any error in `searchMemoryRestricted` returns `{hit: false}`,
so the filter always fails open — a Phylactery outage never blocks a reply.

**Parameters signed off by the human (build-spec §7):**
threshold=0.70, retry budget=3, safe-refusal text as above.

### Pillar E — audience-gated recall (`audience.js` + Phylactery)

`fetchEligibility` decides *whether* the memory/graph fetch runs for a room;
**the recall gate decides *what comes back*.** **Graph follows the memory grant**
(0.7.66): the graph is relational memory, so `doGraph = doMemory` (a room with
`memories: true | 'shared'` also fetches the graph), and the per-node `audiences`
filter below scopes it node-by-node. This replaced a gate on a `graph` grant that
**no Village category ever granted** — graph enrichment was therefore silently OFF
in *every* non-ward session (memory still worked, so the symptom was "graph stopped
enriching but memory didn't"). The per-node tags now do the real privacy gating, so
the coarse grant was both unsatisfiable and redundant. `audience.js` `visibleAudiences
(sessionAudience, registry)` computes the SET of audience tags a room may see by
circle **MEMBERSHIP**, not a scalar trust score (audit 2026-07: the score model
let two circles with equal `permissionScore`, e.g. "Family" and "Work", see each
other's records — trust is not a total order). The set is the INTERSECTION of
every participant's membership set (`categoryIds ∪ {strangers}`, unknown → just
`strangers`), intersected with the location's set (`{assignedCategory, strangers}`
assigned, `{strangers}` unassigned) — a record tagged circle X surfaces iff
**everyone present is a member of X**. `strangers` is always in the intersection
(everyone is a stranger), so strangers-tagged records stay visible everywhere
gated; `ward-private` is never a category → never in the set; a deleted/unknown
category id is in no membership set → excluded (fail-closed). `audienceTagFor`
tags a room with the most-trusted circle everyone SHARES (permissionScore's only
surviving role: ranking the shared circles), so a memory written in a room
round-trips (its tag is in that room's set by construction).
`server.js`/`discord-gateway.js` compute
this set (with the grants, tag and topics, all from one `audience.js roomGate`
call) and pass it into `enrich({ audiences })`, which forwards it to
`memory_search` / `graph_node_search` / `graph_subgraph`. Phylactery's
`audience_in_sql(audiences)` turns it into `audience IN (…)` (None → `1=1` for a
ward room; `[]` → `0=1`); `memory.search`, `graph.search_nodes`, and
`graph.get_subgraph` (all three fetches, incl. the subgraph endpoint backfill)
filter through it. Fail-closed: a record tagged with a deleted/unknown category
is absent from the set → excluded; a registry-read failure leaves
`audiences=null` only on the ward path. In the web chat with someone marked
present, a registry read (or audience) that fails makes the room one with a
stranger in it (`roomGateOrStranger` → `strangerRoomGate`: nothing granted, tag
`strangers`, outgoing check on), never my human's own room (0.14.124; it used to
fall back to ward-private). A Discord turn can't route without the registry, so
it doesn't reply at all. Every room someone else can read carries
`othersPresentLine` (outgoing-tripwire.js): the Discord presence block for guild
rooms and villager DMs, a line beside the `[Now]` anchor in the web chat.

**The leak this closed (0.7.x):** the room tag was never passed, so recall
defaulted to `ward-private` → `1=1` → ward-private memories/graph surfaced in the
Familiar's *context* in trusted shared rooms. (The old `audience_filter_sql` also
kept `ward-private` in the non-ward `IN`-list — a second leak — left for the dedup
path; recall now routes through `audience_in_sql`, which doesn't.) The outgoing
filter (Pillar D) remains the send-side backstop; together they are the two gates
the design intended. See `docs/audience-gating-build-spec.md`.

**Content-tag layer (content-gating Phase 4, 0.9.23).** The `audiences` set above
is the *coarse* floor (ward-private + provenance ceiling); a *fine* per-topic
gate now composes on top of it for MEMORIES. Each memory carries a `content_tag`
(`topic:level`, e.g. `medical:sensitive` — Phase 3); each Village tier grants a
per-topic level map (`grants.topics`, Phase 2). `audience.js`
`topicGrantsForRoom(effectiveGrants, roomTag)` — the companion to
`visibleAudiences`, derived together at every seam so the two halves can't drift —
returns the room's most-permissive-per-topic map (`null` for a ward room, `{}`
fail-closed for a villager room with no topics). It rides `enrich({ topicGrants })`
→ `memory_search`, and the standalone `searchMemory`/`memByTimerange` wrappers
(threaded from the Discord tool ctx via `cerebellum.discordReadTopicGrants`, the
fail-closed companion to `discordReadAudiences`). Phylactery's `memory.search` /
`memory.by_timerange` take `topic_grants` and post-filter each row through
`content_gate.memory_visible_to_grants` (the Python mirror of `content-tags.js`),
overfetching so the drop still fills the limit. **Visible ⟺ clears the coarse
floor AND the content gate.** Fail-closed: no tag → `general:sensitive`; unknown
topic / absent grant → hidden. Graph nodes/edges keep the coarse `audiences` gate
only (no `content_tag`). Ward-context recall (pondering, tome-graduation dedup,
the ward's own endpoints) omits `topic_grants` → ward sees all, unchanged. See
`docs/content-gating-build-spec.md` §Phase 4.

### Pillar H — lifecycle: consolidation scheduler, hygiene, graduation, backup

**Consolidation scheduler** (`scheduler.py`) — Phylactery's own internal
background worker (daemon thread, 5-min wake cadence, **volume-gated** so an
idle Familiar burns no LLM calls). Each pass runs, independently guarded:
hygiene → tier consolidation → graduation audit. Off-switch
`PROTO_FAMILIAR_CONSOLIDATE_DISABLED=1`; started from `server.py:main()`,
forced on demand via the `lifecycle_pass` tool / `POST /api/entity/lifecycle`.

**Cheap-code hygiene** (`consolidate.run_hygiene`) — pure SQL, folded into the
pass (not a separate loop): dedup exact-duplicate narrative records (keep
oldest), merge graph nodes sharing a non-empty `(label, villagerId)` (re-point
edges, drop losers). Same label with **different** identities is never
auto-merged — it's reported as ambiguous for the ward to resolve. Snapshots
before any change.

**Tier consolidation** (`consolidate.consolidate_to_weekly/monthly/yearly`) — LLM
rolls a period's lower-tier entries into one higher-tier summary (`daily→weekly→
monthly→yearly`). After a successful **weekly** rollup the consolidated daily
sources are pruned (`_prune_consolidated`, snapshot first) so the daily tier
doesn't accumulate. `consent_pending` dailies are held out of both the summary and
the prune — an unreviewed fact is never folded into a permanent rollup before the
ward approves it.

**Backlog sweep (0.8.89).** `run_consolidation` sweeps **every** past period that
still holds un-consolidated entries (oldest-first), not just the single most-recent
one. Enumerators `_distinct_past_weeks/months/years` find each past week/month/year
with ≥2 source rows; the current (still-accumulating) period is always excluded.
This closed a silent gap: consolidation previously targeted only *last* week/month/
year (`reference_date` default `today − 7d` etc.), so a **bulk import of months-old
daily notes never fell inside that window and sat at `daily` forever**, surfacing
stale months-old entries in recall (the reported symptom). Weekly stays idempotent
via its daily-prune; monthly/yearly don't prune their sources, so their enumerators
skip a period that already has a higher-tier row (`_existing_date_keys`) to avoid
re-appending every pass. The weekly range query is date-range based
(`_get_entries_in_range`), so a week straddling a month boundary (Mon Mar 30 … Sun
Apr 5) still collects all seven days. Each period is guarded independently — one bad
period never aborts the sweep. Existing installs catch up automatically on the next
scheduled pass (≤6 h); `POST /api/entity/lifecycle {force:true}` triggers it now.

**Fold-on-re-consolidate (0.11.50).** Ingesting a *past* session mints a
past-dated `daily` into a span the ladder had already rolled up (and whose original
dailies were pruned). Two failures used to follow: a single late daily never
re-qualified (the ≥2 floor) → it sat orphaned at `daily` forever; and ≥2 late
dailies regenerated the weekly from **only the newcomers** and *replaced* the row
→ the original week's summary was clobbered. Fixed by folding, not replacing:
`consolidate_to_weekly` feeds the existing weekly summary back into the LLM as the
prior summary (`_consolidation_prompt`'s fold branch) so nothing it held is lost,
and `_distinct_past_weeks` re-qualifies a week off even **one** new daily when a
rollup already exists. Monthly/yearly never prune their sources, so they regenerate
completely (no fold needed); they instead re-roll a period when a source is newer
than the rollup — `_distinct_past_periods` compares each source's
`max(updated_at, created_at)` against the rollup's `updated_at` (`_rollup_updated_at`).
This terminates: a re-roll bumps the rollup's `updated_at` above all its sources, so
the next pass sees nothing newer. Weekly still prunes the folded newcomers, so it
never re-enumerates the same week.

**Recall tracking** (`memory.search` → `_touch_recall`) — pure observability:
bumps `recall_count` + `last_recalled_at` for everything surfaced.

**Retrieval-decay** (`_decay_weight`) — `score = similarity × 0.5^(days_since_recall/180)`.
careWeight:high records floor at 0.5; never-recalled records get weight=1.0. Down-rank only
(never a filter cutoff). Applied before the `max_results` slice so decay can reorder across
similarity bands. Re-sort on every search ensures stale records don't crowd out fresh ones.

**Graduation audit** (`graduation.py`) — keeps the always-injected
`identity`/`ward` surface lean by filing no-longer-front-of-mind detail into
RAG-recalled `me`/`ward` register records. Nothing is deleted; graduated
records can be pulled back. The **eligibility rule is human-signed** and lives
in one pure function, `is_graduation_eligible(record, now)`:

```
candidate  = NOT careWeight:high
             AND on-surface > DWELL_DAYS (30)
             AND last recalled > RECALL_RECENCY_DAYS (30, or never)
             AND last confirmed > CONFIRM_RECENCY_DAYS (30)
NEVER eligible (pinned): careWeight:high
             OR category ∈ {health_info, crisis, support-map}
             OR content matches care-critical patterns (allergies, meds,
                doses, crisis triggers, support contacts, care guidance)
             OR confirmed within the window
```

The bias is toward KEEPING — false positives are cheap, filing away a
safety-relevant fact is not. **Since 0.14.78 the pass only proposes**
(docs/identity-lean-build-spec.md, "the cleanup only proposes"): the
consolidation LLM call reviews each eligible file once per change
(`identity_files.last_reviewed_at`) and returns proposals; code keeps one only
when its passage is in the file exactly once, stores the file's own text, and
decides the care weight. Proposals land in `cleanup_proposals` (open → applied /
dismissed / stale). Nothing in identity or memory changes until the Familiar
applies one (`apply_cleanup_proposal` → `identity_cleanup_apply`: save the
standing fact, then cut exactly that passage, after a snapshot) or dismisses it
(never proposed again). thalamus injects the open ones as a bounded
`[Cleanup proposals for my identity …]` block (`src/memory/cleanup-proposals.js`,
TTL-cached, ward-private turns only) whose tools travel with it in the `acks`
module; the ward reads them, decided ones included, under "Identity cleanup
suggestions" (`GET /api/identity-cleanup-proposals`). Older graduations still in
`graduation_log` surface as a `[GRADUATION NOTICE]` block (ward-private turns
only, non-blocking), settled by `acknowledge_graduation`; the pass no longer
writes new ones. Tested in `phylactery/tests/test_graduation.py`,
`test_graduation_failure.py`, `test_identity_lean.py` and
`tests/cleanup-proposals.test.mjs`.

**Canary stamps (0.14.79)** — exact lines the Familiar keeps in its identity
files to tell its identity loaded whole. It registers them itself
(`add_identity_canary` → Phylactery `identity_canaries`; `list_identity_canaries`,
`retire_identity_canary`, all in the `maintenance` module, surfaced by the
`[Canary check` block or canary/stamp talk). `enrich()` checks every registered
stamp each turn against its file and the static block it is about to send
(`checkCanaries`, room-aware via the same identityBasic grant and gate-marker
stripping the identity assembly uses), renders `[Canary check …]` only when one
is broken, and logs state changes to `logs/identity-canary-events.jsonl`. Every
identity edit tool (`update_identity`, `rewrite_identity_section`,
`remove_from_identity`, `delete_identity_section`, `apply_cleanup_proposal`)
re-checks the stamps in the file it just changed and adds a warning when one
broke. **Since 0.14.112 every identity edit answers in full** (what it did,
where, the file's new size; `src/memory/identity-results.js`) ending
"read_identity_file shows it now", and **`read_identity_file`** (core, refused
when `ctx.wardPrivate === false`) → `readIdentityFile` → Phylactery
`identity_read_file` returns a file as it is now, with an outline whose
repeated headings are numbered. Phylactery's one heading parser (`_sections`,
real headings only: `^#{1,6}\s`, a section runs to the next heading of any
level) backs rewrite, delete and the outline: a repeated heading needs
`occurrence`, a rewrite whose body carries another section's heading is
refused (`includes_heading`), and `identity_append` returns
`{ok, chars, under, created}` (a failed append used to read as success). Detection only — nothing blocks
an edit. Out of reach: anything that happens after the request leaves the app
(provider-side context trimming); the Familiar's own reading of its stamps
covers that.

**Retired limits (0.14.117, `src/self/retired-limits.js`).** `RETIRED_LIMITS`
lists limits the app has fixed that a Familiar may keep a self-made rule about
(id, version, one plain line). `enrich()` adds the ones not yet told as one
`[App note (just this once): …]` to the dynamic block, on a live turn in the
ward's own room only (`liveTurn && !staticOnly && !gated`), and marks them told
in `tomes/.retired-limits-seen.json`. A fresh install (no session log older than
a day) starts with every entry marked told. Under `node --test` the store is a
temp file. The app never edits the Familiar's rules; letting one go is the
Familiar's call. A fix that retires such a limit adds its entry in the same
commit.

The sibling `[Opened for sharing]` line (ward-disclosure Phase B) covers the
content-gating re-tag pass: when `content-regate.js` opens one of the ward's own
formerly-private facts to be governed by content rules, nothing opens behind the
ward's back.
- **What gets opened (0.14.183, ward decision).** The Familiar reads each note
  whole (it used to get the first 500 characters, so summaries were opened on
  their opening lines). Weekly, monthly and yearly summaries and day journals are
  never offered: no one topic fits them. For every note it says what the note
  tells about somebody else, and `src/village/others-business.js` decides from
  that: a name alone locks nothing; Memory consent "Never" for that kind, or
  Disclosure set to ward-private, keeps the note; a circle picked in Disclosure
  gets exactly that circle; with neither, somebody's own business (or no clear
  answer) stays private. No Village or no readable answer: nothing is judged, the
  next tick tries again.
- **Once is once.** The store leaves out what's judged before it applies the
  limit (filtering afterwards got the pass stuck on the newest 40). What the ward
  sets private by hand (Keep private, the audience picker, `keep_memory_private`)
  counts as judged, so the pass can't reopen it.
- **The ward's side:** Knowledge → Opened for sharing (0.14.138). It shows the
  list, sensitive topics first, with "Keep private" (`keepFactPrivate`, back to
  ward-private) and "Fine" (`markDisclosuresFine`, settled, stays open), served by
  `GET /api/disclosures`, `POST /api/disclosures/fine {ids}` and
  `POST /api/disclosures/:id/keep-private`.
- **The Familiar's side:** one line on ward-private turns (`takeDisclosureLine`):
  the count, how many are sensitive, and by name whatever opened since its last
  live turn with the ward (`tomes/.disclosure-seen.json`; only a live turn moves
  that mark).
- **Its tools:** `list_opened_facts` shows the whole list with ids, held off in
  a shared room. `acknowledge_disclosure` and `keep_memory_private` use the same
  functions as the screen.
- **Why it changed:** until 0.14.138 thalamus listed every opened fact on every
  ward turn, as a to-do the Familiar was also told never to lead with. It never
  settled, and reached 87 entries (about 5k tokens a turn). Ward and Familiar
  decision, 2026-12-05.

**Encrypted backup/restore** (`backup.py`) — "back up / restore my Familiar":
`VACUUM INTO` a consistent copy, encrypt with a key derived from the ward's
passphrase (PBKDF2-HMAC-SHA256 → Fernet/AES), write a single `.phylactery`
file. Restore decrypts, sanity-checks it's a real Phylactery DB, swaps it over
the live DB, and `thalamus.restoreBackup` reconnects the MCP child. The
passphrase is never stored — a lost passphrase means an unrecoverable backup,
which the UI states plainly. Surfaced in the Knowledge editor → Snapshots tab
and via `POST /api/entity/backup/{export,restore}`. **This covers Phylactery
ONLY** — not tomes, Unruh, or settings; that gap is exactly what let the
pondering data-loss happen with a "backup" in hand.

**Holistic backup** (`src/backup/holistic-backup.js`, 2026-09) — the WHOLE
Familiar in one importable file, the structural answer to that gap. `createHolisticBackup`
gathers clean `VACUUM INTO` snapshots of **both** dbs (new `db_snapshot` MCP
tools on Phylactery AND Unruh → `snapshotPhylacteryDb`/`snapshotUnruhDb` in
thalamus) plus `tomes/` and `settings.json` (connections + chosen voice),
optionally `media/` and `logs/` (opt-in, bulky), into a staging tree with a
`manifest.json`, gzip-tars it, and AES-256-GCM encrypts the tar under a
scrypt-derived key from the ward's passphrase (container: `PFBKP1\n` magic +
version + salt + iv + authTag + ciphertext; GCM detects a wrong passphrase or a
tampered file). Voice MODEL files are excluded (re-downloadable; the backup keeps
the *choice*). `POST /api/backup/export` builds to a temp file and streams the
`.pfbackup` download; UI is the "Full backup" card. `encryptBundle`/`decryptBundle`
are the pure crypto seam.
**Stage 2 (import/restore) — the dangerous half, overwrites a live install.**
`extractBackup(file, passphrase)` decrypts + untars + validates the manifest
BEFORE anything live is touched (a wrong passphrase / tamper / bad manifest
aborts clean). `layDownFileStores({rootDir, stagingDir})` copies `tomes/` /
`settings.json` / opt-in `media,logs` into place, renaming each current one aside
as `<name>.pre-restore-<ts>` (so the file-swap is itself reversible); it never
touches the dbs. The dbs swap via new `db_restore_plain` MCP tools on Phylactery
AND Unruh (sanity-check the snapshot carries the service's signature table —
`memories` / `nodes` — then unlink live db+wal+shm and copy in), with
`restorePhylacteryDb`/`restoreUnruhDb` in thalamus reconnecting each child
(both go through the shared `mcp-reconnector.js` factory — one in-flight mutex
per peer, so two rapid reconnects, e.g. a db restore racing a settings PUT,
can't both respawn and orphan a child). `POST /api/backup/import`
(raw octet-stream + `X-Backup-Passphrase` header) orchestrates the safety spine:
**validate → make a pre-restore safety backup of the CURRENT state to `.pf-backups/`
(same passphrase; abort if it fails) → lay down files → swap dbs**, per-db results
returned. A restart is recommended after (boot-time reads re-read settings). The
UI's "Restore from a full backup" row confirms before running and surfaces the
pre-restore backup path.

### `public/graph-map.js` — shared graph-map engine

`createGraphMap(config)` is one reusable canvas engine behind **both**
map views — the Phylactery knowledge graph and the Unruh schedule's
consequence graph — because both stores hold genuinely graph-shaped
data. It owns everything generic: the Fruchterman-Reingold force layout,
the dots-and-quadratic-curve rendering, hit-testing (point-to-Bézier),
the deterministic 24-hue palette + legend, the tooltip, and the viewport
(`world = (screen − tx) / zoom`). Interaction is unified through Pointer
events: **wheel** zooms, **one finger / drag** pans, **two-finger pinch**
zooms, and the **＋ / − / Fit** buttons zoom around centre — the
touchpad-friendly path for users who can't scroll-to-zoom.

What stays with each host is the *domain* layer: data fetch, node/edge
shapes, and the editor popover. Hosts normalise their edges to
`{ id, fromId, toId, type, weight? }` before `setData`; the knowledge
graph passes `weight` (edges fade by strength), the schedule passes none
(edges hue by `kind`). This extraction replaced ~520 lines of inline
`keGraph*` code that the schedule map would otherwise have had to
copy-paste (CLAUDE.md — no copy-paste of substantial logic). The engine
emits `onNodeClick` / `onBackgroundClick`; each host wires its own
popover to those.

### `public/app.js` — frontend (one file)

- **State + persistence** as before.
- **Tool rendering only** (since 0.4.0-alpha) — the registry and the
  executors live server-side in cerebellum.js. The app sends
  `runToolLoop: true` + custom tools + session metadata, renders the
  `_toolRound` / `_toolRounds` records as collapsible blocks, and
  persists the same assistant-tool_calls / tool message shapes in
  history as before, so old sessions render identically.
- **buildApiMessages** — assembles the request. Sends an explicit
  `userMessage` field (avoids the "post-history prompt shadows the
  actual user input" bug); post-history prompt is `role: 'system'`
  not `'user'`. One /api/chat request per user message — the server
  runs all tool rounds inside it.
- **Icons are vendored Material Symbols (0.8.102)** — `public/icons.js` holds inline SVG path data (Apache-2.0, fully offline; no Google Fonts request). Static markup declares `data-ms-icon="name"`; generated templates call `msIcon(name)`. Trusted contacts moved from their own sidebar section into the **Village modal** (a "Trusted contacts" tab — they're people), and the ward's own push webhook into the **Discord** section (it's a notification channel); the sidebar nav's `keywords` keep settings search finding both at their new homes.
- **Settings sidebar (master-detail, 0.8.101)** — the sidebar shows a
  searchable grouped MENU of sections (config: `SIDEBAR_NAV` in app.js);
  opening one shows that section alone with a back header. Section
  markup/ids are untouched — visibility-only orchestration — so field
  bindings are stable. Search deep-matches each section's rendered text
  ("webhook" finds Trusted contacts). The Advanced group (Tools,
  Diagnostics) stays hidden until "Show advanced settings" — the
  first-run essentials mode, persisted as the synced `uiShowAdvanced`
  setting. Last-open section is restored per device via localStorage
  (never stealing focus from the chat input at load).
- **Temporal editor modal** — six tabs (Interests / Threat /
  Ponderings / Schedule / Routine / Handoff), each with CRUD where
  applicable. **Time handling is local-naive end to end (0.8.100):** the
  browser IS the ward's clock, so the editor sends plain local wall-clock
  strings (`YYYY-MM-DDTHH:MM:SS`, no offset) for creates, edits, AND the
  windowed-read `from`/`to` bounds — matching Unruh's local-naive storage
  with no conversion anywhere. (It previously converted to UTC `Z` strings
  and relied on the server-side `to_local_naive` seam to convert straight
  back, which silently shifted times whenever `wardTimeZone` wasn't set —
  the Berlin-bug class. Do not reintroduce `toISOString()` on any schedule
  write or query-bound path; `teNaiveFromDate`/`teLocalTimeToday`/
  `teDatetimeLocalToNaive` in `app.js` are the helpers.) The Routine tab
  hits `/api/temporal/phases` so phases on past dates surface (they
  recur). The Schedule tab has a **view toggle** (List / Calendar / Map):
  - **List** — the existing linear schedule view with windowed
    look-ahead (default 48h, configurable).
  - **Calendar** — month-grid view, Monday-start, 6×7 cells.
    Clicking a day opens the create form pre-filled to that date.
    Recurring nodes expand server-side so occurrences render on
    their actual dates; phases stay in the Routine tab to avoid
    cluttering daily-recurring rows. Iconography: recurring
    occurrences prefix with ↻, resolved ones strike through.
  - **Map** — the schedule's **consequence graph** on the shared
    force-directed canvas (see *Graph-map engine* below): nodes are
    events/tasks/phases/states (resolved ones faded), edges are the
    `causes`/`requires`/`depends_on`/`blocks`/`during`/`carries_forward`
    links between them, hued by kind. Clicking a node opens a popover
    that lists its links (✕ to remove) and a "+ connect" form
    (target node + kind) — the user-facing half of edge authoring,
    posting to `/api/temporal/schedule/edge`. This is the home of the
    graph Unruh was always shaped to hold; the Familiar authors the
    same edges from its side via the `schedule_link` tool. **The planned
    consequence-over-time model on top of these edges (valence / two
    futures / certainty / window-position learning) is specced in
    [`consequence-graph-build-spec.md`](consequence-graph-build-spec.md).**
- **Local-time helpers** for the time pickers: convert between
  `<input type="time">` + `<input type="datetime-local">` and the ISO
  timestamps Unruh stores (**local-naive**, no offset — see
  `docs/unruh-design.md` "Time model") via real local-time semantics, not
  string-slicing. (A picker value that still serialises with an offset is
  normalised to local server-side by `db.to_local_naive`, so the round-trip
  is correct either way.)
- **Outbox delivery polling** — `startOutboxPolling()` polls
  `/api/outbox` every 30s; reminder / triage / outbound_alert items
  are injected as ordinary assistant chat messages in the active
  session (with `proactive: true` + `outboxKind` flags persisted on
  the message). Auto-acked after injection. Per-poll cap of 5 items
  so an upgrade-day backlog doesn't dump a wall of historical
  messages all at once.
  - **Design note (future):** The `#outbox-banners` div is still in
    `index.html` as an inert host. If pondering activity or the
    Familiar's in-progress thinking is ever made visible, the banner
    surface is the right place for it — ephemeral, non-intrusive,
    doesn't pollute the chat log. Reminders and triage stay as chat
    messages; pondering/thinking visibility would use banners.
- **Trusted contacts** UI for M12c (picked from the Village, or a Discord webhook).
- **Topic system** — gutter bars, "▷ Topic start" / "■ Topic end"
  buttons per-message, summarizer modal.
- **Tome engine** unchanged from the original SillyTavern-compatible
  implementation.

### Pillar I — Knowledge-manager repoint + new-field surfacing

All `/api/entity/*` HTTP routes now delegate entirely to Phylactery via thalamus.js wrappers
(entity-core is retired). New fields surfaced in the KE:

- **`audience` + `careWeight` on memory records** — shown in the detail view with editable
  dropdowns; `PUT /api/entity/memories/by-id/:id` accepts `audience` and `careWeight`
  and forwards them to `memory_update_by_id` → `memory.py` `update_memory_by_id()`. The
  audience dropdown lists the real Village circles (ward-private + each category, via the
  shared `keAudienceOptionsHTML` helper used by the graph-node editor too) — the same model
  the recall gate filters on, not the old stale `ward-private`/`all` pair.
- **Audience badges** in the memory list rows for non-ward-private records; careWeight badges
  for `high`/`low` entries.
- **Ward · Remember settings** — persistent consent-policy map
  (`basics / emotional_content / health_info / relationships / whereabouts → true/false/ask`).
  Stored in `phylactery/data/remember_map.json`. Surfaced via:
  - Phylactery MCP tools `remember_map_get` / `remember_map_set` (`remember.py`)
  - thalamus.js helpers `getRememberMap()` / `setRememberMap()`
  - HTTP routes `GET /api/entity/ward/remember`, `PUT /api/entity/ward/remember`
  - KE Identity pane: "Remember settings" row always visible under the `ward` category header
  - **Standing consent (0.8.27):** the time-boxed middle tier — per `'ask'` category,
    a window ("trust his judgment for 6h/24h/7d/30d") that auto-confirms ward-self facts
    while open. Absolute epoch-ms expiry in `remember_standing.json`; tools
    `remember_standing_get` / `remember_standing_set`, thalamus `getStandingConsent()` /
    `setStandingConsent()`, `PUT /api/entity/ward/remember/standing` (server derives the
    expiry from the preset — no typed timestamp), gated in `resolveRememberGate`
    (`wardStandingActive`; only promotes `'ask'`→`'true'`, never overrides `'false'`).
  - **Wired into the memorization gate** (`memorization.js`): the Village registry's
    per-villager `remember` map covers facts about *other* people; the ward is not a
    villager, so facts about my human themselves (no matched villager subject) are gated
    by this ward map. Without it, the human's own `health_info`/`emotional_content` facts
    bypassed the gate entirely. The gate decision lives in two pure, tested exports —
    `gateForCategory(category, map)` and `resolveRememberGate(category, subjectVillagers, wardMap)`
    (`remember-gate.test.mjs`). Defaults (human-signed): `basics=true`, all sensitive
    categories `ask` — surfaced for confirmation, never silently dropped. Degrades to those
    defaults if Phylactery is unreachable.
- **Settings field rename**: `entityCoreConnectionId` → `phylacteryConnectionId` (legacy name
  still accepted as fallback in `loadPhylacteryEnv()` and `phylacteryCredsSnapshot()`).
- **Prompt Inspector labels**: "Entity-Core (static/dynamic)" → "Phylactery (static/dynamic)".
- **Deno/entity-core retirement**: `start.sh`, `start.bat`, `Proto-Familiar.command` no longer
  prime `~/.deno/bin` on PATH; comments updated to reflect Phylactery+Unruh as the only MCP children.

## Data flow — single chat request

```
User types message
       │
       ▼
buildApiMessages(userInput, userTimestamp)
   ├── activateTomeEntries()    ← keyword scan across all enabled Tomes
   ├── applyNameVars()           ← {{user}} / {{char}} / {{elapsedTime}}
   ├── pushes role:'user' content: userInput
   └── pushes role:'system' content: postHistoryPrompt   (was 'user' — fixed)
       │
       ▼
POST /api/chat  { messages, userMessage: userInput, … }
       │                                  ↑ explicit field — server uses this for
       │                                    detection + RAG query, not "last role:'user'"
       ▼  server.js
recordUserActivity()                     (fire-and-forget)
scoreThreatMessage(userMessage)          ← crisis-classifier.js (regex floor + ML)
   │  regex level (crisis-signals.js)  combined with  ML distress p (models/crisis-classifier.json)
   │  tier-asymmetric: raise-only for severe/high, classifier-alone capped ≤ HIGH, mild/moderate softenable
   if level ≠ 0 → recordThreat(level, signals)   ← threat-tracker.js (logged: "[threat] scored ±N")
       │
       ▼
thalamus.enrich(userMessage, { liveTurn: true })
   ├── identity_get_all     ──►  Phylactery (MCP)         → static block
   ├── memory_search        ──►  Phylactery (MCP)         ┐
   ├── graph_node_search    ──►  Phylactery (MCP)         │
   ├── temporal_context     ──►  Unruh (MCP)              │ dynamic block:
   │     ├── current phase                                │  - RAG memory matches
   │     ├── full routine (live phases, date-independent) │  - graph excerpt
   │     ├── schedule window (events/tasks/reminders)     │  - "Today's rhythm"
   │     ├── interests (standing + live with weights)     │  - schedule sections
   │     └── handoff (session-end note)                   │  - interests
   ├── getRecentPonderings() ──► local tome read          │  - [CARE CHECK]
   └── getThreat()           ──► local file read          ┘  - [Temporal Context]
       │
       │  injection-guard.js is NOT applied to Phylactery / Unruh content —
       │  those are trusted first-party systems. The guard runs at the
       │  genuinely external ingestion points (wired 0.8.57, after the audit
       │  found this paragraph's "when those are built" step had been skipped
       │  when they WERE built): web text in websearch.js and non-ward
       │  Discord text in discord-gateway.js inboundContent(). It sits on the
       │  inbound boundary of each adapter, never on the recall path of own
       │  memory, never on the ward's own words, never on outbound delivery.
       │
       ▼
Prompt assembly (see "Prompt assembly" below)
       │
       ▼
fetch(providerURL, enrichedPayload)
       │
       ▼  SSE stream or JSON
Tool calls?  (server-side loop since 0.4.0-alpha)
   ├── YES → cerebellum.executeToolCall() per call → append results →
   │         re-call provider (up to 5 rounds, all inside the one
   │         /api/chat request; the [Now] time anchor is re-appended
   │         as the LAST message every round, with a names-only roster of
   │         this round's tools under it: `anchorWithToolRoster`, 0.14.74,
   │         off-switch PROTO_FAMILIAR_TOOL_ROSTER_DISABLED=1; and, from
   │         0.14.76, `lastTurnRecord`: what my previous turn actually ran,
   │         from the stored record). Past turns reach the model through
   │         `collapseToolTurns(…, { records: true })`: calls and results are
   │         dropped, but each turn that really ran tools keeps one
   │         app-written system record after it. Each round is streamed
   │         to the client as a `_toolRound` SSE event (or returned as
   │         the `_toolRounds` array when non-streaming) so the chat
   │         renders the collapsible tool blocks without executing
   │         anything.
   └── NO  → render assistant message → save to localStorage + server
```

**The turn record (0.14.106, `src/sessions/turn-record.js`).** A live turn
sends a `turn` envelope (`sessionId`, `turnId`, my human's message with its
id, the reply's id, optional `prevTurnId`/`retry`). `/api/chat` opens the
turn with `openTurn` and a recorder writes it into the session log as it goes,
add-or-replace by id (`session-log.js appendSessionMessages`, same per-session
lock as `writeSessionLog`):
- my human's message before the model call, once the room is known (a voice
  call's log takes the room's audience tag; a web chat log takes none). A message
  sent with someone else present is stored with `audienceTag` (the room at that
  moment, C2, 0.14.122): people come and go mid-chat, so the room is per message.
  It is server-owned (`SERVER_OWNED_MESSAGE_FIELDS`): the page's own saves never
  carry it, and `mergeMessages` / `appendSessionMessages` keep the stored value.
  `collapseToolTurns` strips it, so it never reaches a provider. Memorization
  splits a slice where the room changed (`roomRuns` → `processJobByRoom`, one
  `processJob` per room, coverage still cumulative), so a fact about my human said
  with someone present is filed for that room's circle (`deriveMemoryAudience`'s
  shared-room branch, the same as Discord), and `/api/memorize` puts the stored
  rooms back on the page's copy (`withStoredRooms`);
- each tool round as soon as its results are back, before the client check, so
  a round that ran is recorded even if the browser has gone (the round's stored
  messages ride out in `_toolRound.messages` / `_turnRecord`);
- the reply when it lands (removing a cut-off note an earlier try left);
- if the request ends after the turn began and before it finished (`settle`,
  in the route's `finally`): the words so far (`cutOff: true`) and an app note
  (`kind: 'app-note'`, "[App note: that turn got cut off before I finished. …]") when anything ran
  or was said.

A send of a turn that already ran tools gets **409 `_turnAlreadyRan`** with its
record and is never run again. A second send of a turn still running gets
`_turnStillRunning`. A `prevTurnId` the client never got whole is waited for
and handed back as `_priorTurnRecord`, and the anchor's "[Last turn …]" line is
built from it. `GET /api/sessions/:id/turns/:turnId` returns one turn's record,
waiting for one still finishing.

Who writes:
- The web client saves my human's message the moment it's sent, stores the
  server's round messages verbatim, never retries or falls back once a round
  has reached it, and folds in the server's record on a cut-off, on load or on
  a 409. A cut-off turn gets "Go on"; an unanswered message gets "Try again".
- Voice (`voice-chat-turn.js`) and the Claude Code bridge send the envelope and
  keep exactly the `_turnRecord` they get back. The voice servers' hang-up
  writes merge, so a turn that broke off mid-call isn't overwritten.
- Discord is its own single writer: `handleTurn` records through the same
  recorder, rounds via `runToolCallLoop`'s `onToolRound` hook.

In history, app notes reach the model as plain system lines. Memorization skips
them (`isReadableMessage`). In a shared room, records and the last-turn line
name the calls only (`collapseToolTurns(…, { recordResults })`,
`lastTurnRecord(…, { results })`): a result can hold more than was said aloud
there.

The browser opts in by sending `runToolLoop: true` plus its custom
tools and session metadata; the built-in registry is composed
server-side (`cerebellum.composeActiveTools`). Direct `/api/chat`
callers that pass their own `tools` array keep the legacy passthrough
(single round, results handled by the caller). Enrichment runs ONCE
per user message — tool rounds reuse it — and the internal provider
re-calls never count against the 20 req/min chat rate limit.

### Custom tools — advertise-only (needs addressing post-MVP)

The Settings → Custom tools JSON array is appended to the advertised
tool list, but **no executor exists**: calls return a structured
"not implemented" notice into the loop. This is a deliberate pre-MVP
posture — useful for prototyping what the Familiar *would* do with a
tool — and it is flagged in the Settings UI. A real extension point
needs a decision about where user-supplied executors run (server-side
JS modules? declarative HTTP templates?) and what their security
boundary is. Until then: keep them advertised, keep the disclaimer,
don't silently drop the feature.

## Prompt assembly (cache-aware)

LLM providers cache the longest common prefix across consecutive
requests. The static identity block barely changes within a session,
so caching it is a big save — but only if per-turn-dynamic content
doesn't sit in front of it.

`thalamus.enrich()` returns `{ static, dynamic }`:

| Block | Contents | Lifetime | Placement |
|---|---|---|---|
| `static` | `base_instructions.md` + identity files (self / user / relationship / custom) | Stable across turns in a session | Prepended to the system message at index 0 |
| `dynamic` | RAG memory matches → knowledge-graph excerpt → recent ponderings → deferred intents → recent-memory cross-check (today+yesterday, `getRecentMemoryLines`, ward-private live turns — so proactive questions don't re-ask something already answered) → Google-Calendar projection cue (0.8) → `[CARE CHECK]` (if threat ≠ calm) → `[My stewardship]` (0.8.18, if anything qualifies) → `[Temporal Context]` | Re-derived every turn | Inserted as a separate `role: 'system'` message at `max(1, messages.length - depth)` |

The depth defaults to 4 (`thalamusDynamicDepth`, 1–50, server-synced).

### The request layout, front to back (the cache rule)

`CLAUDE.md` → "Cache-stable prompts" is the rule. Most of every request should be
byte-identical to the previous turn's, so the provider serves it from cache. Every
surface builds the same five parts in this order:

| # | Part | What's in it | Changes when | Web | Discord |
|---|---|---|---|---|---|
| 1 | Tool list | The request's `tools` field: a fixed list (`planTurnTools`, pass 2) | Never within a session | `composeActiveTools` → `planTurnTools` | `composeDiscordTools` → `planTurnTools` |
| 2 | System message | `static` (base instructions + identity), the four core prompts, always-on (constant) lore | My human or the Familiar edits it | browser `_buildApiMessagesInner` + server prepends `static` | `systemContent` in `handleTurn` / the revisit path |
| 3 | History | The session's stored messages, tool runs collapsed (`collapseToolTurns`) | Only grows: new messages are appended | `state.messages`, whole session | `buildHistoryForPrompt`, whole session in every room |
| 4 | Per-turn section | thalamus `dynamic` ([Now], recall, ponderings, notices, care, temporal) and everything else that varies per turn, then this turn's lore, then the tools surfaced this turn (`[My other tools this turn: I call them with use_tool]`) | Every turn | `injectDynamicAtDepth` at `resolveDynamicDepth(settings)` | `assembleTurnMessages` at the same depth |
| 5 | Tail | The messages below the depth, the turn itself, the post-history prompt | Every turn | | |

Parts 1–3 are the cacheable prefix. Part 4 sits `thalamusDynamicDepth` messages from
the bottom, so everything above it repeats exactly on the next turn: the history is
append-only, and the messages that were below the section move above it unchanged.

**Known gaps.** Measured on 2026-12-05 with `/api/last-prompt`: consecutive ward
DM turns shared 1–36% of the request.

Closed by pass 1 (0.14.143):
- keyword and at-depth lore inside the system message;
- Discord's presence and availability blocks in the system message;
- the 30-line shared-room window.

Closed by pass 2 (0.14.147, `src/tools/tools-at-depth.js`): the tool list. Surfacing
still picks modules per turn, but `tools` is now a fixed list per surface: core, the
settings-gated tools that don't change per turn (web, weather, the calendar write,
`view_image`), the surface's own tools (Discord voice, noticing's knock and pacing),
my human's custom tools (overflow past `toolCeiling` goes to depth, never core), and
`use_tool`. The surfaced modules' tools are listed as plain JSON lines at the end of
the per-turn section, and the Familiar calls them with `use_tool({name, arguments})`.
- **What `use_tool` may run** is the surface's full composition (`planTurnTools`
  `allowed`), not just the depth list, so a tool from the manual works on any turn
  it's allowed; a villager turn has no `use_tool` (no surfacing). Unknown and
  not-allowed names get the same "no tool called X here … Closest: …" answer, so a
  gated turn can't probe.
- **Every loop opens `use_tool` before its own executor** (`executeCall`), so a
  surface's name-based gates (noticing's knock, the villager write audit) see the real
  tool, and the inner call still goes through `executeToolCall`'s gates.
- **Bookkeeping names the real tool** (`src/util/effective-call.js`): the app records
  of past turns, the last-turn line, the turn log, the per-reply call signature
  (`use_tool(x, a)` repeats `x(a)`), sticky surfacing, the bridge's tool list and the
  pantry scan.
- **What `request_tools` pulls in joins the list for the rest of that turn**
  (`toolsWithRequested`, 0.14.152), as far as the ceiling leaves room; anything
  past that comes back as schemas for `use_tool`. The modules ride the next
  turns' depth lists (sticky). The first version (0.14.147) only handed back
  schemas, and a provider that only takes listed tool names bent the model's
  direct calls onto the nearest listed tool: `list_care_facts` came back as
  `list_tomes` five times in one turn (GLM, 2026-12-11). Only the rounds after a
  `request_tools` miss the cache; every turn starts from the fixed list.
- **The turn log and the noticing log say which calls went through `use_tool`**
  (`viaUseTool` per round; noticing now logs its rounds), so a bent call shows.
- **The roster** at the end of the context names the direct tools, this turn's
  `use_tool` tools and what `request_tools` can still add.
- **Off:** Settings → "Keep the tool list the same every turn" (`toolsAtDepth`,
  default on) or `PROTO_FAMILIAR_TOOLS_AT_DEPTH_DISABLED=1` put surfaced tools back in
  `tools`, as before. The turn log records `toolMode` and the `depth` list.
- The web streaming loop's `use_tool` path has no route-level test yet (the
  `/api/chat` boot harness is still to come); the shared loop and the executor are
  pinned in `tests/tools-at-depth.test.mjs`.

`tests/cache-stable-prompts.test.mjs` pins the two-turn property. The Tool turns
tab shows each turn's share of input tokens from the provider's cache.

Still open:
- **Live image budget (part 3, accepted by the ward 2026-12-05):**
  `visionMaxLiveImages` keeps the newest images live, so an older picture turns
  into a text stand-in when a new one arrives. That rewrites an old message, but
  only when a picture beyond the budget is shared.

### The four core prompts — every surface, not just the web (`core-prompts.js`)

Separate from Phylactery identity (the `static` block above), the ward authors
**four prompt fields** in Settings that make the Familiar *itself*: System
Prompt, Character Profile, User (Human) Profile, and Post-History Prompt. On the
**web** these are assembled by the browser (`_buildApiMessagesInner` in
`public/app.js`) and POSTed inside the messages array. A **server-initiated
turn** — Discord text, a voice call — has no browser, and until this fix it shipped
**without any of them**: the Familiar answered Discord and voice with none of its
configured identity (the reported "my Familiar doesn't see the user prompt at
all on Discord").

`core-prompts.js` is the server-side mirror of that client assembly — the ONE
place, kept in step with `public/app.js` (order system → `[Character Profile]` →
`[Human Profile]`, the same headers, `{{user}}`/`{{char}}` resolved via
`substituteMacros`). It is NOT the lorebook/tome interleaving (that stays
browser-only); it is exactly the four identity fields.

- `coreSystemSegment(settings)` → the system-message segment (empty when unset).
- `postHistoryMessage(settings)` → the trailing message, ward-configurable role.
- `withCorePrompts(messages, settings)` → folds both into a bare array: core
  segment LEADS (so the `static` block prepends in front of it, preserving the
  web order static → persona), post-history TRAILS the conversation.

Wiring: **`/api/chat`** injects them when the caller passes `injectCorePrompts`
(the voice path, `voice-chat-turn.js`); the web client builds them itself and
never sets the flag. **`discord-gateway.js`** folds `coreSystemSegment` into
`systemContent` and appends `postHistoryMessage` in both the live (`handleTurn`)
and revisit paths. Voice (web + Discord) routes through `voice-chat-turn.js`, so
one flag covers both.

### Prompt capture — the inspector shows what was actually sent (`prompt-capture.js`)

The web prompt inspector used to be a client-side *reconstruction* — it could
only ever describe the web assembly, and it showed what *should* be built, not
what left the building. So it cheerfully showed core prompts present while
Discord received none. `prompt-capture.js` records the real outgoing message
array at each send boundary (`recordOutgoingPrompt(surface, …)` — web / voice /
discord / discord-revisit; last-one-per-surface, best-effort, never throws into
a turn). `GET /api/last-prompt` reads it, and the inspector gained a surface-tab
view that renders each surface's **verbatim** captured payload beside the
annotated web reconstruction — ground truth for the surfaces with no browser of
their own.

Within `dynamic`, the order is deliberate:
1. **`[Now]`** — wall-clock + weekday + date + relative phrasing of "my human last sent a message" (see "Time perception" below). Always first so every other block reads against a consistent present.
2. **RAG memories** — direct retrieval relevance, weight-bearing facts. Each result's date is rendered through `relativeDay()` so "from yesterday" appears alongside the granularity tag.
3. **Graph excerpt** — entity-relationship context
4. **Recent ponderings** — the Familiar's own quiet thoughts (honesty loop). Each entry's `created_at` is rendered via `relativeTime()`.
5. **Deferred intents** — only on live turns. Up to 5 `wants_to_save` entries the Familiar flagged during free cycles but hasn't acted on yet, PLUS any `followup` entries memorization caught (things the Familiar said it would do but didn't). Shows the kind (tome/memory/identity/followup), the summary, the routing tool (or, for a followup, "the right tool" — no single one is named), and the (uid, index) pair for `acknowledge_deferred_intent`. See "Deferred-action pattern" below.
5b. **What I said when I knocked** (`reach-out-log.js`) — only on live
   ward-private turns. A between-sessions reach-out ("a thought from me") is
   delivered through the outbox and, until this existed, nothing put it back in
   front of the Familiar: my human answered hours later in chat and the reply
   arrived as a non-sequitur — *"I don't remember asking about anything?"* about
   a question the Familiar itself had asked. Worse, the message alone never said
   WHICH occurrence was meant, so even once reminded it could not answer
   *"last week's or the week before?"*.

   So a knock is recorded with three things: what was **said**, what it was
   **about** (the specific occurrence, named), and **why**. Both delivery paths
   record — the warm reach-out loop (`about`/`why` ride the decision JSON it
   already returns, no extra LLM call) and noticing's `reach_out_to_ward` (same
   two fields on the tool, so the Familiar can say what it meant). The
   `[I reached out first — this is what I said]` block renders the last few for
   48 h, and `markSurfaced` ages each out in code after `MAX_SHOWN` turns —
   the surfaced-tell discipline, so nothing depends on an acknowledge call the
   model would forget. Deliberately NOT the outbox: that is a delivery queue
   whose items are acknowledged and gone, while this is the Familiar's own
   memory of having spoken and must outlive delivery.

6. **Projection cue** (0.8 §4, generalized 0.8.107) — only on live turns. Appointments not yet thought-through, capped per turn and aged out after a few turns / a short window (code-driven, no acknowledgement call), with a one-shot last-chance re-surface within 48h of the event. Candidates are gathered in code (`gatherProjectionCandidates`): Unruh's `temporal_context.gcal_projection` flags (fresh sync arrivals) unioned with any bare upcoming event in the briefing window — unresolved, untouched by consequence edges, ≥6h runway — so hand-added and chat-created events get the cue too, not just synced ones. Auto-clears the moment the Familiar links one. Invites authoring both futures via `schedule_link`; never nags. See `gcal-projection.js`.
6b. **`[What I keep in mind about caring for my human]`** (0.14.70, `src/safety/care-facts.js`) — my human's high-care standing facts (what helps, what doesn't, meds, allergies, triggers, who to call), put in front of me directly now that they live outside identity. Ward-private live turns only (`careFactsBlockForTurn`: a gated or static assembly returns '' without even fetching), capped at 6000 chars with "N more I can recall"; triage and noticing get the whole set. A fact is in the set when I flagged it (`high_care` on `save_memory` / `update_memory_by_id`, 0.14.71 → `care_weight` 'high'/'low') or, unflagged, when its wording matches `care.py`. `placeCareFacts` is the one rule for what fits the chat block; `list_care_facts` (0.14.73, ward-private only) shows me the whole list in that order with ids, flagged-vs-wording and in-block-vs-recall, so I can take off what isn't care (unflagging is refused on a gated turn: it also removes the fact from triage's view). See docs/identity-lean-build-spec.md.
6c. **`[Cleanup proposals for my identity …]`** (0.14.78, `src/memory/cleanup-proposals.js`) — ward-private live turns only, pushed right after the graduation notice. The open proposals from the propose-only identity cleanup (exact passage → the standing fact it would become, why), bounded at 3000 chars; the `acks` module's apply/dismiss/list tools travel with it.
6d. **`[Canary check …]`** (0.14.79, `src/memory/identity-canaries.js`) — every room, pushed right after the organ-status readout, and only when something's off. Each canary stamp the Familiar registered is checked against its file and against this turn's static identity block, room-aware (a file or gate-stripped section the room doesn't get reads as `not-in-room`/`gated`, never missing). Broken states: missing, changed, duplicated, not-last (an end marker with something after it), not-injected. The stamp text never appears in the block.
7. **`[CARE CHECK]`** — only present when threat tier ≠ calm; carries identity-anchored guidance per tier
8. **`[My stewardship]`** (0.8.18, `stewardship.js`) — the executive layer: a tiny conditional agenda (opening brief / aging floaters / anchor-drift), cap 3 items, ABSENT most turns. Stands down at moderate+ threat (so it never overlaps the CARE CHECK above). Code selects what qualifies; the Familiar owns how it raises each. See "File Structure" and docs/stewardship-build-spec.md.
6. **`[Temporal Context]`** — handoff + today's rhythm + schedule window + interests. Every timed item (upcoming / reminders / resolved) is rendered through `relativeTime()` so the Familiar reads "tomorrow at 10am" / "in 30 minutes" rather than ISO timestamps.
7. **`[Surface candidates]`** — open schedule items that survived the hard gates (active snooze, threat tier, routine phase, dedup window), packaged with consequence priors + person-model excerpt so the Familiar can decide in voice whether to mention any. The header is ADHD/executive-dysfunction-aware: explicit GREEN LIGHT states to surface in (free time, momentum, boredom/restlessness, "forgetting something"), explicit RED LIGHT states to hold in (severe/high threat, quiet phase, mid-task), and named access ramps (timebox, single next action, planning-only slot, body-double). See "Surface pipeline" below.

## Time perception (the `relative-time` layer)

Unruh tells the Familiar *when* events happened — but the Familiar perceives time the way humans do: in relative phrases (yesterday, this morning, in 2 hours, last Tuesday) rather than ISO arithmetic. `relative-time.js` is the single helper every consumer of timestamped data uses to render that phrasing, recomputed every turn against `Date.now()` — the same moment used for the `[Now]` block. A memory written yesterday reads as "yesterday" today and "two days ago" tomorrow, without anyone re-writing the memory.

**A relative phrase ALWAYS travels with a date (0.7.x).** Near-term phrasings ("yesterday", "in 3 weeks") were always present, but beyond ~a month `relativeTime`/`relativeDay` used to fall back to a bare absolute date the model had to date-arithmetic itself. They now append a directional interval (`intervalPhrase` → "in N months" / "a year ago"), so a distant memory or appointment reads "Friday, December 25 **(in 7 months)**" / "January 22, 2025 **(a year ago)**" — the absolute date keeps the precision, the parenthetical keeps the perception. One helper change covers every consumer below.

**Future events carry a day count, coarsening with distance (0.7.x).** A relative-only future phrase ("this Sunday", "in 3 weeks") still forces the model to compute *how far away* that is — and LLMs are unreliable at date arithmetic, which is exactly what the **timeblindness alerts** depend on being right. So every future phrasing ≥2 calendar days out now carries a count alongside its human anchor, exact in the near window and coarsening further out so it stays readable:

| Future distance | Renders as |
|---|---|
| 2–6 days | `this Friday at 3pm (in 3 days)` |
| 7–13 days | `next Wednesday at 9am (in 9 days)` |
| 14–21 days | `Thursday, June 25 at 2pm (in 21 days)` |
| 22 days – ~2 months | `Thursday, July 9 at 2pm (in 5 weeks)` |
| beyond ~2 months | `Friday, December 25 at 9am (in 7 months)` |

The **exact-day window runs to 3 weeks** — that's where the timeblindness alerts actually fire and the model must not mis-estimate distance; past it, weeks then months read better than "in 204 days". The day count is `calendarDayDelta` (the same calendar-day measure the rest of the layer uses, so 23:59→00:01 reads as 1 day); the coarser weeks/months tiers reuse `intervalPhrase`/`plainInterval`. The 21-day threshold lives in one place (`futureInterval`). **Past** phrasings are deliberately left natural ("last Monday", "2 weeks ago"): day-count precision is a forward-scheduling need, and a memory recalled as "2 weeks ago" reads better than "14 days ago". `tomorrow`/`yesterday` stay bare — the count is already in the word.

Surfaces using `relativeTime()` / `relativeDay()`:

| Surface | Where | What it gets |
|---|---|---|
| `[Now]` block | thalamus.js enrich() | "Now: 2pm on Thursday, June 4. My human last sent a message 12 minutes ago." |
| RAG memories | thalamus.js enrich() | "(from daily/2026-06-03, **yesterday**, 87% relevant)" |
| Ponderings block | recent-ponderings.js | "— **this morning at 9am** · 'On honesty'" |
| Schedule items | temporal-format.js | "**tomorrow at 10am** — [event] dentist appointment" |
| All-day entries (0.14.187) | src/schedule/all-day.js, everywhere an event's time is worded | "**today, all day** — [event] fair", then "yesterday, all day, over now" |
| Handoff | temporal-format.js | "Last session (**ended last Tuesday at 9pm**):" |
| Chat-turn messages | public/app.js buildApiMessages | "[14:30] hi" (every user + assistant message in history) |

The chat-turn message stamps use a compact `⫸HH:MM⫷` tag (U+2AF8 / U+2AF7) rather than full relative phrasing — the relative anchor is in the `[Now]` block, so each message just needs a marker the Familiar can correlate. The uncommon bracket chars matter: the earlier `[HH:MM]` format was common enough in natural text that the LLM started mimicking it back into its own responses, which then *accumulated* turn-over-turn when `toApiMessage` re-stamped the content (pile grew by one stamp per turn). Two defenses make accumulation impossible:

1. `stampContent` strips ALL existing `⫸HH:MM⫷` patterns from the content before prepending the fresh canonical tag. The authoritative source is the message's `timestamp` field — the content's tag is treated as disposable LLM-echo, never preserved.
2. UI render sites globally strip the same pattern so the user never sees them in chat. A small backward-compat sweep iteratively strips leading legacy `[HH:MM]` tags from pre-fix-era history (leading-only there, so mid-content references the user may have written stay intact).

Result: the LLM always sees exactly one canonical stamp per message every turn; the user sees none.

## Recurrence (events / tasks / reminders / phases that repeat)

Schedule nodes carry an optional `payload.recurrence` rule that turns one anchored entry into a series of occurrences without storing every occurrence separately:

```js
payload.recurrence = {
  freq: 'daily' | 'weekly' | 'monthly' | 'yearly',
  interval?: 2,                              // every N units (default 1)
  until?:    '2026-12-31',                   // cut-off date
  bysetpos?: -1 | 1 | 2 | 3 | 4,             // monthly only — "last" or "Nth"
  byweekday?: 0..6,                          // 0=Sun, 5=Fri — pairs with bysetpos
}
```

Common patterns:

| Need | Rule |
|---|---|
| Weekly cleaning every Sunday | `{ freq: 'weekly' }` anchored on a Sunday |
| Biweekly therapy | `{ freq: 'weekly', interval: 2 }` |
| Rent on the 1st of every month | `{ freq: 'monthly' }` anchored on the 1st |
| Birthday | `{ freq: 'yearly' }` |
| Last Friday of every month | `{ freq: 'monthly', bysetpos: -1, byweekday: 5 }` |
| First Monday of every month | `{ freq: 'monthly', bysetpos: 1, byweekday: 1 }` |

**Expansion flow** (read-time, no stored occurrences):

```
enrich()  ─► temporal_context  (Unruh)  → schedule.window (anchor-in-window items only)
       │
       ├─► listRecurring()    (Unruh)  → recurring anchors (any when_ts, including past)
       │
       └─► expandWindow(recurringAnchors, now-24h, now+7d)  (recurrence.js)
                                      ↓
                       merge into schedule.window
                                      ↓
                       formatTemporalContext()  (temporal-format.js)
```

Recurring anchors are dropped from the merged window if they'd otherwise appear (avoids both "the anchor stamped months ago" AND "today's occurrence" rendering).

**Per-occurrence resolution.** `payload.resolutions` is a map `{ "YYYY-MM-DD": "done"|"cancelled"|"carried_forward" }` keyed by local-TZ date. The expander filters out any occurrence whose date is in the map. Writers:
- `schedule_resolve_occurrence` MCP tool / `schedule_resolve` BUILTIN_TOOL with `occurrence_date` arg
- HTTP `POST /api/temporal/schedule/:id/resolve_occurrence`
- Temporal-editor "✓ done" / "✕ cancel" buttons auto-route to the per-occurrence endpoint when the item is an expanded occurrence (carries `__occurrence_of`).

The anchor's own `resolution` column still cancels the WHOLE series rather than one occurrence — but ending a whole recurring series is **fail-closed** (0.8.99). `schedule.resolve()` raises `RecurringSeriesError` on a recurring node unless the caller passes `series=True`; the `schedule_resolve` MCP tool surfaces this as `{ok:false, code:'recurring_needs_scope', id, label}`. This exists because the destructive whole-series cancel was the silent default of an ambiguous call — "cancel this week's wash day" almost always means one occurrence, and the Familiar (or a UI click on the anchor) could wipe out every future Sunday by omitting `occurrence_date`. Now the caller must opt in: pass `occurrence_date` for one instance (the usual path), or `scope:'series'` (BUILTIN_TOOL) / `series:true` (MCP/HTTP) to deliberately end the series. The reminders scheduler never ends a series: since 0.14.146 it marks each fired date with `resolve_occurrence`, and resolves a one-time reminder with `series:false` (it used to pass `series:true`, which ended every repeating reminder at its first fire). The temporal-editor's whole-node resolve confirms via a dialog before ending a series. **A one-time item resolved with an `occurrence_date` (0.14.151):** the Google account sync stores each occurrence of a Google series as its own one-time item, so the Familiar naturally resolves one "for" its date. `schedule_resolve_occurrence` resolves the item itself when that's its own date (`one_time: true`) and otherwise refuses with code `not_recurring`, naming the item's date. Unruh's and Phylactery's structured errors (`{ok:false, error:{code, message}}`) are flattened to text in `thalamus.js` `parseToolText` (`flattenToolError`), because every executor reads `error` as text; before, they reached the Familiar as "[object Object]". `schedule_find` returns `total` beside its capped `matches`, and the executor says how many it left out (my human's room only: the total counts sensitive items a gated turn filters). **Details search (0.14.161):** in my human's room `schedule_find` also matches an item's `payload` description, location, message and notes (`search_details`; label matches first, a details match carries `matched_on` and the result says where it matched); a shared room searches labels only, so a match can't hint at what a description says. **`intention_list` detail (0.14.161):** `detail:true` shows each intention's why, when it was set and its condition, `id` shows one in full; the list reads up to 500 (Unruh's default 100 cut it silently). The open-intentions cap refusal no longer offers the oldest as cuts (an old one is often waiting on my human); it points at duplicates and covered ones via the detailed list.

UI: the temporal-editor schedule-create form has a **Repeats** dropdown with the common presets. The Familiar's `schedule_add_*` BUILTIN_TOOLS accept a `recurrence` object so the model can set arbitrary rules — including the "last Friday" pattern — directly from chat.

Bounded: the expander caps at 50 occurrences per anchor (overflow guard against malformed rules) and handles month-clamp edge cases (Jan 31 → Feb 28 instead of overflowing to March 3; Feb 29 → Feb 28 in non-leap years).

## Surface pipeline (the consumer side of personalization)

Open schedule items don't speak for themselves — the Familiar needs to
decide whether *this* moment is the moment to raise one, and how. The
surface pipeline rides existing LLM calls rather than spinning up a
new request per task (see CLAUDE.md "Ride existing requests; gate in
code"). All three triggers — opportunistic, triggered, care-driven —
plus the reflection loop make no requests of their own. The one small
question after a reply (did I bring it up?) rides the said check's.

```
temporalPayload.schedule.window   ←  open tasks/events/reminders
                │
                ▼
   ── HARD GATES (pure code, no LLM) ──
   threat tier (severe → none; high → external_obligation only)
   routine phase (quiet_routine pattern → external_obligation only)
   dedup window (90min since the last offer, raised or not.
   Bypassed by external_obligation.)
   Before all this: a reminder that will ring by itself is left out
   (ringsByItself); the app says that one.
                │
                ▼
   ── CONTEXT ASSEMBLY (per candidate) ──
   stakes_tier  ← payload.stakes_tier OR inferStakesTier(label)
   floating     ← !task.when  (no time assigned)
   ageDays      ← from task.when, OR task.created_at when FLOATING
   priorsBlock  ← matched section from docs/consequence-priors.md
   personModel  ← Phylactery custom/what_lapses_cost.md (raw)
   taskSpecific ← payload.consequence_model
   confidence   ← high/medium/low based on what info is present
                │
                ▼
   ── PROMPT BLOCK ──
   [Surface candidates] block appended to enriched dynamic
   surfacedTasks list returned alongside surfacedBookmarks
                │
                ▼
   ── EVENT RECORD (fire-and-forget) ──
   Append to tomes/.surface-events.json with full event record
   (state_snapshot, stakes_tier, confidence, raised=null,
   outcome=null). Two taggers fill the record in later:
                │
                ▼
   ── RAISED TAG (after the reply, src/schedule/said-check.js) ──
   Did I bring it up, in whatever words? Rides the said check's one
   small question; tagRaised keeps true/false/null (couldn't tell).
   The outcome tagger separately fills in `outcome` when the
   schedule resolves.
```

**Triggers** (all rides, no request of their own; the only one is the short question after a reply, see "`raised` tagging"):

| Trigger | When | Riding | Carrier |
|---|---|---|---|
| Opportunistic | User just sent a chat message | Chat-turn enrich call | `[Surface candidates]` block in `dynamic` |
| Triggered | Reminder hits its `when_ts` | Pure-code firing (set at creation by the Familiar) | Chat message via outbox (since 0.3.9-alpha) |
| Care-driven | Silence-triage decided to reach out | The triage LLM call that's already happening | "Candidate tasks I could touch on" block in triage prompt |

**`stakes_tier`** controls surfacing pressure:
- `external_obligation` — real-world clock + external consequences (paperwork, deadlines, appointments). Bypasses quiet-hours and dedup. Surfaces under high threat.
- `personal_wellbeing` — internal, reversible, person-specific decay (meals, hygiene, exercise). Respects all soft gates.
- `purely_optional` — only matters if {{user}} cares. Lowest surfacing pressure.

Inferred from label by `inferStakesTier()` in `surface-context.js`. Overridable by the Familiar at creation (BUILTIN_TOOLS `stakes_tier` arg) and by {{user}} in the temporal editor (Stakes dropdown).

**`consequence_model`** is per-task free-text attached to the schedule node payload, informing framing when the task surfaces. (Superseded for richer use by the consequence-graph model below; still read as a confidence input.)

### Consequence graph — consequences over time (Pass 1)

The schedule edges (shipped `0.7.74`) carry a **consequence payload** so the Familiar can reason about what an item leads to over time, not just how items connect. Specced in [`consequence-graph-build-spec.md`](consequence-graph-build-spec.md). A consequence is an edge (usually `causes`, or the new **`co_occurs_with`** — "noticed together, no causal claim") whose `payload_json` carries: `valence` (help/harm/neutral), `condition` (`on_resolve` / `on_lapse` / `unconditional` — the **two futures**, so the Familiar projects what finishing buys *and* what skipping costs), `horizon_hours`, `severity`, `certainty`, `observed` (the past↔future flag), `note`. Consequences that aren't scheduled items are `state` nodes (resolve-or-create by label via `schedule_upsert_state`). Validated in Unruh `schedule.py`; authored by the Familiar through the extended `schedule_link` and by the human in the Schedule **Map** (consequence detail in the connect form; harm edges red, projected edges dashed).

**Visibility & planning.** `temporal-format.js` renders a *Consequence links* section into `[Temporal Context]` (the edges were stored but invisible before). `selectSurfaceCandidates` reads the edges: a task an imminent node **requires** or that **blocks** one gets a pure-code pressure bump (survives the per-turn cap) + a rendered "why"; the `[Surface candidates]` block gained a **CONSEQUENCE & PLANNING** directive (both futures, predict-then-check, honesty about certainty — proactivity-rule-compliant, regression-guarded).

**The `linked` set (0.8.47 — the visibility-rot fix).** The original wiring fetched edges *touching window nodes* and let renderers drop any edge with an unresolvable endpoint. But consequence endpoints are routinely OUTSIDE every time window — `state` nodes were stamped `when=now` and scrolled out ~12h after authoring; recurring anchors are stamped months back — so in practice **every consequence edge went invisible within hours** (stored fine, never rendered, never graded: the "causal system doesn't work" defect). Fixed at the source: Unruh's `get_window` now returns the **whole schedule-layer edge set** (bounded by `limit` — the graph is deliberately small) plus **`linked`** — every edge endpoint that isn't a window node — so consumers always resolve both ends. **`all_links` (0.14.199):** `limit` capped the links as well, in no particular order, and the briefing passes 50, so new forecasts stopped arriving once there were more links than that. `get_window`/`temporal_context` take `all_links: true` (every link, newest first, brake at 2000): the briefing on my human's own turns, the reflection and the Schedule Map ask for it. A turn with somebody else in it keeps the short view on purpose, and noticing keeps its 200, because more links there can wake it more often (ward sign-off). Code that reasons about links asks for all of them. Updated in the same commit as `linked`: `temporal-format.js` (label map + id legend include `linked`), thalamus's surface-candidate assembly (`scheduleNodes` includes `linked`), the reflection input in server.js (`labelById` includes `linked`), and the Schedule Map in `app.js` (linked nodes render, so state endpoints are visible/editable). `schedule_upsert_state` now creates states **undated** (`state` no longer requires `when` in `add_node`; a dated state is still allowed, just not forced). Regression tests pin the rot cases — an undated state endpoint, and an edge between a months-old recurring anchor and a state (`unruh/tests/test_schedule.py::TestGetWindow`, `tests/temporal-format.test.mjs`).

**Learning (predict→observe→learn).** `resolve()` records `acted_at` + **`window_fraction`** (where in a `[when,end]` window the ward acted). The reflection loop (`pondering.js`) does three things, all riding the existing reflection call (no new loop): (1) learns window-timing into `what_lapses_cost.md` (needs ≥3–4 of a kind); (2) **calibrates its own forecasts** — fed its projected (unobserved) edges with ids, returns `edge_calibrations` (raise/lower `certainty`, mark `observed` only once truly seen), applied via `updateScheduleEdge`. The causal-chain fix (0.8.107) widened this input's schedule fetch to ward-local −7d..+2d (the default window reached only hours back, so a projection's moment had always scrolled past before reflection could grade it) and stamps each edge with its source node's `when` (`from_when`) so reflection can tell whether the projected moment has arrived. The same fix added the chat-side half: the temporal briefing renders a **"Recently past, not yet examined"** section (`temporal-format.js` — events ≤72h past whose consequence edges are still ungraded, question form, 3-line cap, edge ids inline) and a `schedule_calibrate_link` chat tool (cerebellum → `updateScheduleEdge`) so the Familiar can grade a forecast the moment my human tells it how things actually went — before that tool, edge ids were not actionable from chat at all. **Both answers (0.14.199):** a grade is `outcome: happened | didnt_happen` (code stamps `checked_at`, `observed` stays in step for older readers; `observed: false` alone is no answer). "Didn't happen" and "its case never came up" (the dinner got eaten, so "if they skip it" is moot) both close the question, and a fired reminder settles nothing, it only rang. The question now comes once the answer can be known (`horizon_hours` after the moment, 72h long), and on my human's own turns also for forecasts that hang on a task or a reminder; events first, still three lines. The reflection sees only open ones, with `time_has_come`, and a `didnt_happen` given too early is dropped in code while the rest of the grade is kept. `trackRecord` tells me how many came true, in the tool's answer and the reflection prompt. All of it is `predictions.js`; (3) **promotes** a repeated `co_occurs_with` to a *tentative* cause — fed co-occurrence pairs with a noticed-count (pairs that already have a cause are filtered out server-side), it returns `promotions` and the server adds a `causes` edge between the existing endpoints with `observed:false` + low default certainty (the noticing stays as the trail; the new cause is graded next reflection). The ladder is **noticed → suspected → confirmed**, and the loop can only ever add a *tentative* rung — it never asserts `observed` from a promotion.

**Needs-tracking (Pass 2).** A "need" is a recurring window-task (`payload.need`, a `[when,end]` window) — a meal, meds, sleep — created via `schedule_add_need`. That makes "skipped" *defined by the window*. `temporal-format` renders a live **Needs today** view (met / open / missed / upcoming), derived every turn so a missed window shows even though the expander drops resolved occurrences. The opt-in `needs-tracking-loop` (default OFF, `PROTO_FAMILIAR_NEEDS_TRACKING_DISABLED=1`, stands down at moderate+ threat) marks an elapsed-unresolved occurrence `missed`, building the fulfilment ledger. **It makes only the *lapse* factual** — it never touches the projected `on_lapse` consequence edges. Whether the predicted cost actually followed stays the Familiar's observation, confirmed *or corrected* through the reflection calibration above (which marks `observed` only once genuinely seen). Nothing auto-confirms a consequence. To close that loop, reflection is *fed the recently-missed needs* (last 7 days, from the ledger) as a **cue** to check each one's projected `on_lapse` consequence — confirm it only if the cost was actually seen, correct it (lower certainty) if it didn't land — never assume.

**`snooze_until`** is an ISO timestamp on the task payload, set when {{user}} explicitly says "not now" and the Familiar calls the `schedule_snooze_task` tool (id + minutes, clamped 1min–1week). `passesHardGates` honours an active snooze across every tier — the human asked — so it blocks before the threat/quiet/dedup checks. The reminder loop remains the firm safety net for anything with a real deadline; the snooze only quiets the opportunistic surface path. Because Unruh's `schedule_update_node` REPLACES the whole payload, the tool reads the current payload from the schedule window and merges the stamp in (preserving `stakes_tier` / `consequence_model`).

## Reflection loop (slice 2)

The pondering loop has a *mode*: when 5+ tagged surface outcomes have accumulated since the last reflection, the next pondering tick reflects on them instead of pondering an interest. **Same LLM call, different topic shape — zero new requests.**

```
pondering-loop.runOneTick()
   │
   ▼
shouldReflectNow()  ← reads tomes/.surface-events.json,
                      counts events with outcome ≠ null whose
                      outcome_at > last_reflection_at. ≥ 5 → true.
   │
   ▼ (true)
getReflectionInput()  ← projects fresh outcomes + current
                        what_lapses_cost.md content + identity
                        anchor + windowMemories + windowSeries
                        (trackers T-C.3b) into the prompt input
   │
   ▼
runPonder(input, { mode: 'reflection' })
   │ ponderOnce() dispatches via buildPonderPrompt(input.mode === 'reflection')
   ▼
LLM returns:
  { title, content, what_lapses_cost_update: null | { heading, content } }
   │
   ├── Pondering tome write (scope: 'reflection')
   ├── markReflected(now) — resets fresh-outcome window
   └── If what_lapses_cost_update present:
       updateIdentitySection({ category: 'custom',
                               filename: 'what_lapses_cost.md',
                               heading, content })   ← via Phylactery MCP
```

**Reflection inputs (trackers T-C.3b).** Alongside `windowMemories`, `getReflectionInput` reads `windowSeries` — Unruh's `reflection_series` (via `trackerReflectionSeries`, gated on `trackersEnabled`, best-effort): per non-archived tracker with entries in the last 10 days, a **code-aligned by-day array** (numeric → day mean, enum/text/bool → the day's value(s), an `anticipated`+`actual` numeric pair → the day's mean gap) plus each tracker's **watchdog flag** (`entry_rate_flag`). Code owns every count/mean/gap; the model only interprets — reflection grades whether a projected cost actually followed against recorded pattern (skipped-meal → rough-day), and the watchdog is a gentle private signal it may voice in its own words, never an accusation, never leaving the reflection. Code-only (never in the Familiar's toolset).

**Outcome tagging** is pure-code, runs at chat-turn entry as a fire-and-forget pass over `tomes/.surface-events.json`:

| Schedule signal | Outcome |
|---|---|
| `resolution === 'done'` | `engaged_and_completed` |
| `resolution === 'cancelled'` | `cancelled` |
| `resolution === 'carried_forward'` | `deferred` |
| `resolution === 'fired'` (reminder) | `fired` |
| unresolved + `raised === true` + 24h since I said it, a task | `unresponded` |
| the same, an event or a reminder (nobody ticks those off) | `brought_up` |
| left out then, but said later, on a newer offer of the same thing | `raised_later` (kept on file, never handed to a reflection) |
| unresolved + offered > 24h ago + `raised === false` | `not_raised` |
| unresolved + offered > 24h ago + `raised === null` | `couldnt_tell` |
| unresolved + < 24h | left null, re-checked next turn |

The `unresponded` / `not_raised` split is load-bearing: `unresponded` means the Familiar *actually raised* the task with the ward and nothing came of it (evidence about the ward), while `not_raised` means it was offered to the Familiar as a candidate but never reached the ward at all (evidence about the Familiar's own surfacing — the ward can't respond to what they never saw). Conflating them — the pre-0.6.25 behaviour — let a quiet stretch where the Familiar simply didn't speak get misread as the ward withdrawing. A confirmed resolution always wins over both regardless of `raised`.

Once tagged, an event's `outcome` is immutable — the LLM later reasons about a stable record, not a moving target.

**`raised` tagging (rebuilt in 0.14.187)** is a separate, earlier tag on the same event: did the Familiar *say* something about it in the turn it was offered? Until 0.14.187 this looked for the exact title in the reply, on the web only. Titles are hardly ever said word for word, and Discord was never looked at, so nearly everything read as "never brought up" and reflections learned from that. Now:
- `enrich()` mints an id per offer and returns `surfacedTasks` (`{id, label, type, offerId}`), only on a turn my human is talking on (`liveTurn && wardSpeaking`). A chat with a listed speaker or Claude Code still shows the block, records nothing and uses up no rest.
- After the reply, `settleSaidAfterTurn` (said-check.js) takes them as `offered`, with everything said that turn (`allWordsOf`: words beside tool calls count). A title said whole is a yes; a reply with next to nothing in it is a no; everything else goes into the **one** small question the said check may already be asking. No answer → `null`, which becomes `couldnt_tell`, never "I kept quiet". Neither side can fail the other. Log: `brought_up` / `not_brought_up` / `unclear` in `logs/said-events.jsonl`.
- `tagRaised` keeps the answer on that very offer; the first answer stands, except that a "no" becomes a "yes" when it's said later (next point). A "yes" never becomes a "no", and a closed offer is never touched.
- **Said later counts too (0.14.191).** An item is in view for one turn and then rests, so it's often said a few replies later, or in a message the Familiar starts. `getOpenOffers` gives the newest open offer of each thing from the last day that hasn't been raised; `enrich()` returns them as `surfacedEarlier`, and `settleOwnMessage` reads them for the Familiar's own messages. Code first checks whether at least a third of the title's words are there (`namesSome`), at most eight go into the same small question, and only a "yes" is written. Saying it once settles the older open offers of that thing as `raised_later`, so one mention is neither several mentions nor a string of silences. A title in another language than the message isn't recognised here; the turn's own offers always are asked about. Log: `brought_up_later`. None of this changes what is shown or when: the rest times read only `at`.
- Older rows filed as `not_raised` with nothing behind them read back as `couldnt_tell` (`getNewOutcomesSinceLastReflection`).

| Surface | Scored |
|---|---|
| Web: tool loop (whole, streamed), plain (whole, streamed) | yes, `afterReply` in `/api/chat` |
| Voice (posts to `/api/chat`) | yes, the same |
| Discord, my human in the DM or a room that's only ours | yes, end of `handleTurn` |
| Discord villager / ambient / revisit turns | N/A (no block there) |
| Listed web speakers, Claude Code bridge | no: shown, not counted |
| Noticing (`reach_out_to_ward`), warm reach-out to my human | yes, what I had in view earlier (`settleOwnMessage`); they record no offers of their own |
| Silence-triage check-ins | no: that path is safety code and stays as it is |
| Reminders, event alerts, relays, messages to a villager | no: not me bringing something up with my human |

**Reminders that ring by themselves aren't offered** (`ringsByItself`, 0.14.187): a timed one still to come, while the reminders loop is on. They stay in the briefing under "Reminders set to fire". Silence triage picks its own candidates with the same rest times, so when one *would* have been on the list, `noteStillInView` keeps that moment in `in_view` (same file, pruned after a day) and `getRecentOfferInfo` merges it: triage sees what it always saw.

**Prompt stance:** the `[Surface candidates]` header is written for a ward with executive dysfunction — there is no "right moment" that arrives on its own, so the header tunes toward action. It names explicit GREEN LIGHT states the Familiar surfaces in and explicit RED LIGHT states it holds in (vagueness is *not* a reason to stay quiet — the servile-default model needs the inclusion/exclusion conditions spelled out or it collapses to silence), names the cost of silence (the task waits forever; a missed task outweighs a refusable check-in), and offers concrete access ramps (timebox, single next action, planning-only slot, body-double). It deliberately contains no bias-toward-quiet language — see CLAUDE.md's proactivity section; a regression test in `tests/surface-context.test.mjs` guards against its return.

**Floating-task aging (0.7.x).** A floating task (no `when`) used to compute `ageDays` from `task.when` only — so it was always `null` and every floating task read as brand-new forever, with no staleness to prioritise. Now age falls back to `created_at` (which Unruh already serialised), the candidate carries a `floating` flag, and both surfaces show it — the candidate block (`[floating — no time set]` + `Floating for: Nd — still no time assigned`) and the `[Temporal Context]` open-tasks list (`(floating Nd — no time set)`). The prompt gains a dedicated FLOATING TASKS directive: the aged ones earn a gentle "when shall we put this?" in a calm moment, and the Familiar pins the agreed time with the new **`schedule_assign_time(id, when)`** tool (thin wrapper over `updateScheduleNode` → Unruh `schedule_update_node`, which always supported setting `when_ts` — the capability existed end-to-end but had no Familiar-facing surface). Turning a someday into a real `when` is itself counted as progress.

**Threads — a ponder can follow its own side roads (0.11.76).** Unruh's `related_to` interest edges were built and unused. Now `interest_record` takes `related_to` (a label): a `drawn_to` curiosity recorded from a ponder is linked to the topic it grew out of (`_link_related`, idempotent, either direction). `interest_related(id)` (→ `relatedInterests` in thalamus) lists one-hop neighbours with decayed weights, excluding standing values and bookmarks. In `pondering-loop.js`, after the weighted pick, a `threadChance` roll (default 0.35) hops to a weighted pick among the neighbours; `runPonder` receives `{ threadFrom }` and the grounding block opens with "I got here from thinking about X". The tick result carries `threadFrom` for the log. Off when `getRelated` isn't wired.

**Interests build up, and can become plans (0.14.132, D2 step 4, `src/pondering/interest-plans.js`).** 460 of 503 of my curiosities had been named exactly once: the same pull came back in new words, and Unruh matches an interest by its exact label, so weight never built. None of my intentions referred to an interest.
- A `drawn_to` label that rewords a live interest lands on that interest's exact label (`matchInterestLabel`). Same content words in any order match; otherwise at least two shared content words and `MATCH_SHARE` (0.6) of all of them, a line set by replaying real history (at 0.5, two different ideas merged).
- Each interest ponder's grounding shows the few closest threads of my own (`closestPulls`), so I can name one exactly.
- When the picked interest is my own (source `pondering` or `familiar_tool`), keeps coming back (effective weight ≥ `KEEPS_COMING_BACK_WEIGHT`, 1.5: named at least twice lately) and no open intention links to it, the ponder offers to make it a plan.
- The first plan the ponder writes is stored with the interest's id first in its refs (`planIntentionFrom`, source `pondering`); code adds the link, so the model never types the id.
- Found on the way: `ponderOnce` never returned the `intentions` it parsed, so since 0.8.65 no reflection commitment was ever stored. It does now, and the server stores them as designed.
**Own projects get free time (0.14.133, D2 step 5).** A plan of my own had no way back: due at no time and at no contact.
- Trigger `free_time` (Unruh `TRIGGER_KINDS`): never time-due and never contact-due.
- The pondering loop takes `getProjects` / `onProjectPondered`. Active free_time intentions not yet pondered on my human's local today (`freeTimeProjectsFrom`) join the weighted pick at `FREE_TIME_PROJECT_WEIGHT` (1.5, a thread that keeps coming back). A project never takes a side-road hop, and cadence still follows interests (with none, a waiting project sets it).
- A sitting on a project is a ponder whose grounding says so ("one of my own projects… where it's at, and what the next step is"). It can answer `"project_done": true`; only a literal true counts.
- Afterwards the server marks the intention fired for today (`markIntentionFired`), so each project gets at most one sitting a day, and closes it (`completeIntention`) when finished. "Where I got to last time" (same topic) carries progress between sittings.
- A plan offered by step 4 now defaults to `free_time`. `intention_set`'s description names my own projects as intention material.
- Noticing's aging input (`agingUntriggered`, ward-signed 2026-12-05): `none` and `on_next_contact` intentions age from when they were set, as before. A `free_time` project ages only when pondering hasn't picked it up for `AGING_INTENT_MS` (5 days).

**`views` — a home for opinions (0.11.76).** The memory categories were all about a person's *life*; an opinion had nowhere to go and was forced into `emotional_content` or dropped before it could reach the `me` register. `views` (an opinion, a taste, a take — the Familiar's own included) is now a full consent category: `REMEMBER_CATS`, the Village registry list, both remember-map UIs (default `ask`), the villager `!consent` aliases (`views|opinions|takes`), and the category→tag map on both sides (`general:open`). `resolveRememberGate` gains `aboutMe`: a fact about ME with no one else named needs nobody's consent, in any channel; the flag never opens a fact about a villager or a named third party.

**"Is my Familiar alive?" (0.11.77).** Sidebar → Diagnostics → a modal reading `GET /api/health` `loops` (a dot, name, and up/down word per worker) and the five event logs (`/api/noticing-events`, `/api/reachout-events`, `/api/triage-events`, `/api/page-watch-events`, `/api/discord-writes`), each with its own filter; one log failing never blanks the others. The logs were curl-only before this. Beside it, Settings → "Wander chance" is the `ponderThreadChance` dial (synced, 0–1, default 0.35; clamped in `clampChance`) behind the pondering loop's thread hop.

**"What I think" (`me` register read-back, 0.11.73).** `enrich()` lists the newest eight `register:'me'` memories (`memory_list` gained a `register` filter) and renders them via `formatMyViewsBlock` (`recent-ponderings.js`) as the "What I think" dynamic section on ward-private turns, ahead of the ponderings block — each line carries its id for `update_memory_by_id`. This closes the loop opened by the `about_me` extractor route: a view the Familiar voiced last week reaches it this week. Gated rooms and static-only fetches skip it, like the ponderings.

**In-place edits (`schedule_edit`, 2026-09 audit).** Rename, move the start, or set/clear the end of an existing item by id (thin wrapper over the same `updateScheduleNode`). Before this the Familiar's only edits were `schedule_assign_time` (start only) and `schedule_set_lead`; a rename meant delete + re-add, losing the id and every consequence edge hanging off it. Rides the `schedule-write` surfacing module.

**Addressing schedule nodes by id (0.7.x).** Every schedule editing tool — `schedule_edit`, `schedule_assign_time`, `schedule_snooze_task`, `schedule_resolve`, and `schedule_delete` — is keyed by a node **id**, but the human-readable schedule renders **labels**. Both surfaces that show schedule state now also surface the ids the tools need, so the Familiar can *act on* what it can *see* (the CLAUDE.md operability rule: a tool whose key argument the Familiar can never name is a tool it can never use):
- **`[Temporal Context]`** (`temporal-format.js`) appends a compact `[schedule ids]` legend at the end of the block — mirroring the knowledge-graph id legend — listing `label [type] = id` for both routine phases and the window, deduped, skipping nodes with no id. This is the only path by which a **phase** id reaches the model (phases are otherwise label-only in "Today's rhythm").
- **`[Surface candidates]`** (`surface-context.js`) prints an `id:` line under each candidate, so a floating task surfaced for time-assignment carries its id in the same place the Familiar reads about it.

**`schedule_delete(id)` (0.7.x).** Permanently removes a schedule node — event, task, reminder, or routine **phase** — via `deleteScheduleNode` → Unruh `schedule_delete_node` (which returns `{ok, deleted}`; `deleted:false` means no such id). Distinct from `schedule_resolve`, which marks a node `done`/`cancelled` while *keeping the record*: delete *erases* it, and is the only way to remove a phase or clean up a duplicate/mistaken entry. The plumbing (`deleteScheduleNode` thalamus helper + the Unruh MCP tool) already existed end-to-end; it simply had no Familiar-facing tool until now — the classic "capability not reachable BY the Familiar" gap.

**Storage decision:** event records and reflection metadata live in `tomes/.surface-events.json` (per-embodiment, like ponderings). Identity-layer *insights* derived from them ("Eury crashes within 4h of skipping meals" — Eury here is the *reference* Familiar instance used in examples, **not** a universal name; each user's Familiar is named via the `{{char}}` config, and code/prompts never hard-code "Eury") get lifted to Phylactery's `custom/what_lapses_cost.md` only after the reflection LLM judges the pattern strong enough. The raw event stream belongs to Proto-Familiar; the durable knowledge belongs to the entity.

**`what_lapses_cost.md`** lives in Phylactery's `custom` category as `what_lapses_cost.md`. The Familiar writes via the reflection loop when patterns emerge. May not exist initially; surface-context assembly is null-tolerant.

Files: `surface-context.js`, `surface-events.js`, `docs/consequence-priors.md` (read from the repo root; after `surface-context.js` moved into `src/` the path missed it until 0.14.199).

## Deferred-action pattern (wants_to_save)

The autonomous pondering loop has no tool access — it's a background process that calls the LLM and writes to a tome, but can't call `save_memory` or `update_identity` during that call. The deferred-action pattern bridges this gap in two pillars:

**Pillar A (pondering-loop side, `pondering.js`):** When the Familiar notices, while pondering, that something fact-shaped wants to be filed, she records a `wants_to_save` intent in the tome entry instead of trying to write it there. Each intent has `kind` (tome/memory/identity), `summary` (what to save), and `acted_on: false`.

**Pillar B (chat-turn side, `recent-ponderings.js` + `thalamus.js`):** At the start of every live chat turn, `getUnactedIntents()` reads up to 5 unacted intents (oldest-first) from the ponderings tome. `enrich()` formats them as a `[Deferred intents from my free time]` block in the dynamic context — one entry per intent with the routing tool (`save_to_tome` / `save_memory` / `update_identity`) and the `(uid, index)` pair. The Familiar files each one at her own discretion during the turn. After each filing, she calls `acknowledge_deferred_intent(uid, index)`, which hits `POST /api/ponderings/intents/acted-on` and flips `acted_on` to `true` under the per-file lock.

The pattern is forward-compatible: any module that produces `wants_to_save` intents (pondering, reflection, future scan candidates) shares the same consumer infrastructure. No new LLM requests; the intents ride the existing chat turn.

**A fourth kind, `followup`, is minted straight into the tome (not via a pondering call) — `memorization.js`'s session extraction, via `createSessionFollowup()`.** It's the "I'll do that later" catch: a commitment the Familiar voiced in chat but never backed with a tool call. Unlike `tell` (auto-consumed after one live turn — the whole action IS the saying) it behaves like the filing kinds: it needs the real tool call before `acknowledge_deferred_intent`, because saying it again isn't doing it. It additionally ages out (dropped, `disposition:'aged-out'`) after `followupMaxAgeDays` so it doesn't nag forever. See the "Deferred follow-ups" note under `recent-ponderings.js` above and `docs/deferred-followups-build-spec.md`.

`injectDynamicAtDepth(messages, dynamicContent, depth)` +
`resolveDynamicDepth(settings)` live in `message-sanitize.mjs` (moved out of
`server.js` in 0.12.9 so both surfaces share one implementation); pure helpers,
`tests/depth-inject.test.mjs` guards the load-bearing invariant
*"messages[0..injectedAt-1] is the same reference as the input"* — without it,
the prefix-cache claim is hollow.

**Discord assembles in the SAME order as web (0.12.9).** Before this, the
`discord-gateway.js` turn dropped `enriched.dynamic` as a system message *after
all history* and carried **no `[Now]` anchor at all** — so on Discord the
Familiar's sense of "now" was one server-zone line buried mid-block, and the
dynamic context sat at the very bottom instead of riding just above the freshest
exchange. Both `handleTurn` (the live turn) and the ambient revisit path now
build the conversational tail first (`[…history, at-depth lore, the turn,
post-history]`), depth-inject `enriched.dynamic` into it via the shared
`assembleTurnMessages({systemContent, convo, dynamic, depth})` helper, and append
a ward-zone `[Now]` anchor last — re-appended per tool round by `runToolCallLoop`
on the live turn (matching web's `timeAnchor`), appended once on the single-shot
revisit. So the order on both surfaces is: static identity/Phylactery → bulk
conversation → dynamic (identity/Phylactery/Unruh) → last ~`depth` turns →
post-history prompt → `[Now]`. `tests/discord-gateway.test.mjs`
(`assembleTurnMessages` block) pins the ordering. **Dynamic-block *content* on
Discord (0.12.10):** `handleTurn` passes `liveTurn: decision.isWard`, so the
ward's own turns get the liveTurn-gated sections the web chat has (deferred
intents, knock-recall, recent-memory cross-check, gcal cue, spine sync — those
five are additionally `!gated`, so they render on a ward-PRIVATE turn and stay
hidden when the ward speaks in a shared guild), plus the two un-gated ward-state
reconciliations (handoff consume, standing demotion). A villager/ambient turn
keeps `liveTurn: false`. This is a *content*/side-effect axis, orthogonal to the
*ordering* fix above.

## Id scheme (0.8.x overhaul) — readable slugs, opaque everywhere

Model-facing ids are **label-derived word slugs with a short random
suffix** — `dentist-k3`, `weekly-cleaning-8f`, `sister-mira-k3`; label-less
rows (edges, handoffs) lean on their kind (`causes-x7k2`). Generated at the
three id seams (`unruh/db.slug_id`, `phylactery/db.slug_id`,
`pondering.shortPonderUid`), collision-checked at insert (`insert_with_slug_retry`
regrows the suffix, uuid4 as the final fallback). Why: a 32-hex uuid costs
~16 tokens per legend line and can't be read or reliably retyped by the
model; a slug costs ~3 and self-documents in tool calls.

**The invariants:**
- **Ids are opaque TEXT everywhere.** Nothing parses id shape — old uuid4-hex
  ids coexist with slugs forever; there is no migration and none is needed.
  Never write code that infers meaning from an id's format (the label in a
  slug is a *mnemonic snapshot at creation*, not a live pointer — renames
  don't re-key).
- **Path-facing validators accept both shapes.** `isValidEntryUid` /
  `VALID_GRAPH_ID_RE` / the export-endpoint check are `alnum+dash, bounded
  length` — traversal-proof without assuming UUID. Session ids, tome ids, and
  job ids remain strict UUIDs (`isValidUUID`).
- **Memories get slug ids too** (`content`-derived, `memory.create` →
  `db.insert_with_slug_retry`, `kind="mem"`). They're surfaced by
  recall/list/read, the consent block, graduation, and intention `refs`, so
  they follow the same readable-id rule as graph nodes. (An earlier note here
  claimed memories "stay integer ids — already cheap"; that was wrong — the id
  was `uuid.uuid4().hex`, not an integer, so it was exactly the expensive-hex
  case the scheme exists to fix. Legacy hex ids remain valid — ids are opaque
  TEXT.)
- **Discovery is a capability, not a legend.** The `[schedule ids]` /
  `[graph ids]` legends cover what's in view; `schedule_find` (label search,
  any horizon) is how the Familiar reaches everything else — see below.
- **Sessions and the outbox are model-facing too** (the Familiar browses
  `logs/` and greps `tomes/.outbox.json` via list_files/read_file), so they
  slug as well: session ids are `s-YYYYMMDD-xxxx` (the log FILENAME says
  which day it was; `get_session_info` returns the current one), outbox item
  ids are `<kind>-xxxxxx`. Session gates accept both shapes
  (`isValidSessionId`). Old session LOGS keep their historical uuid names —
  renaming archives would break cross-store references.
- **`convert_ids_to_slugs`** (Familiar tool) is the one-shot mechanical
  re-key for everything else: Unruh nodes/edges (`unruh_ids_to_slugs`, one
  transaction, FK-safe), Phylactery graph (`graph_ids_to_slugs`, incl.
  embedding rows), pondering uids, outbox item ids — and it follows the
  node-id mapping through the JSON stores that reference them (outbox
  originIds, projection-cue aging state, surface-event task_ids). Idempotent;
  no LLM judgment anywhere.

## Significant memories — the composite-key contract (regression guard)

This contract broke once already, silently, as a side effect of a fix.
Read this before touching ANYTHING that addresses a memory by date.

**The entity-core contract** (source of truth: `packages/entity-core/src/tools/memory.ts` in Psycheros):

- Significant memories are stored **one named file per milestone**:
  `data/memories/significant/{date}_{slug}.md`
  (e.g. `2026-06-11_why-melian-trusts-me.md`). The slug is mandatory in
  practice — two slugless saves on the same date collide on `{date}.md`
  and entity-core's merge-and-dedup destroys content (the original
  "significant memories disappearing" bug).
- `memory_list` returns significant entries with a **composite** `date`
  field: `` slug ? `${date}_${slug}` : date ``.
- `memory_read` / `memory_update` / `memory_delete` do **NOT** accept
  the composite form — they validate `date` against
  `/^\d{4}(-W\d{2}|(-\d{2})?(-\d{2})?)$/` and take `slug` as a
  **separate optional parameter**. An update that reaches entity-core
  without a slug relies on its fall-back-to-existing-slug behaviour to
  avoid writing a bare `{date}.md` that *shadows* the real
  `{date}_{slug}.md`.

So the identifier a consumer **sees** (from listings) is not the
identifier the write tools **accept**. Every seam between the two must
split the composite key.

**The single splitting point:** `cerebellum.parseMemoryKey(key)` →
`{ date, slug | null }` or `null`. Splits at the FIRST underscore
(dates never contain one; slugs may), and rejects slugs containing
dots or slashes so a key can never smuggle path segments. Do not
re-implement this split anywhere else.

**The seams that must honor the contract** (all wired as of 0.4.1-alpha):

| Seam | What it does |
|---|---|
| `GET/PUT/DELETE /api/entity/memories/:granularity/:date` (server.js) | Accepts the composite `:date`, splits via `parseMemoryKey`, passes `date` + `slug` separately to thalamus. **Never reintroduce a plain-date regex here.** |
| `GET/PUT/DELETE /api/entity/memories/by-id/:id` + `POST …/move` (server.js) | The unique-handle surface (registered BEFORE `:granularity/:date` so `by-id` isn't swallowed as a granularity). The only way to address one of many standalone facts that share a date; `…/move` re-files a mis-dated fact. |
| `thalamus.readMemory` / `updateMemory` / `deleteMemory` | Pass `slug` through to entity-core's tools. `updateMemory` without the slug is the shadow-file hazard. |
| `thalamus.readMemoryById` / `updateMemoryById` / `deleteMemoryById` / `moveMemoryDate` | By-id wrappers over the `memory_*_by_id` / `memory_move_date` MCP tools. `updateMemoryById` also carries `subjects` + `attributionConfidence` (the fuzzy-attribution re-resolution write path). |
| `thalamus.listUnresolvedAttributions` | Best-effort wrapper over `memory_list_unresolved_attributions` — memories with a real `attribution_confidence` below threshold, aged past `min_age_days`. Feeds the noticing re-sweep wake condition; returns `{items:[]}` on failure (never throws into the tick). |
| `update_memory` / `delete_memory` executors (cerebellum.js) | Split the model-supplied key; their tool descriptions teach the `YYYY-MM-DD_slug` addressing. |
| `read_memory_by_id` / `move_memory_date` / `update_memory_by_id` / `delete_memory_by_id` executors (cerebellum.js) | The Familiar's by-id surface; ids ride in on `recall` / `list_memories`. `move_memory_date` cleans up facts filed under the wrong day; `update_/delete_by_id` safely correct or remove ONE per-fact row. The by-date `update_memory`/`delete_memory` are journal-bucket/significant only (scoped `slug IS NULL`). |
| `save_memory` executor | Auto-derives the slug (`deriveMemorySlug`) and returns the composite key in its confirmation so the Familiar knows the address of what it just wrote. |
| Knowledge editor — memory panel (app.js) | Addresses every read/edit/move/delete by the row's `id` (0.7.61). It used to send the `granularity/date` key, which collided for standalone facts sharing a date — clicking any row opened the top one. By-id is the fix; don't regress it back to key-addressing. |

**How it broke the first time** (so it isn't repeated): originally,
significant saves had no slugs — listings returned plain dates and the
editor worked, but same-date saves destroyed each other. The slug fix
(0.3.x) made *writes* safe, which changed what `memory_list` returns —
and the read/edit/delete seams, still validating plain dates, started
rejecting every new entry with `invalid date format` (found
2026-06-11, fixed in 0.4.1-alpha). The lesson: the date+slug contract
spans multiple seams across two repos; a change to how memories are
*written* is also a change to how they are *addressed*, and every seam
in the table above must move together.

**The guard:** the `parseMemoryKey` suite + executor-hint tests in
`tests/cerebellum.test.mjs`. If a refactor makes those tests awkward,
that is the contract talking — update all seams together or stop.

## Autonomous loops — when and what

| Loop | Cadence | Off-switch | What it does |
|---|---|---|---|
| Memorization | 5s tick | `PROTO_FAMILIAR_MEMORIZE_DISABLED=1` | Drains queue of session-memorization jobs |
| Pondering | 1min tick + tier-based interval | Settings toggle + `PROTO_FAMILIAR_PONDERING_DISABLED=1` | Picks an interest, ponders it, writes a real tome entry. When web search is on, a tick may first do bounded unattended research (`ponder-research.js` + `ponder-web-budget.js`, §8.5): the model names searches/URLs, code executes the reads under a shared daily budget, sources are cited in the ponder and audited under surface `pondering`. Settings toggle + `PROTO_FAMILIAR_PONDER_WEB_DISABLED=1` |
| Reminders | 30s tick | `PROTO_FAMILIAR_REMINDERS_DISABLED=1` | Polls `reminders_due` (one-time) and the repeating reminders' due dates (`recurring-reminders.js`), enqueues into outbox, marks fired (per date for a series); same tick runs event lead-time alerts (`PROTO_FAMILIAR_EVENT_ALERTS_DISABLED=1` to silence those alone), the weather refresh (self-gated to a 6h cadence; `PROTO_FAMILIAR_WEATHER_DISABLED=1`), and elapsed-stamping of long-past unresolved events (self-gated hourly; `PROTO_FAMILIAR_ELAPSED_STAMP_DISABLED=1`) — both ride this tick rather than spinning their own loops |
| Page watches | 5min base tick + per-watch interval (~6h default, 15min floor) | Settings toggle + `PROTO_FAMILIAR_PAGE_WATCH_DISABLED=1` | Re-reads each watched URL over the static read path, diffs in code, and only on a real change asks the LLM whether to surface an outbox banner (§9 Horizon #1; `page-watch.js` + `page-watch-loop.js`). Inert until a watch is registered. `logs/page-watch-events.jsonl` |
| Silence triage | 5min tick + LLM-set cool-down | `PROTO_FAMILIAR_TRIAGE_DISABLED=1` | LLM decides "should I reach out?" given threat + silence |
| Warm reach-out | 10min tick + LLM-set cool-down | Settings toggle + `PROTO_FAMILIAR_WARMTH_DISABLED=1` | Warm non-crisis outreach (ward banner or warm-villager DM); stands down at moderate+ threat |
| Tome graduation | 30min tick (opt-in, default OFF) | Settings "Graduate tome knowledge" + `PROTO_FAMILIAR_TOME_GRADUATION_DISABLED=1` | Drains durable facts stranded in tomes → identity/memory/graph (relational facts resolve-or-create + dedup); confirmed route before tidy; consent-gated ward memory |
| Content-gating re-tag | 30min tick (opt-in, default OFF) | Settings "Review my private notes for content-sharing" + `PROTO_FAMILIAR_CONTENT_REGATE_DISABLED=1` | The Familiar reviews EXISTING ward-private ward-self facts and, with a batched judgment, opens the ones that may be content-gated (`audience → ward-content-gated`, optionally correcting the `content_tag`) while keeping the rest private. Conservative (unsure → keep; somebody else's own business → keep; a villager's own settings go first, `others-business.js`); code-selects candidates (ward-private + no summaries + no third-party subject only); a reviewed-tracker judges each once; every opening writes a `[DISCLOSURE NOTICE]` the ward reads + is revertible (`keep_memory_private`). Never on the chat path |
| Needs tracking | 30min tick (opt-in, default OFF) | Settings "Track unmet needs" + `PROTO_FAMILIAR_NEEDS_TRACKING_DISABLED=1` | Marks a recurring need-window's occurrence `missed` once its window elapses unresolved (the needs-fulfilment ledger). Stands down at moderate+ threat; only the lapse is made factual — never auto-confirms a projected consequence |
| Tracker projections | 30min tick (rides `trackersEnabled`, default ON) | `PROTO_FAMILIAR_TRACKER_PROJECTION_DISABLED=1` (or `PROTO_FAMILIAR_TRACKERS_DISABLED=1`) | T-C.3a. One atomic Unruh reconcile (`tracker_project`) mints/updates/resolves the ward-private projection NODES behind the derived tracker lines: a `reminder` per near-expiry pantry item (fires once on window-entry, deduped on the item's stock_ref, which a partial use keeps; resolved `done` when the item leaves the window or is used up) and one `hold` per predicted menses window (negative-space availability block, deduped on `cycle_index`, retired when superseded). Both carry `payload.sensitive` (stripped on gated turns). Code owns every date; not composed into the Familiar's toolset. Stands down at moderate+ threat (no pantry banner into a crisis) |
| Memory coverage sweep | 10min tick (default ON) | Settings "Memory coverage sweep" + `PROTO_FAMILIAR_MEMORY_SWEEP_DISABLED=1` | Memorizes PAST days that never ingested (day-anchoring Phase 2); skips today + completed days; only enqueues into the memorization worker — no LLM call of its own |
| Noticing | 20min base pulse + self-set cadence (default ON) | Settings "Let my Familiar notice on its own" + `PROTO_FAMILIAR_NOTICING_DISABLED=1` | The Familiar's own turn: code-gated wake conditions (due intentions, rhythm deviation, readiness gaps, aging intents/tasks, overdue events, fuzzy-attribution re-sweep) → bounded tool-using deliberation. The re-sweep resurfaces memories saved with a low real `attribution_confidence` (aged ≥1 day) so the Familiar re-resolves who a fact was really about (`recall`/`read_memory_by_id` → `update_memory_by_id` with corrected `subjects` + firmed `attribution_confidence`); gated by `noticingAttributionResweepEnabled` + `PROTO_FAMILIAR_ATTRIBUTION_RESWEEP_DISABLED=1`. Runs at ALL threat tiers (ward-signed no-stand-down); every decision-reaching tick logs to `logs/noticing-events.jsonl` |
| Media retention | 6h tick (default ON) | Settings toggle + `PROTO_FAMILIAR_MEDIA_RETENTION_DISABLED=1` | Voice Pass 4 §9, the 13th worker. Curates aged voice-clip SOUNDS: code gates pick candidates (audio past `voiceNoteRetentionDays`, not stripped, not `keep`, has a transcript) → ONE batched LLM judgment names which sounds to keep → the rest `media.stripAudio` (bytes gone, transcript+meta+slugs survive). The transcript ALWAYS survives. Fail-soft: an LLM error or unparseable response keeps everything that pass (never strips on doubt). Defers during a live call + at moderate+ threat |
| Google Calendar sync | 60s wake + ward interval (hourly default; opt-in, default OFF) | Settings "Google Calendar sync" + `PROTO_FAMILIAR_GCAL_DISABLED=1` | Fetch the ward's iCal feed → Unruh `gcal_ingest` (parse + reconcile + change-classify) → route ONLY `new` ids to the projection cue. Failure degrades silently and never reconciles deletions |
| Discord gateway | 30s supervisor | Settings toggle + `PROTO_FAMILIAR_DISCORD_DISABLED=1` | Bidirectional Discord presence; follows Settings (token/enable) without restart |
| Threat detection | per chat msg (in-band) | `PROTO_FAMILIAR_THREAT_DISABLED=1` | Patterns score my human's text; tracker accumulates with decay |

The autonomous loops do not run during shutdown — server.js's SIGTERM
handler awaits each loop's `stop*()` before closing the MCP children.

### Provider-call deadlines (0.14.64)

Every loop above guards its tick with an in-flight flag (`_activeTick` /
`_active`) that clears only when the tick settles. A provider can send response
headers and then hold the socket open with keep-alive bytes and no answer;
Node's fetch (undici) has only idle timeouts (300s), which a trickle resets
forever, so an unbounded call never settles and the loop stops for good —
silently. Before this, that applied to pondering, warm reach-out, tome
graduation, content re-tag, media retention, page watches, silence triage
(which also held trusted-contact escalation, run from the same tick), noticing,
and memorization (its extraction was bounded, but the image describe it awaits
first was not).

| Path | Bound | On expiry |
|---|---|---|
| `callProviderChat` default (pondering, reach-out, tome graduation, content re-tag, media retention, page watch, vision describe, guide chat, voice greeting) | 300s per call (`PROVIDER_CALL_TIMEOUT_MS`; `PROTO_FAMILIAR_LLM_CALL_TIMEOUT_MS` overrides) | Throws `TimeoutError` naming provider/model; each caller's existing failure path runs (the tick errors and logs; the guard clears; the next tick runs) |
| Silence triage (ward-signed) | 180s (`TRIAGE_CALL_TIMEOUT_MS`) | Safe default `wait` + `failed` + reason → triage event log; next tick re-checks (`FAILED_RECHECK_MS`) |
| Noticing (ward-signed) | 180s per call, 600s per deliberation | Partial result kept: acted if a proactive tool already ran, else `deliberation_failed`; logged with `timedOut` |
| Memorization extraction | 120s default, ward-tunable (`phylacteryLlmTimeoutS`) | Unchanged (pre-existing) |
| Discord turn | 180s per call, 10 min per turn | See *Turn deadlines (0.14.63)* |
| `/api/chat` non-streaming requests (tool-loop rounds, raw path, outgoing-filter rewrite) | Client disconnect + 300s (`providerCallTimeoutMs`) | 504 `No complete answer from <provider> within Ns…` (logged); a filter rewrite fails CLOSED to the safe refusal |
| `/api/chat` streaming requests | Client disconnect only (a long stream is legitimate; my human can stop it) | — |
| `/v1/*` compatibility endpoints | The external client's disconnect, carried into their loopback call to `/api/chat` | — |
| `/api/video-understand` (Gemini File API) | Client disconnect + per step: 30s upload start / status poll, 10 min byte upload, 300s generateContent | `{ok:false}` naming the step (`generateContent: no answer from Google within 300s`) |

300s is deliberate for the background default: undici's own `headersTimeout`
already kills any non-trickling non-stream call at 300s, so this bound never
cuts an answer that would have arrived — only a socket that was never going to
deliver.

### Stuck-tick watchdog (0.14.67, `src/util/tick-guard.js`)

Bounding provider calls doesn't bound everything else a tick awaits (an MCP
call, a tool, a file lock). Every background loop now uses one shared guard,
`createTickGuard({ name, watchdogMs, onRelease })`, instead of fourteen copies
of `if (_activeTick) return; … finally { _activeTick = null }`. It never lets
ticks overlap and hands a busy caller the in-flight tick. A tick still running
after `watchdogMs` is RELEASED: logged loudly, counted, and the next tick may
run. The stuck tick keeps going in the background (arbitrary awaits can't be
force-cancelled), but its `tick` handle is marked `abandoned` and its `signal`
aborted, and if it ever finishes that's logged too. `settle()` (used by every
`stop*`) waits for the in-flight tick but never past its watchdog, so shutdown
can't hang on it either. `tickGuardStatus()` (running / startedAt / released /
lastReleasedAt per loop) is on `GET /api/health` as `tickGuards`. **A new loop
must use the guard, with a watchdog well above its longest legitimate tick**
(releasing a slow-but-healthy tick lets the next one overlap it).

| Loop | Watchdog | Notes |
|---|---|---|
| reminders | 5 min | a stuck tick means no reminder fires; a late duplicate is absorbed by the outbox `originId` dedup |
| silence triage (ward-signed) | 10 min | release reported through `onTick` as `tick_released` → triage event log, and the trusted-contact escalation check runs then |
| needs-tracking + gauge ladder (ward-signed) | 10 min | logged; when the crisis teeth fire is unchanged |
| memory sweep, tracker projections | 10 min | no LLM in the tick |
| warm reach-out, page watch, gcal sync, media retention | 15 min | |
| noticing (ward-signed) | 20 min | release reported as `tick_released` → noticing-events, no wait-streak change |
| pondering, tome graduation, content re-tag | 30 min | multi-call ticks |
| memorization | 60 min | a released job stays `processing` until its run finishes or the next boot recovers it; the job id is logged |

**Client disconnect (0.14.66, `src/server/upstream-abort.js`).** Since Node 16
a request's `'close'` fires when its BODY has been read, not when the client
leaves — so `/api/chat`'s old `req.on('close')` listener, attached after
`express.json()` and enrichment, never fired: a closed tab, a voice turn that
gave up, or an external client hanging up left the provider request running
(tokens spent, socket held; forever against a trickling provider).
`clientDisconnectSignal(res)` listens on the RESPONSE's `'close'` (with
`writableFinished` false), attached at the top of each handler, and every
upstream fetch carries it. Every upstream body read on these routes is inside a
`try` that classifies the failure (`upstreamFailure`: 499 client gone / 504
deadline / 502 network) — Express 4 does not catch a rejected async handler and
Node exits on an unhandled rejection, so before this a provider dropping the
connection mid-reply on the raw path crashed the whole server (verified against
the real route on `main`).

**A throwing route can't take the server down (0.14.68,
`src/server/async-routes.js`).** That crash class wasn't specific to upstream
reads: ANY throw in any of the ~200 async routes, outside the route's own
`try`, exited the process (Express 4 + Node's unhandled-rejection exit). Found
live while verifying this: `/api/chat` with a `null` entry in `messages`
crashed the server on `m.role`. `guardAsyncRoutes(app)` runs right after
`express()` and wraps every handler registered through
`app.get/post/put/patch/delete/all`, so a rejected handler goes to `next(err)`
(a reason-less rejection still arrives as an error, never as "continue");
`asyncRouteErrorHandler()` is the LAST `app.use` before `app.listen` and
answers `{ error }` — the error's own 4xx/5xx status if it has one (the body
parser's 400/413), else 500 — logging the route and stack loudly; a response
that already started is ended, never left hanging. Rules: register routes on
`app` itself (a separate `express.Router()` is not wrapped), and keep the error
handler the last registration. It is deliberately NOT a process-wide
`unhandledRejection` swallow, which would hide bugs and leave the request
hanging. The specific `null`-entry input is now a 400 at the route
(`malformedMessageIndex` in `/api/chat` and `/api/debug-prompt`).

## Voice — Pass 0 (the bench tool and its supply chain)

Voice owns its own milestone (`docs/voice-build-spec.md`). Pass 0 is the
measuring pass: it ships no speech, only the machinery that decides what a
ward's machine can actually run and what it costs them. Five modules, all
pure or file-local, none on the chat path.

| module | owns |
|---|---|
| `voice-models.js` | The manifest + tier composition. Two INDEPENDENT axes — capability (`read-aloud` / `listening` / `listening-plus`) × voice engine (`pocket` / `piper`) — and the §0.7 footprint ceilings, checked by `evaluatePlan()`. ASR languages are a table; `availableAsrLangs()` returns only curated **and** pinned ones so a menu cannot offer what cannot be fetched. |
| `voice-footprint.js` | On-disk measurement per category and the free-space pre-flight. Fails **closed**: unreadable free space refuses a download rather than guessing. Splits re-fetchable MACHINE artifacts from the Familiar's own SELF (memories, tomes, graph, kept media) — only machine artifacts are ever reclaimable. |
| `voice-fetch.js` | Pre-flight → refuse-unpinned → stream-and-hash → verify → content-addressed install. Blobs stored once and hardlinked; reclaiming one model can never take a blob another still needs. |
| `voice-extract.js` | Archive unpacking. Verify-THEN-unpack, two independent path-traversal defences, temp-then-rename so a failure leaves no half-installed directory. `.installed.json` records which archive produced a model directory. |
| `voice-catalogue.js` | Which reference voice clips may ship, and on what terms. |
| `voice-bench.js` | The measurements: WER (real word-level edit distance with the operation mix), RTF at 1 and 2 streams, TTS time-to-first-chunk, and the §4 interference phase. Report renders to markdown + JSON. |

**The supply chain is three-way (spec §0.8):** the `sherpa-onnx-node` binding
and its per-platform binary come from npm (optionalDependency, one platform
per ward); the models are fetched on first enable from pinned URLs with
sha256; bench fixtures are vendored so WER is comparable across wards.

**Pins are machine-written, never typed.** `voice-model-pins.json` is produced
by `scripts/pin-audio-models.mjs`, which downloads a candidate, hashes it in
flight, and — for archives — unpacks it to record the size it occupies on
disk. `applyPins()` accepts only whole records (https url, 64-hex sha256,
positive byte count), so a half-pin can never become a fetchable model. This
is the exact-values rule made structural: there is no line in source for
anyone to type a hash into.

**Download size and disk size are different numbers, and both matter.** bz2
archives expand (the German decoder: 55 MB fetched, 68 MB unpacked). The §0.7
ceilings are checked against DISK; the pre-flight is checked against PEAK —
during install the archive and its unpacked copy both exist, and sizing only
the download would start a fetch that cannot finish, on precisely the
nearly-full machines the budget exists to protect.

**Licensing is enforced in code, not remembered.** `shippableSources()` gates
on the licence field; non-commercial sources (Expresso, EARS) cannot reach the
shipped set of a GPL distribution, and stay listed *with their reasons* so
nobody rediscovers and re-litigates them. The NOTICE text is generated from
the catalogue so a credit cannot be dropped by editing prose.

**Ward-supplied voice clips are allowed and are handled as personal use.**
PocketTTS clones zero-shot from a ~10 s clip, so a ward may use a voice that
means something to them. `mayLeaveTheMachine()` fails closed — such a clip
never rides out in a diagnostic, bench report or shared surface — but
`belongsInIdentityBackup()` is true for every voice, because a restored
Familiar that comes back sounding like a stranger is a continuity break. The
two questions are orthogonal by design.

⚠️ **Aspirational, not wired (found in the Pass 1 audit).**
`belongsInIdentityBackup()` has no caller: Phylactery's backup is Python and
never asks this JavaScript function anything, so **voices do not currently
survive a backup/restore**. The predicate encodes the right intent and is
tested; what is missing is a decision about where backup responsibility for
non-Phylactery files lives. Do not read this paragraph as describing working
behaviour.

## Voice — Pass 1 (speaking, and why it took four attempts)

Read-aloud runs as a **two-step HTTP flow** so planning and speaking can be
paid for separately:

| endpoint | cost | what it does |
|---|---|---|
| `POST /api/voice/speech-plan` | none | markdown → speakable text, returns a short-lived `say-xxxxxx` id |
| `GET /api/voice/tts/:id` | a model + generation | streams a wav — engine-branched (see below) |

The browser gets the whole shape of a message immediately, then points an
`<audio>` at the streaming URL. `GET /api/voice/tts/:id` takes **one of two
paths, by engine** (`resolved.backend`):

- **`pocket` (sidecar, default):** streams out of ONE generation per
  `splitForGeneration` part (ordinary messages are a single part). The KV cache
  carries the whole message, so there is nothing to drift and no tail to drop —
  responsiveness from streaming, completeness for free. Never pre-split into
  small utterances; that would force a clone per piece and reintroduce seams.
- **`sherpa` (built-in fallback):** **buffered self-healing**
  (`speakUnitsSelfHealing`, `voice-generation.js`). The message is split into
  small units (`SMALL_UTTERANCE_CHARS`), each generated to a full clip and
  checked against `renderDroppedWords` *before* any of its audio is written. A
  short one is re-spoken with a bumped seed (which breaks sherpa's deterministic
  early-EOS); if it stays short it drops to sentence granularity, each verified
  and emitted once. Costs a small delay before the first words; buys the
  guarantee that no sentence silently vanishes. Any still-short sentence is
  counted and logged — never dressed up as success.

### The four bugs, in the order they were found

Each looked like the previous one's fix had failed. They were different.

1. **No seed.** PocketTTS re-seeds its sampler *per sentence* inside one
   `generate` call (`NormalDataGenerator normal_gen(0, stddev, seed)`), and
   upstream's default is `-1` — random every time. Three sentences came out as
   three speakers. The seed lives in the untyped `extra` map, which is why
   neither the JS typedefs nor the compiled strings list it; **the C++ header
   does**. `voice-generation.js` now fixes it, and refuses `-1` rather than
   forwarding "surprise me".

2. **The runt fragment.** `SplitLongSentence` splits at `max_char_in_sentence`
   and drops the remainder into its own chunk — after `MergeShortSentences` has
   already run, so it is never merged back. A 205-char sentence became
   `[…199 chars, 'real.']`. `'real.'` hit EOS at step 0, and upstream's
   `if (eos_step > 0 …)` never fires for zero, so the loop ran its whole frame
   budget: up to 40 s of degenerating noise. Fixed by prevention (thresholds
   raised, `capSentenceLength` guarantees a minimum piece) **and** containment
   (`runawaySampleLimit`, clamped below the frame ceiling so it can always
   fire).

3. **The reference recording.** Upstream: *"the audio quality of the sample is
   also reproduced."* Kyutai use `_enhanced` for every VCTK voice; our picker
   defaulted to `original`. Measured: same pitch, same duration, ~23% more
   high-frequency energy. The bundled clip is now the enhanced one.

4. **LM state resets per utterance.** `GenerateSingleSentence` opens with
   `GetLmMainInitState()`. Merging (`min_char_in_sentence` 30 → 400) made resets
   rarer — drift moved from per-sentence to per-paragraph — but the port offers
   no way to continue a trajectory across a call. That is what the sidecar
   exists for.

   **A fixed 400 was not enough, and my human heard it** ("it swaps through
   different voices at different points of the message" — within one message,
   built-in engine only, never the sidecar). 400 makes an *ordinary* message one
   trajectory but leaves a long one as several, and every extra utterance is
   another voice.

   **The one-utterance "fix" was reverted — it dropped words.** Sizing the whole
   message as one utterance (`wholeUtteranceMin`, briefly shipped) does give one
   voice, but PocketTTS was trained on sentence-length audio and reaches EOS
   early on a very long "sentence", swallowing the tail: measured, an 899-char
   message rendered in half the duration (36 chars/s — impossible for real
   speech). So there is **no single built-in setting that wins both** — small
   drifts the voice, large drops content. That is the whole reason `pocket` is
   the default now (its KV cache needs no resets), and the reason the built-in
   read-aloud path *verifies and re-speaks* instead of trusting one big
   generation (see "read-aloud", above). `MIN_CHAR_IN_SENTENCE` stays 400 for
   the hand-it-one-trajectory paths; the self-healing path deliberately uses the
   much smaller `SMALL_UTTERANCE_CHARS` so a dropped sentence is detectable.

### Two backends, one protocol

`voice-backend.js` decides which process speaks. Both talk the framed stdio
protocol in `audio-frame.js`, so `audio-worker-host.js` supervises them
identically — parking, backoff and idle unload were written once.

| | `pocket` (default) | `sherpa` (built-in fallback) |
|---|---|---|
| worker | `voicebox/` (Python) | `audio-worker.mjs` |
| cost | ~600 MB installed | ships; ~216 MB |
| model | `english_2026-04` | `2026-01` (only ONNX export) |
| continuity | `copy_state=False` carries the KV cache | resets per utterance |

`pocket` is the **default** because it does not drop the tail of a long message
the way sherpa's per-utterance reset does. But nothing downloads at boot: a
machine with no venv still speaks immediately, because `resolveBackend` **falls
back to sherpa and says so** (`fellBackFrom: 'pocket'`, in the log and on
`/api/voice/status`). The ~600 MB is fetched **on first use** —
`autoInstallSidecarIfDefault` fires from the read-aloud path (never from status
polling, so opening Settings pulls nothing), with visible, cancellable progress;
selecting `pocket` in Settings starts the same download (the selection is the
consent). The worker is built on first use; the old one is stopped before the
new starts so two engines never hold models in RAM at once.

**Runtime fall-back, not just install-time.** `resolveBackend` only knows whether
pocket's *files* are present — it can't see that torch's native library won't
load (Windows "[WinError 126] … c10.dll" from a missing Visual C++ runtime, a
corrupt install). So `currentAudioWorker` **verifies a freshly-built pocket
worker actually loads** (one `ping`, which runs the torch import + model load, so
it doubles as a warm-up) and, if it can't, tears it down and rebuilds on sherpa —
same `fellBackFrom: 'pocket'` shape. The result is cached (`pocketBroken`) so a
known-bad pocket isn't respawned every turn, and cleared by `stopAudioWorker` so
a repair (Fix Kyutai) + fresh worker is re-verified rather than demoted forever.
This is why a missing VC++ runtime now means a *lesser voice*, not silence.

**Why a clean Windows box hits this at all:** torch's Windows wheels are built
against the MSVC runtime, and `uv`'s standalone Python doesn't ship it the way
conda does (astral-sh/uv#18413) — a dev machine usually already has the redist
from something else, a fresh one doesn't, so "same hardware, mine works, theirs
doesn't." `ensureWindowsMsvcRuntime` (voice-backend.js) closes that gap: on
Windows it installs cgohlke's `msvc-runtime` wheel into the venv to ACQUIRE the
runtime DLLs, then **copies them into `torch/lib`** — because the wheel drops
them beside python.exe (sys.prefix / Scripts), which is *not* where torch looks.
torch loads c10.dll from `torch/lib` and Python 3.8+ resolves that DLL's own
dependencies from `torch/lib` + `add_dll_directory` dirs + system dirs only —
never sys.prefix or PATH — so the runtime is discoverable only if it sits in
`torch/lib` itself (the first version of this fix installed the wheel and stopped
there, and Kyutai still failed with WinError 126). The copy is a pure, testable
helper (`placeMsvcRuntimeBesideTorch`), idempotent, re-run after every venv sync.
No admin, no system-wide redist. It runs from **every** install/repair path (the
`ensure-voicebox.mjs` CLI, the Settings/first-use auto-install it shells, and
`rebuildVoicebox`), best-effort (older Python has no wheel → the built-in engine
still covers it). `POST /api/voice/fix-kyutai` rebuilds the venv, adds the
runtime, and proves torch imports before declaring success (returning the
official-redist hint only when even that isn't enough); it stops the audio
worker first so Windows can delete the venv python.

**Provisioned at install, not just first use.** The three installers (`install.sh`,
`install.bat`, `scripts/win/install.ps1`) run the voice setup on a **fresh install**
(Kyutai via `ensure-voicebox.mjs --install` + the listening models via
`ensure-audio-models.mjs`), so a new user isn't left to discover a download or
troubleshoot a half-set-up engine. Heavy, so it's fresh-install-only and skippable
with `PF_SKIP_VOICE_INSTALL=1`; every step is non-fatal (a machine that can't fetch
voice still gets a Familiar on the built-in engine). First-use auto-download still
exists as the fallback for installs that skipped it.

**Speed & expressiveness (`voiceTts.speed`, `voiceTts.temperature`).** User-tunable
in Settings → Chat → Voice. The two engines honour them differently: **sherpa** takes
both **per request** (threaded from settings into each TTS call); **pocket** takes no
speed (`generate_audio_stream` has none — reported `unsupported`) and bakes
temperature in at **model-load** time via `PF_TTS_TEMPERATURE`, so `resolveBackend`
puts the chosen temperature in the pocket worker's spawn env and `currentAudioWorker`
respawns the worker when that env changes (an env-signature compare) — which is why a
temperature change takes effect on the next spoken message, not mid-utterance. The UI
says as much. All voice settings now live under **Chat** (the engine picker, Fix
Kyutai, voice call, tuning, read-aloud); only the **Voice benchmark** stays in
Diagnostics.

**Listening is not governed by this default.** `listeningWorker()` resolves
sherpa **by name** (not via the default, which is now `pocket`) — the recogniser
is always a sherpa model, and routing a voice note to the Python speaker would
make it fail. Flipping the speaking default must never move the listener.

Install can still be run by hand with `node scripts/ensure-voicebox.mjs
--install`. Deliberately **not** in the prestart hook: downloading 600 MB
because someone typed `npm start` would be hostile on a full laptop — hence
first-*use*, not first-*boot*.

### Text preparation (`voice-speech.js`)

Markdown is written to be *read*; spoken verbatim it becomes "asterisk asterisk
careful asterisk asterisk". The translation is lossy on purpose. Code blocks
are **summarised** (`(py code block, 4 lines)`) — unreadable spelled out,
invisible if dropped. LLM-emitted `[HH:MM]` is stripped, because speaking a
fabricated time asserts it. Curly quotes and ellipses are normalised to ASCII:
the tokenizer has 4000 tokens and **no token contains them**, so SentencePiece
byte-falls-back and an ordinary apostrophe becomes three rarely-seen tokens.

### Media store

`media.js` holds images *and* audio in one content-addressed store —
`MEDIA_KINDS` derives kind and extension from a single lookup, so a voice note
can no longer be stored as an image carrying an audio extension. The audience
tag, dedup and slug ids were written once and cover both. Size ceilings are
per-kind (`maxBytesForKind`): 6 MB for an image, 24 MB for audio, because one
number cannot serve both — the image cap would have cut a voice note off at
three minutes.

### Voice notes (Pass 1) — shipped 0.10.x

New HTTP surface: `POST /api/media` (now `image/*` **and** `audio/*`),
`POST /api/media/:id/transcribe`, `POST /api/media/:id/transcript` (the ward's
correction), `POST /api/voice/ward-voice`, `GET /api/voice/local`, and
`POST /api/voice/install-models` taking `{what:'speak'|'listen'|'call'}`.

- **A transcript my human can correct** (`correctTranscript` in
  `voice-transcribe.js`). A recogniser mishears names and anyone whose speech it
  wasn't trained on — "wish me luck" came back as "Wish May Look" — and the
  transcript is not decoration: it is what the Familiar reads in the turn, what
  memorisation folds, and what the asset's slug was minted from, so a
  mis-hearing is wrong everywhere at once. The correction keeps what the
  recogniser actually heard as `description.auto` (never overwritten by a second
  correction) and marks `corrected:true`, so nothing downstream mistakes it for
  the Familiar's own hearing. It also **re-graduates the slug** from the
  corrected words (`setAssetDescription(..., {regraduate:true})`) — a note
  findable only as `wish-may-look-x7` becomes findable by what was said — while
  every old slug keeps resolving forever (ids are opaque; nothing may break).
  The composer chip carries the edit affordance, so the fix happens before the
  note is ever sent.

The listen-once-keep-forever path, deliberately shaped as vision's twin.

```
browser                     server                        worker
───────                     ──────                        ──────
MediaRecorder (webm/opus)
  → decodeAudioData
  → OfflineAudioContext ──── 16 kHz mono wav
  → encodeWav                     │
        POST /api/media ──────────┴─→ saveAsset  kind:'audio'
                                        durationSec read from the header
        POST /api/media/:id/transcribe
                                    → transcribeAsset ──→ load  asr-offline
                                                     ──→ transcribe wavPath
                                    ← text cached in `description`
                                      slug graduates: snd-4kf2p1 → bins-tonight-x7
chat turn:  hearVoiceNotes() ──→ ensureTranscribed (BEFORE prompt assembly)
            materializeAttachments ──→ [voice note bins-tonight-x7, 0:41: …]
```

- **The browser converts, not the server.** `MediaRecorder` gives webm/opus or
  mp4/aac; nothing server-side can decode either without a media library, and
  the recogniser wants 16 kHz mono PCM. The browser already contains a decoder
  and resampler, so conversion happens where it is free and the store keeps the
  one format it can always read — with no codec dependency years later.
- **The transcript lives in `description`**, the same slot an image's caption
  uses. Every consumer (stand-in builder, slug graduation, memorization's fold)
  already treats that field as "the words I have for this thing" and needed no
  change. That is also why a transcript outlives its bytes.
- **Audio never rides as provider content-parts.** Gated in
  `materializeAttachments`' live-eligibility check, not at the use site, so a
  future audio modality is one condition to relax.
- **`audio-worker-current.js`** owns TWO workers, deliberately.
  `currentAudioWorker()` follows my human's speaking choice (sherpa or the
  voicebox sidecar); `listeningWorker()` is pinned to sherpa always, because the
  recogniser is a sherpa model and which voice SPEAKS has nothing to do with it.
  Conflating them meant that choosing the voicebox voice sent every voice note
  to a Python process that cannot listen. Both live here rather than in
  `server.js` so Discord reaches the same ones — the shape of the RULE C
  incident. `voice-transcribe.js`'s `hearVoiceNotes()` is the one call both
  surfaces make; see the voice spec's §14.5 surface matrix.
- **⚠️ Never leave a placeholder for an op that has an implementation.** The
  OPS table in `audio-worker.mjs` carried `transcribe` twice — real handler,
  plus a leftover stub — and the duplicate key silently won, killing voice notes
  for four rounds of testing. `npm run audit:wiring` check 8 now fails on a
  duplicate member in a top-level dispatch table, and a pipeline test spawns the
  real worker rather than a stub. Full account in the voice spec §14.7 and
  CLAUDE.md's verification-errors section.
- **Failure reasons are enumerated, not improvised.** Everything the worker or
  its supervisor can return has words for my human in `transcriptProblem()`
  (public/app.js), and a test derives the list from the emitting source — a
  hand-written version missed `no-engine`, and an unmapped reason shows as
  "I couldn't make this one out", which blames my human's diction for a routing
  bug.
- **Two consents, not one.** `voiceEnabled` (default OFF) governs everything
  that hears. Read-aloud does not depend on it — it is an accessibility
  surface. `PROTO_FAMILIAR_VOICE_DISABLED=1` kills both.
- **The recogniser is SenseVoice** (`asr-offline`, zh/en/ja/ko/yue in one
  model, punctuation + inverse text normalisation built in). Decoded offline,
  once, with nobody waiting — so accuracy is the only axis and the streaming
  models stay unfetched until live calls in Pass 2.
- **Streaming ASR is the Pass 2 worker spine (2a, landed).** Alongside the
  offline recogniser the worker now loads an `asr-streaming` role (an online
  zipformer transducer) and a `vad` role (Silero). `asrStream` opens a
  per-`streamId` session; inbound `KIND_PCM` frames route straight to
  `feedDecoder`, which runs sherpa's online contract (accept → decode-while-
  ready → `getResult`) and emits unsolicited `asr-partial` / `asr-final` frames
  as text forms and endpoints fire; `asrStreamStop` flushes the tail and drops
  the session. Endpoint rules live in one named constant (`ASR_ENDPOINT`),
  tunable against the §6.1 latency budget on the ward's hardware. Verified on
  the real engine — chunked decoding is byte-identical to a whole-file decode,
  and a spawned-child pipeline test (guarded by `PF_ASR_STREAMING_MODEL_DIR`,
  skipped in CI) streams a wav through the actual worker and asserts partials +
  a final. The `call-engine.js` that drives these (and fetches the model) is 2b.
- **`call-engine.js` is the platform-neutral call spine (2b).** It owns
  everything that is not transport — the `CallAdapter` registry, the one-call
  lifecycle, `tomes/.call-state.json` (`{active, callId, since}`; the compute
  governor's gate, read fail-safe via `isCallActiveFromFile`, cleared at boot by
  `clearStaleCallState`), speaker→stream routing to the streaming worker,
  endpoint→turn assembly, and `endUtterance` (push-to-talk's explicit boundary,
  finalising via the 2a stop→reopen). An adapter provides transport only
  (`joinCall`/`leaveCall`/`playAudio`/`stopPlayback`, pushing inbound audio
  through engine hooks) so the next platform is a transport-only job; the turn
  runner is an injected `onTurn` seam server.js wires to the chat path. Hard
  off-switch `PROTO_FAMILIAR_VOICE_CALL_DISABLED=1`. The web adapter + the real
  `onTurn` wiring are the next 2b slice.
  - **Barge-in is engine-level and noise-robust (0.11.53).** The engine handles
    `asr-partial` in `onWorkerFrame`: while it's `speaking`, a recognised partial
    that clears a 2-char floor AND passes the same `transcriptFilter`
    (`isLikelyNoiseTranscript`) the finals use → `adapter.stopPlayback()` (once per
    playback, `bargeSent` guard). Barging on *recognised words* (not raw audio
    onset) is what rejects coughs/keyboard/fans/music — non-speech never decodes to
    words. Transport-neutral: it's the trigger the Discord adapter had been missing
    entirely (nothing called its `stopPlayback` before), and an additive backstop
    to the web adapter's instant browser-driven `{t:'barge'}`. Off-switch
    `PROTO_FAMILIAR_VOICE_BARGE_DISABLED=1` (default ON). A per-reply **barge-window log** (0.11.81) makes a non-firing barge legible — `barge window: N partial(s) heard while speaking, barged=…` — so 0 heard (no words reached the engine over its own speech: a timing/receive gap) is distinguishable from N heard but held by a guard (`too-short`/`filtered-as-noise`). The `{barged:true}` return
    → `onReplyInterrupted` recording is unchanged.
  - **Non-fatal group joins (0.11.53).** The Discord adapter's `sub.on('data')`
    handler is now fully wrapped in try/catch: the opusscript shared-heap move a
    second speaker's decoder triggers (detaching an existing decoder's buffer) can
    throw in the resample *after* the guarded `decode()`, and that used to escape
    the stream event and crash the whole voice stack on a subsequent join. Now a
    bad frame is logged (rate-limited) and skipped; the call continues for everyone
    else (graceful degradation).
  - **Hybrid ASR (ward-configurable, default ON).** The streaming 20 M zipformer
    is lossy (uppercase, no punctuation, weak on hard words). Since a call
    utterance has an explicit boundary (Discord speaking-end / web release), the
    engine uses streaming only for endpointing and re-transcribes the finished
    clip with the accurate offline model (SenseVoice — the same one voice notes
    use). `audio-worker.mjs` buffers the utterance and `emitFinal` runs the
    offline pass on finalize, falling back to the streaming text if the offline
    model isn't loaded or errors (graceful). The engine loads `asr-offline`
    alongside `asr-streaming` at call start when enabled and opens each stream
    with `offlineFinal`. Setting `voiceCallOfflineTranscribe`; off-switch
    `PROTO_FAMILIAR_VOICE_OFFLINE_ASR_DISABLED=1`. Benefits web and Discord calls
    equally (both share the engine + worker).
- **`voice-discord-adapter.js` is the Discord transport (Pass 3).** A second
  `CallAdapter` behind the same contract, so `call-engine.js` is untouched. Its
  only real work is the two format seams: inbound Opus (48 kHz stereo, decoded
  by `opusscript`) → 16 kHz mono for the ASR, and the engine's 24 kHz mono reply
  → 48 kHz stereo for `createAudioResource(Raw)`. Discord's own SPEAKING
  start/end events are the utterance boundary (no push-to-talk, no VAD), but the
  per-speaker subscription+decoder is opened once and kept OPEN for the whole
  call — subscribing reactively on each speaking-start clipped the first ~30–60 ms
  of every utterance ("Okay"→"KY"), so the events now only gate whether decoded
  audio feeds the engine or a small pre-roll buffer (flushed at onset); the
  subscription is torn down on channel-leave, not utterance-end. The `@discordjs/voice` functions + the
  Opus decoder are injected, so the whole adapter is unit-tested against a fake
  connection (`tests/voice-discord-adapter.test.mjs`); the resample helpers are
  pure and exported. The gateway voice bridge lives in `discord-gateway.js`
  (`GUILD_VOICE_STATES` intent bit 7; `discordVoiceAdapterCreator(guildId)` whose
  `sendPayload` is `wsSend`, so the library sends op 4 itself; `VOICE_STATE_UPDATE`
  + `VOICE_SERVER_UPDATE` dispatch forwarding; a `setVoiceRosterListener` seam for
  who-is-in-the-channel). `voice-discord-server.js` (`attachDiscordVoice`) wires
  it to a `call-engine`, shares the web path's ASR/TTS workers (the streamed
  synthesizer is now `voice-synthesize.js`, used by both transports — extracted,
  not copy-pasted), guards one-call-at-a-time across both transports via
  `isCallActiveFromFile`, and exposes `joinVoiceCall`/`leaveVoiceCall`.
  `server.js` attaches it at boot and registers it as the gateway's voice
  controller (`setDiscordVoiceController`), so a ward-only `!call`/`!join` (join
  the ward's current VC, found from tracked voice states) and `!leave` drive it.
  Off-switch `PROTO_FAMILIAR_DISCORD_VOICE_DISABLED=1`. **Pass 3b:** the ward's
  voice runs a real ward-private chat turn via `voice-chat-turn.js` — the shared
  `/api/chat` spoken turn (RULE-A guarantees) the web call also uses — wrapped by
  the same `createVoiceTurnRunner` (ward-only threat scoring, speakable,
  synthesize). **Tools on a call (`voiceCallToolsEnabled`, default ON; hard
  off-switch `PROTO_FAMILIAR_VOICE_CALL_TOOLS_DISABLED`):** the turn sends
  `runToolLoop: true`, so a spoken request actually acts; `/api/chat` caps
  voiceMode tool rounds at `VOICE_CALL_MAX_TOOL_ROUNDS` (4, vs the typed
  `toolRoundsPerTurn`) so a call can't spiral into a research session, and the
  model's per-round preamble (from `_toolRounds`) is spoken ahead of the answer
  so tool-use is announced, not silent. **Whimsy filler (`voiceCallSoundEffects`,
  default OFF; env `PROTO_FAMILIAR_VOICE_CALL_SFX_DISABLED`; `voice-call-sfx.js`):**
  a quiet "rummaging" sound played only when a reply is genuinely slow. The call
  engine starts an injected `makeThinkingSound({shouldStop})` looping PCM stream
  after `thinkingSoundDelayMs` (1s) IF the turn hasn't returned, and stops it via
  `stopPlayback` (barge-in's own path) the instant the reply is ready — every
  seam wrapped so a filler hiccup can never delay or drop the reply. The sound is
  a code-generated rustle (`generateRustlePcm`) or a ward-supplied WAV
  (`voiceCallSoundEffectPath`, `parseWavToMonoPcm`, falling back to generated). A **registered villager**'s voice runs a turn gated to the ROOM's
  audience (ward-signed §5): the speaker slug resolves → user id (`refToUser`) →
  villager, the audience input `{location, participants}` is built from the
  complete VC roster (`discordVoiceChannelMembers`, seeded from `GUILD_CREATE`
  voice_states), and that object is the `sessionAudience` — so `/api/chat` scopes
  recall (`audiences`/`topicGrants`), withholds ward-private, tags storage. The
  villager turn carries **no ward-private history**, so it can't leak; storage is
  split per audience tag; a **stranger** is transcribed but never answered/stored
  (fail-closed); threat stays ward-only. The gated turn carries no tools. **Pass 3c (partial):** the ward-only
  `join_voice_call`/`leave_voice_call` Familiar tools (`cerebellum.js`
  `VOICE_CALL_TOOLS`, appended for the ward in `composeDiscordTools`, off under the
  hard switch) let her join/leave on natural language — the gateway injects
  `voiceJoin`/`voiceLeave` into the ward turn's tool ctx (no import cycle; it owns
  the controller + who's-in-which-VC), resolving the channel from the ward's
  current VC or a `<#id>` they mentioned so the Familiar names no argument. The
  per-location **call-mode dropdown** (`village.js` `callMode` off/summon/auto;
  default summon so `!call` always works, auto-join opt-in) governs joining: `off`
  refuses even `!call` (`locationCallModeFor`), `auto` joins hands-free when the
  ward enters a VC (`maybeAutoJoinVoice` off `VOICE_STATE_UPDATE`). **Pass 3d —
  group-call presence & attribution** (`voice-presence.js`, pure): in a group call
  (2+ humans) each turn is prefixed with the speaker's real name — my human's
  included, marked `(WARD)` (0.11.18) so I never read their words as my own or a
  villager's — in the live transcript and stored call history (solo calls unchanged;
  the memory write still carries the speaker as its own field). The same
  disambiguation covers multi-party **text** rooms: `attributeUserContent`
  (`discord-gateway.js`) prefixes every guild-channel turn — a villager as
  `[Name]:`, my human as `[Name (WARD)]:` — while a one-on-one ward DM stays raw
  (there's only us). Baked into the stored content so it replays identically. Names come from a
  gateway user-object cache (`gw.userInfo`, seeded from `GUILD_CREATE` members +
  `VOICE_STATE_UPDATE.member`) via `nameForVoiceUser`/`discordVoiceDisplayName`,
  with the villager name winning through a one-read `villagerByAlias`. A
  first-person "who's here / who joined or left" note is surfaced once per roster
  change (annotation only — like the room-sound note, never stored, never moves
  threat, gate untouched), and a leak-free spoken **greeting** (`voiceProactiveGreetings`,
  default ON) welcomes a non-ward arrival via the engine's `speakProactive` so it
  rides the next silence gap, deduped per stay and stood down at moderate+ threat.
  Off-switches `PROTO_FAMILIAR_VOICE_PRESENCE_DISABLED=1` (whole layer) /
  `PROTO_FAMILIAR_VOICE_GREETINGS_DISABLED=1` (spoken hello only). **opusscript
  shared-heap decode fix** (0.11.10): opusscript keeps one emscripten heap across
  all `OpusScript` instances and caches heap views at construction, so allocating a
  new per-speaker decoder (a second speaker joining) can grow the heap and detach
  the existing decoders' views → "memory access out of bounds" on their next packet
  (an existing speaker went silent when another joined). `decodeOpus` in
  `voice-discord-adapter.js` rebuilds the decoder on the current heap and retries
  the packet once (no audio lost, stream stays open; converges once the roster
  stabilises); a truly bad packet is skipped with a rate-limited warning, and an
  oversized packet (> `MAX_OPUS_PACKET`) is dropped before it can overflow the
  input buffer. All speakers including other bots are decoded (two Familiars by
  voice is supported). **Noise/silence
  polish** lives in `call-engine.js` as two options both call servers pass:
  `transcriptFilter` (drops ambient noise the recogniser guessed as CJK, via
  `isLikelyNoiseTranscript`) and `turnSettleMs` (coalesces sentences within a pause
  into one turn so the Familiar doesn't interrupt; ward-tunable `voiceCallSettleMs`,
  Discord always / web open-mic only). Ward-verified live (no gateway/UDP/Opus in CI). Deps: `@discordjs/voice` **≥0.19.2** (0.18 uses an
  older voice gateway with no DAVE and can no longer complete Discord's current
  voice handshake — it stalls `connecting → signalling`; 0.19 is gateway v8 +
  DAVE + the multi-transition fix), `opusscript` (pure-JS Opus, only needed once
  audio flows), `@noble/ciphers` (pure-JS transport encryption, primary) with
  `libsodium-wrappers` as a WASM fallback, and `@snazzah/davey` (DAVE E2EE — a
  napi-rs native module that ships PREBUILT binaries, so no compiler; pulled in by
  `@discordjs/voice`). `loadDiscordVoiceDeps` probes the transport ciphers up
  front, logs the active one, and fails the join FAST with a clear message if none
  load (a broken libsodium ESM build — seen on Windows AND Linux — otherwise
  stalls for 30s instead of naming the cause).

## Voice — Pass 4 (who is speaking, proactive voice, curation) — IN PROGRESS

The "who is speaking" spine is built as pure, testable modules ahead of the live
wiring (so the safety-critical logic is verifiable without audio):

- **`voice-embedding.js`** — pure vector math (cosine similarity, L2 normalise,
  averaged enrolment). Fail-soft: garbage → 0, never NaN/throw (it runs on the
  live-call path).
- **`voiceprints.js`** — the LOCAL biometric store, `tomes/.voiceprints.json`
  (git-ignored, never synced, never leaves the embodiment). Ward print + opt-in
  per-villager prints. `enrolledPrints()` feeds the diarizer. Never throws on a
  missing/corrupt file.
- **`voice-guest-watchdog.js`** (SAFETY-CRITICAL, ward-signed §8.2) — the privacy
  state machine. ENTER on N=3 consecutive non-ward segments; RELEASE only on BOTH
  M=6 ward segments AND ≥90 s quiet; instant spoken-release ONLY in a
  ward-matched segment (un-fakeable), plus manual/UI release. Emits transitions
  for logging; the `voiceGuestPolicy` (ignore/note/gate) is the caller's, never
  decided here. Any behavioural change needs the ward, like the audience gate.
- **`voice-diarize.js`** (§8.3) — mixed-stream matcher: enrolled prints first,
  then short-lived online clusters (guest-1/guest-2); unmatched → stranger-tier
  (fail-closed). **Wired into the call engine (open-mic path):** the engine's
  `diarize` + `diarizeSegments` seams run the stage only in open-mic mode with the
  model present — on each finalized utterance the buffered PCM is embedded and
  `diarize()` resolves `{ref,name}`; the turn is attributed to that speaker.
  `voice-call-server.js` builds a per-call diarizer **only when a ward print
  exists** (no baseline → no diarization, call stays ward-private), and `runTurn`
  gates the audience **fail-closed**: any non-ward voice sets a
  stranger/villager-present audience BEFORE anything that could throw, so a guest's
  turn can never read ward-private context. A matched villager carries their
  id+name (their real circle resolves via `/api/chat`); a guest is `someone`. The
  stored transcript labels the diarized speaker. Push-to-talk is untouched (§8.2
  watchdog owns it). Off-switch `PROTO_FAMILIAR_VOICE_DIARIZE_DISABLED=1`.
- **`voice-audio-tags.js` + `voice-tagging.js`** (§8.4) — room-sound tagging,
  **annotation-only** this milestone. `voice-audio-tags.js` is the pure classifier:
  it DROPS human-vocalisation labels (speech, shouting, crying, laughter — the
  care-detection territory §8.4 defers to its own ward-signed spec) and bare
  acoustic-environment labels, keeps salient non-human sounds above a confidence
  floor, and phrases them into one "[I can hear … in the room]" line.
  `voice-tagging.js` is the plumbing: `createTagSegment` (the engine seam — loads
  the tagging model on the worker, runs the `tag` op, returns RAW AudioSet events)
  and `createRoomListener` (per-call dedup → one-off note). The engine's
  `tagSegment` seam runs on each finalized utterance (independent of speaker ID —
  different model); both call servers inject the classified line as a **one-off
  system note, never stored, never touching the threat tier**. Inert until the
  ward's `voiceAudioTaggingEnabled` (default OFF) AND the model is installed.
  Off-switch `PROTO_FAMILIAR_AUDIO_TAGGING_DISABLED=1`.
- **Worker op** (`audio-worker.mjs`): `role:'speaker'` loads the
  `SpeakerEmbeddingExtractor` (sherpa `BASE_MODELS` id `speaker-embed`, unpinned
  until `pin-audio-models.mjs speaker-embed <url>` records its sha); the `embed`
  op turns a wav OR raw VAD samples into a number[] voiceprint. `role:'tagging'`
  loads the zipformer AudioSet `AudioTagging` model (id `tagging-audioset`, pinned
  via `pin-audio-models.mjs tagging-audioset --upstream`); the `tag` op turns a wav
  OR raw samples into AudioSet events. Both: too-short/absent → honest
  `not-ready`/`not-loaded`, never a fabricated result.

Shipped alongside:

- **Voice-escalation factor** (§10, ward-signed §16.4) — `contactDeadlineFor`
  shortens the trusted-contact clock (×`voiceEscalationFactor`, default 0.5,
  clamped [0.25, 1]) ONLY when a triage check-in was confirmed spoken into a live
  call with the ward present (`delivery['voice-call'].{status:'delivered',
  wardPresent:true}`). Tightens toward action only.
- **Media-retention loop** — see the Autonomous-loops table (13th worker).
- **Proactive voice → Discord (§7, `voice-discord-server.js`)** — the Discord half
  of the web `voice-call` push adapter, registered under the SAME `voice-call`
  name so a check-in spoken here earns the §10 escalation factor identically.
  Two paths: (1) a live Discord call → speak the item into it; (2) no call +
  `voiceProactiveJoin` (default OFF, ward toggle) + my human sitting in a VC →
  transient join → speak → leave. BOTH gated on `wardVoiceState().wardAlone` —
  a private check-in is never spoken where a villager/stranger (or any
  unidentified member — fail-closed) can hear; when it can't be spoken privately
  the adapter declines and the item still lands via the private channels
  (webhook / bot-DM). The two `voice-call` factories never both deliver: at most
  one voice connection is live (the shared call-state lock), and the proactive-join
  branch stands down whenever any call is active (`isCallActiveFromFileSync` +
  a delivery-time re-check), so the single delivery record is never overwritten.
  `findWardVoiceChannel` (discord-gateway) locates my human's VC across guilds.
  Off-switch: the whole feature rides `PROTO_FAMILIAR_DISCORD_VOICE_DISABLED=1`.

**Pass 4 complete.** Shipped: enrolment endpoints + UI; the guest watchdog +
diarizer integration into the call engine (§8.2/§8.3); the web AND Discord
`voice-call` push adapters (proactive voice + §7 Discord proactive-join);
ward-voice threat scoring (§10, ward-signed §16.1); the speaker-model pin/download
(`voice-pin.js` + the in-UI downloader); and room-sound tagging (§8.4,
annotation-only). The audio-tagging model still needs its live pin
(`pin-audio-models.mjs tagging-audioset --upstream`), the same last step as the
speaker models. The long-term care-detection ambition on top of §8.4 is a
separate, ward-signed spec and deliberately NOT built here.

- **Text-in-voice interleave (`voice-discord-server.js` + `call-engine.js`)** — a
  Discord voice channel carries a small attached text chat that shares the voice
  channel's id. While a call is live there, a message TYPED into that chat becomes
  a spoken turn interleaved into the same call: the repair path ("that word was
  'Phylactery', not 'philosophy'") and a way to show me a picture mid-call. The
  gateway intercepts a MESSAGE_CREATE on the live call's channel
  (`isCallOnChannel`) and hands it to `handleCallText`, which resolves the speaker
  itself (ward / registered villager / stranger — a stranger falls through to
  normal text handling, fail-closed; my own + other bots' messages are skipped),
  then feeds it through the engine's new **`injectTextTurn`** — the SAME
  `handleTurn` → `runOneTurn` → `onTurn` → adapter-playback machinery a spoken turn
  uses, so the reply is spoken aloud and the turn is gated to the call's audience
  (who can HEAR it — the VC roster's lowest clearance) and stored in the same
  per-tag session. The engine stays transport-neutral: a text turn is just a turn
  tagged `source:'text'` carrying opaque `textNotes`. **Images:** an image shared
  in the call chat is ingested at the CALL's audience tag (via `ingestDiscordMedia`,
  which keeps the ward/villager-yes / stranger-never gate) and DESCRIBED
  (`describeAsset`, look-once-keep-forever), and the description rides in as a
  one-off `textNotes` note — so I can talk about a picture even on a voice model
  that can't see. A caption + image → caption is the turn, image rides as a note;
  an image with no caption → the description becomes the turn. Off-switch
  `PROTO_FAMILIAR_VOICE_TEXT_INTERLEAVE_DISABLED=1` (default ON; falls the whole
  feature back to normal text handling).

## Avatar piping (0.14.135, `src/avatar/`)

Familiar ships no face. It provides the piping a face needs (docs/avatar-build-spec.md): the Familiar's own mood, and a registry for the apps that show it. The first app is the maintainer's own desktop buddy, kept outside the repo.

- **The mood is the Familiar's.** It changes it with a `[mood:name]` tag on a reply or with `set_mood`. The vocabulary is the registered apps' moods; a name that isn't one changes nothing. The mood holds for `avatarMoodHoldHours` (default 4), then reads as the resting face.
- **The tag never leaves.** Stripped and turned into the mood at:
  - both web stream paths (tool loop: `chainStreamGuards(dsml, mood)`; no-tools: whole lines through the guard, held text flushed before `[DONE]`), each sending one `_avatarMood` event;
  - the non-streamed reply (`gateNonStreamReply` takes it first, every room) and `_recoveredReply`;
  - the turn recorder's `persist` (every surface's stored assistant text, tool-round preambles and cut-off partials included);
  - Discord `deliverReply`;
  - TTS input (`speakableText`);
  - warm and noticing knocks, which carry the mood on the outbox item (`meta.mood`).
- **Mood changes run one at a time (0.14.144).** `setMood` is serialized. Three `set_mood` calls in one reply used to run at once and each read the old mood, so the last one deduped itself as "no change". The face stuck on the second, and every later call for that mood was swallowed too. A reply that opens with `[name]` for a mood the face has (`[mad]`, not `[mood:mad]`) counts as the tag (`takeLeadingMoodShorthand` / `createMoodShorthandGuard` in `mood-tag.js`, `splitReplyMood` in `avatar-state.js`). It's handled at every boundary the full tag is: the stream guards, `takeReplyMood`, the turn record and voice. It applies only at the very start and only for known names.
- **set_mood** is a core tool, offered only while the piping is on and an app is active; its description is rebuilt from the vocabulary (`setMoodDescription`). Not on the villager allowlist.
- **HTTP:** `GET /api/avatar/clients`, `PUT|DELETE /api/avatar/clients/:id`, `GET /api/avatar/state[?client=id]`. Off (404) with the Settings toggle ("Let avatar apps show my Familiar's face") or `PROTO_FAMILIAR_AVATAR_DISABLED=1`.
- **The live feed (0.14.136, `avatar-feed.js`):** `GET /api/avatar/events[?client=id]` (SSE) opens with `hello` (the snapshot `GET /api/avatar/state` also returns: mood, vocabulary, busy, sleepy, unread), then:
  - `mood`, from `avatarEvents`;
  - `busy` and `idle`, from the turn recorder's `begin` and `finish`/`settle`, and only for turns facing my human (a Discord villager DM or group room never shows);
  - `sleepy`, which is my human's quiet hours (`active-hours.js` `quietConfigFromSettings` + `isQuietNow`, the one parser warm knocks, noticing and gauge escalation also use) with no turn for 30 min, checked once a minute while an app is connected;
  - `outbox`, from `outbox.js` `outboxEvents`, emitted after the write and never on a dedup;
  - `reply` (0.14.137), each reply to my human with its mood tag gone (`noteReply`): from the turn recorder's `finish` (web, voice) and from `deliverReply` in a ward-private Discord room. Never for a room someone else is in, and never when someone else typed the message (`userMessage.speaker`: a listed web speaker, the Claude Code bridge);
  - `ping` every 25 s.

  The mood and outbox listeners and the quiet-hours check exist only while some app is connected.
- **`POST /api/outbox/:id/seen { surface }`** records `seenBy[surface]` and never acknowledges, so a triage item still settles only on my human's reply.

## Security design

- **API key handling:** key travels browser → `localhost` only. Server
  uses it once per request and discards. Browser persists in
  `localStorage`; don't use on shared / untrusted devices.
- **Path traversal:** all file-backed endpoints validate IDs against
  strict UUID regex before constructing paths. Covers session logs,
  Tome IDs, Tome entry UIDs.
- **Rate limiting:** `POST /api/chat` is per-IP, 20/min, in-memory.
- **Prompt inspector + temporal editor + threat surface:** unauthenticated.
  Intended for localhost. Disable / firewall before any non-loopback
  deployment.
- **MCP child processes:** Phylactery + Unruh run as local stdio children
  (Python via uv), reading/writing only their own `data/` dirs. No network
  listener of their own; reachable only through thalamus over stdio.
- **Input size:** `express.json` capped at 4MB; per-field memory + identity
  writes capped at 8KB.
- **Tailscale gate:** server binds `0.0.0.0` but rejects non-loopback
  with `403` until the in-UI Tailscale toggle is on. Toggle endpoint
  is itself unauthenticated — leave off unless you trust the network.
- **Trusted-contact outreach (M12c):** Discord webhook only. Every
  outbound is duplicated into the user's chat outbox (`kind:
  'outbound_alert'`) so there is no covert contact. Hallucinated
  contact names are server-side rejected. Empty contacts list = no
  outreach possible. See
  [docs/threat-detection.md](threat-detection.md).
- **No telemetry:** no data leaves localhost except the proxied LLM
  request to the user-configured provider.

## Related docs

- [`CLAUDE.md`](../CLAUDE.md) — agent guide, philosophy, robust-over-cheap,
  proactivity-is-desired, entity-as-subject conventions.
- [`docs/threat-detection.md`](threat-detection.md) — the caring spine
  in detail, off-switches, every signal pattern.
- [`docs/caring-spine-build-plan.md`](caring-spine-build-plan.md) — the
  per-step build path that landed the spine.
- [`docs/cerebellum-design.md`](cerebellum-design.md) — the motor
  module's design rationale: the efferent symmetry, the thalamus
  boundary, tool dispatch, channel adapters, the escalation veto
  window.
- [`docs/unruh-design.md`](unruh-design.md) — temporal-context module.
- [`docs/phylactery-design.md`](phylactery-design.md) — canonical self-store
  design rationale (original design by Zari Lewis / Psycheros).
- [`docs/phylactery-build-spec.md`](phylactery-build-spec.md) — imperative
  build instruction for the Phylactery milestone (A→B→G→…).
- [`docs/research/`](research/) — research notes that feed future
  design decisions (task-handling obstacles, etc.).

## How my intentions end (0.14.170, ward decision)

The ward's aim: the list empties by acting on it, not by deleting. Until 0.14.170 a "say" intention
closed by being shown on one turn, five at a time; a project could be thought about but had nowhere
to keep how far it got; habits sat in the to-do list; and text was cut at 400 characters on save.

- **Said means said (`src/schedule/said-check.js`).** `enrich()` returns `nextContactShown`; after a
  live reply (web, voice, ward Discord DM, beside the promise catch) `settleSaidAfterTurn` closes the
  "say" ones the reply said. Clear cases are settled by shared words; the rest get one small question
  (`src/util/small-model.js`, memorization connection). No answer → the doubtful ones rest until the
  next conversation, so nothing is asked twice in a row. Log: `logs/said-events.jsonl`. Since 0.14.187
  the same question also covers which things from my human's list I brought up (see "`raised` tagging"),
  since 0.14.191 also the ones I had in view earlier that day and my own messages.
- **One or two at a time.** `NEXT_CONTACT_CAP` = 2, dated asks first (`namesADay`), then the ones
  that have come up in the fewest conversations. Unruh counts showings (`shown_in_contact`,
  `contacts_shown`); one comes up on 3 turns of a conversation at most, then rests.
- **No trace, no close (`src/schedule/intention-trace.js`).** `intention_done` takes `ids`, `how`
  (did / said / answered / folded) and `went_into`; the app looks that id up (intention, memory, tome
  entry, graph node) and closes nothing if it isn't there. In a quiet moment or a sitting a "say" one
  only closes with a trace: nothing is said to my human there except by a reach-out, which closes its own.
- **Habits and wishes (`intention-kinds.js`, `practice-line.js`).** Trigger kinds `practice` and
  `wish` are never due and don't count as open. `intention_mark_fired` on a practice adds a mark
  (`marks_json`). At most one habit comes up on a live turn, when the words match, once a day each, in
  the per-turn section; one not caught for 45 days stops coming up. None of it touches the identity
  or the cached prompt.
- **Whole text.** `what`/`why`/`note` hold 4,000 characters and refuse more with the count.
  `intention_list` groups by purpose, says when it shows only a start, and shows one whole by id
  (`ids` in Unruh, however old or finished it is; it used to look among the newest 500 only).
- **Projects keep state:** `note`, `blocked_on`, `worked_at` (`intention_sitting` in Unruh).
- **Changing one (0.14.196, `intention-change.js`).** `intention_set` with an id keeps `note` and
  `blocked_on`, because most changes are the same thing in better words. `intention_update` returns
  them as they were (`had`), and the result says what's still on it; `clear: ["waiting_for", "note"]`
  takes them off and says what they were. Only `clear` deletes: an empty field counts as not given,
  since models fill unused fields with empty text. `refs`, `condition` and `visibility` only go on a
  new one, and the result says so.

## Saying things to other people (0.14.172, ward decision)

What I want to say to someone who isn't my human is a `villager_tell` in Phylactery (a readable id, a
content tag, one person), not an intention on my own list.

- **How it gets there.** `note_to_tell_villager` (by name; `intention_ids` moves intentions over, closed
  as `moved` with the new id as trace), or a ponder's "tell" with a recipient. A tell that opens with
  "Ask Sam…" and names nobody is Sam's too (`personNamedIn`). The ponder lists everyone I could write
  to or share a room with (`peopleICanReach`), no longer eight at most.
- **How it comes up.** `held-thoughts.js`: when that person writes and I answer, in a DM or a room, one
  at a time (two in a DM), read with that room's own audiences and topic grants (a missing gate is a
  closed one). After the reply the said-check drops what I said; after two turns unsaid it rests six
  hours. A `[pass]` doesn't count as a turn.
- **Writing first.** `reach-policy.js` by the person's stance (`relationToFamiliar`): warm → a DM, then
  a shared room (bots can't be DMed); neutral → only a shared room; unaware (also when nothing is
  chosen), tolerates-for-ward, wary-of-ai and hostile → not at all. A room counts only when set to `active`. Who is where:
  `room-presence.js` (`tomes/.room-presence.json`, names no words, seeded once from recent logs).
- **One path out.** `reach-person.js` is used by the warm reach-out and by `relay_message` in a noticing
  turn or a sitting (`ctx.noticing` / `ctx.sitting`). Each way is checked for who reads there: the
  restricted-memory search on the room's tag, holding when it can't run, and a held tell only where the
  room's gate shows it. The tripwire and the mirror to my human are the relay's own. When my human asks
  for a relay, the stance doesn't apply.
- **Nicknames (0.14.181, `src/village/names.js`).** A Village entry can carry `nicknames` ("Also called" in the
  editor, `also_called` / `no_longer_called` on `village_upsert`). Everything that works out who somebody
  means uses this module; nothing compares `v.name` on its own:
  - *Who a message is for* (`personToReach`: `relay_message`, `note_to_tell_villager`): id, name, nickname
    or handle. If several people match, the only one with a Discord account. Otherwise nothing goes and
    the answer lists the ids.
  - *Who a text is about* (`personCalled`: memory subjects): the only match, or the one really named that.
    A nickname two people share counts as nobody registered, so the fact is asked about.
  - *Which trusted contact a crisis message is for* (`src/safety/crisis-contacts.js`, 0.14.185, ward-signed): the
    name on the list goes first, and the Village is read only when nobody has it. It finds people already on
    `trustedContacts` and adds nobody. Two possible people means nobody is picked; the tool's answer names
    them, and a safety check that couldn't place a name says so in its log line (`decision.contactProblem`).
  - *Spotting a name in a text* (`namesOf` / `namesToSpot` / `villageNames`): the [Village] cards, the extraction
    legend, tome notes' circles and share tags, "Ask Moth whether…", tool surfacing.
  - Nicknames are shown in shared rooms like the name is; the editor and the tool say a legal or old name
    goes in private notes. **The room gate ignores them** (`resolveParticipant`): anyone can call themselves
    anything, so a nickname never earns a circle.
  - `village_upsert` won't add a second entry under a name somebody already goes by, and the editor says so
    when two entries share one.
- **Trusted contacts (0.14.185, ward-signed).** `settings.trustedContacts` is the one list of people the
  Familiar may write to in a crisis. An entry is somebody my human picked from the Village
  (`{name, channel: 'discord', villagerId}`) or a name with a webhook (`{name, channel, webhook}`). Every
  crisis path (`contact_trusted_person`, `POST /api/contact-trusted-person`, the safety check's held message,
  a gauge's opt-in reach) ends in `deliverToTrustedContact`: a picked person gets a DM through
  `relayToDiscord`, recorded in the Familiar's conversation with them, the others their webhook. The mirror to
  my human is the same for both. The keep-between-us list is swapped out of the text and never holds it
  back. A picked person goes by the name the Village has now, and is found by their nicknames and handle.
  The Emergency Contacts circle adds nobody to the list; it only comes first in the picker (Village →
  Trusted contacts), which also says when a listed person can't be reached. The reach-out stances don't
  apply: being on this list is my human's explicit yes.
- **A relay that didn't go out** is a line in `logs/relays.jsonl` (`sent: false`, `why`; keep-between-us
  matches blanked), held ones included. One my human okays later is recorded as sent, in that person's
  conversation too. The reasons talk about the Village entry ("there's no Discord account on their Village
  entry"), not about what the person thinks.
- **To a whole room** on my own idea (`reachRoom`): a server room set to `active`, same check; a DM by its
  location key is refused, so the stance can't be sidestepped.
- **Where I see them.** The noticing brief (context, never a wake condition) and `intention_list` when
  it's just my human and me. `intention_drop` lets one go.

| Surface | Held things come up | Writing first |
|---|---|---|
| Discord DM / room, a villager writes | yes, gated | — |
| Web chat with a listed speaker, voice calls | not yet | — |
| Noticing, sittings | listed | `relay_message`, by stance |
| Live turn with my human | in `intention_list` | `relay_message`, as asked |

## Sittings on my own projects (0.14.171, ward decision)

A `free_time` project was only ever a topic to ponder, and pondering is one writing step with no
tools. Now a pondering tick can become a sitting (`src/pondering/project-sitting.js`, wired by
`takeProjectSitting` in server.js): a turn of my own with the noticing toolset minus the knock and
the pacing, plus `sitting_result`. No new loop: `runOneTick` offers the tick to `takeSitting` first,
and with sittings on, projects leave the pondering pick.

- **When.** `projectSittingsPerDay` (default 2, 0–8) per ward-local day, at least 2–6 h apart, never
  at high/severe concern. A sitting whose model never answered doesn't count.
- **Which.** The brief lists them: the one left partway first, then the longest waiting; three in a
  row on one and another goes first; blocked ones listed apart. I pick.
- **How it ends.** `sitting_result` → Unruh `intention_sitting`: done / progress / blocked with a
  note. "Done" is refused when nothing but bookkeeping ran. Cut off, or no result written: my closing
  words become the note on the project (RULE B).
- **Bounds.** `runNoticingToolLoop`'s deadlines and the ward's round budget; the ticked fallback
  connections. Feature connection `projects`.
- **Seen.** `logs/project-sittings.jsonl`, `GET /api/project-sittings`, Loops & logs → Own projects
  (with token cost). My next live turn with my human carries `[What I worked on since we last
  talked]` once, in the per-turn section.
- Hard-off: `PROTO_FAMILIAR_PROJECT_SITTINGS_DISABLED=1`.

**Found on the way:** `enrich()` awaited the contact clock between starting its lookups and the
`allSettled` that listens for them, so with Phylactery down a live turn ended the process on an
unheard rejection. The clock is read first now, and `unhandledRejection` is logged instead of fatal.

## When a connection fails (0.14.168)

Triage, Discord replies and calls each knew one connection. When that connection's plan was used
up, they failed until it reset, even with other working connections saved; a fallback that only
walked the ward's own order would not have helped, because that order can be empty.
`fullConnectionChain(settings, first, {others})` (`src/util/connection-chain.js`) is the list
for calls that must not end in silence: `first`, the main connection, `fallbackConnectionIds`,
then, with `others`, every other saved connection, those on a different provider than `first`
first. It skips unready ones, retired models (`isModelGone`) and entries that would send the
same request. `chainCaller` walks it, sticky, with a `worthy(err)` rule per caller. Setting
`fallbackAnyConnection` (default ON, Connections modal) governs the `others` step.

| Path | Chain | Moves on when |
|---|---|---|
| Triage (`callTriageDeliberation`) | full, with others | any failure, or an answer with no readable decision; one look at most `TRIAGE_TOTAL_TIMEOUT_MS` (6 min) |
| Discord, my human's own turn (`handleTurn`) | full, with others | `replyFallbackWorthy`: all but an overflow (rollover), an empty answer, or a 400 while tools were offered (plain reply on the same connection first) |
| Discord, villager and ambient turns | full, without others | the same |
| Discord revisits | one connection | n/a: unprompted |
| Voice calls, web and Discord (`voice-chat-turn.js`) | full; others only for my human's own words | no answer after that connection's own retry; the 90 s turn limit covers all of them, so a hung provider uses it up |
| Web chat (`getConnectionSequence`, public/app.js) | the same order, walked in the page | error or empty reply, before any tool ran |
| Noticing, vision describe | `connectionChain` / `describeChain` | as signed for each |
| Memory work: extraction, promise catch, said check, log contents, tome tagging and graduation (`src/memory/memory-connection.js`, 0.14.179) | full, without others; just its own with `memoryFallbacksEnabled: false` | any failure |
| The butler (`src/butler/run-order.js`, 0.14.180) | full, without others; its own connection first | any failure; "too many requests" waits 6 s and asks the same one once more first |
| Claude Code bridge | one connection | n/a: the session is told and can resend |

A Discord turn stays with the connection that answered, so tool rounds are never re-run. A
connection that can't see gets the picture stand-ins (`messagesFor`). When several were tried
and none answered, my human reads what each one said (`allConnectionsFailedNote`), in their own
private chat only. `turn-tools.jsonl` and `triage-events.jsonl` list the tries.

Memory work stays off the unticked connections: those are for my human's own turns and safety
checks. A queued job keeps the connection it was queued with as `first`, and stays with the one
that answered for the rest of that job. When none does, the job's `lastError` names each one.
Phylactery's own consolidation still knows one connection (it gets it at spawn): a failed roll-up
leaves its sources alone and runs again on the next pass.

**The app says so when nobody can answer (`src/safety/unreachable.js`, 0.14.169, ward-approved).** A
failed safety check looks like a calm one from outside, so when a triage look, or a reply to my
human (Discord, a call, or the web chat via `POST /api/unreachable/reply-failed`), fails on every
connection tried, `noteNobodyAnswered` sends one code-built outbox item (`kind: 'unreachable'`,
banner + the push channels) with each connection's reason (`failureReason`). At high/severe it
carries the crisis lines; if concern first gets there during the outage, one more message brings
them. `noteAnswered` (any success on those paths) sends the all-clear. State in
`tomes/.unreachable.json` survives a restart. While it's on, a probe walks the same chain every 10
minutes (30 after the first hour). A look whose answers just couldn't be read doesn't count: the
connection works. Never contacts anyone else. Setting `unreachableAlertEnabled` (default ON);
hard-off `PROTO_FAMILIAR_UNREACHABLE_ALERT_DISABLED=1`. The crisis text has one source,
`src/safety/crisis-lines.js` (also `show_crisis_resources`): the line for my human's time zone
first, every other line always after it.

**A busy file is waited out (`src/util/busy-file.js`, 0.14.169).** State files are written to
`<file>.tmp` and renamed over the old one. On Windows that fails with EPERM while anything has the
old file open, even for a one-millisecond read, so an outbox item could be lost to the page's poll.
`replaceFile` / `readFileSteady` retry for about a second and a half; the outbox and `json-state.js`
use them. The outbox also no longer reads a busy file as an empty queue, which would have let the
next save drop everything in it. Other modules with their own `fsp.rename(tmp, file)` still have the
plain rename; a new state writer uses `replaceFile`.

## Offline ASR model choice (0.11.84)

The voice-note / call FINAL transcription model is ward-selectable. `offline-asr-models.js`
is the single source of truth: three entries keyed `sensevoice` (default, multilingual,
bundled), `whisper` (opt-in, multilingual, more accurate, heavier), `parakeet` (opt-in,
English-only NeMo transducer — the one that supports hotword/name biasing). Each has its own
`models/audio/<dir>` so switching never overwrites another, and a `kind` that drives the
recogniser config.

- **Config is a pure function.** `offlineRecognizerConfig({kind,files,at})` returns the sherpa
  `OfflineRecognizer` config for the family (senseVoice / whisper / transducer), discovering
  encoder/decoder/joiner/model files by shape (names differ per family + quantisation). The
  worker's `buildRecognizer` just lists the dir and wraps it — so the branching is unit-tested
  without the engine or a real model. Unknown kind → SenseVoice (degrade to the working path).
- **Selection + fallback.** `resolveOfflineAsr(settings)` (voice-transcribe.js) picks the
  selected model if it's downloaded, else falls back to SenseVoice if THAT is present, else
  none (the streaming text carries the final). Both voice servers pass it to the engine as
  `offlineModelDir`/`offlineModelKind` resolvers (evaluated at call start), so choosing an
  upgrade that isn't fetched yet never breaks a call.
- **Download is opt-in and now in-app (0.11.117).** Whisper/Parakeet are pinned
  (`voice-model-pins.json`: `asr-offline-whisper` = sherpa-onnx-whisper-small, `asr-offline-parakeet`),
  so the fetch machinery will download them. The ward never needs a terminal: picking one in
  Settings fetches it **on switch** if it isn't on disk, and a **Remove** button deletes it to
  reclaim disk. Endpoints: `POST /api/voice/asr-model/install {key}` (a one-model plan through the
  shared `fetchVoicePlanWithProgress` → `models/audio/<catalogueId>/`), `POST /api/voice/asr-model/remove {key}`
  (rm the model dir; the SenseVoice default is refused — it's the fallback). `GET /api/voice/asr-model`
  reports `{options:[{key,label,installed,pinned,removable}], selected, using, present, fellBack, installed}`
  for the picker (the ✓/remove/status). Setting: `voiceOfflineAsrModel` (synced, default `sensevoice`).
  (`npm run pin:whisper` / `pin:parakeet` remain the maintainer re-pin path.)
- **Tests never touch the real models folder (0.14.167).** `resolveOfflineAsr` / `offlineAsrModelPresent`
  / `offlineAsrInstallState` take an optional `{ audioDir }`. A test that placed fake model files in
  the real `models/audio` and wiped them afterwards deleted the ward's installed Whisper and
  SenseVoice when the suite ran in the main checkout (2026-10-29); calls fell back to the 20 M live
  recogniser for weeks. `tests/no-real-models-dir.test.mjs` fails on any test that builds a path into
  the real folder.

## How a call hears over street noise (0.14.167)

Reported: on Discord calls during walks, Eury heard "(static)", "(air whooshing)" or a stray "[b"
in place of the ward's words, and every passing car became a turn. Cause: the piece the accurate
model re-read was cut wherever the 20 M streaming zipformer's trailing-silence endpoint fired. That
model hears speech under noise as silence, so it cut mid-sentence and handed Whisper clips that were
mostly noise, which Whisper captioned instead of transcribing; language detection per clip drifted
too (French in a call, Russian on the bench).

- **Pieces are cut by the Silero speech detector (`src/voice/call-vad.js`).** Each call stream
  opened with `offlineFinal` and a `vadModelDir` gets its own detector in the worker
  (`buildCallSegmenter`). `createCallSegmenter({vad})` feeds whole 512-sample windows, keeps the last
  28 s of raw audio in a ring, and returns each finished piece padded 0.25 s from that ring; the
  worker reads pieces in order (`dec.chain`). The live recogniser's endpoint then only keeps its
  partials fresh (barge-in still uses them). At a stop (Discord speaking-end, push-to-talk release,
  hang-up) the piece in progress finishes; if the detector found no speech since the previous stop,
  the whole stretch is still read (`vadMissed`), so a voice it missed is never dropped unread. An
  empty Whisper read of a speech piece stays empty (the zipformer's guess at the same noise isn't
  used). Detector model absent → the old endpoint cuts, logged.
- **Call language and the Whisper copy.** `offlineRecognizerConfig` takes `language` (the call
  language picker, `voiceAsrLanguage`; SenseVoice only pins one it knows) and `precision`
  (`voiceOfflineAsrPrecision`: `compact` = int8, default; `full` = fp32). Both copies stay on disk;
  the worker's `load` reloads `asr-offline` when kind/language/precision change. The voice pane shows
  the switch when Whisper is picked and installed.
- **What reaches me (`call-engine.js` `handleAsrFinal`).** `cleanTranscriptCaptions` (voice-speech.js)
  removes Whisper's captions of the surroundings and keeps human sounds ("(laughs)", "(crying)");
  Whisper's empty-audio phrases ("Thank you.") are dropped only on a `vadMissed` stretch. A piece the
  detector heard ≥0.5 s of speech in but no words came out of becomes one plain note
  (`unheardNote`: "[My human said something here, but it was too noisy for me to make out the words.]");
  more such pieces within 60 s with no words between fold into the next turn that has words
  (`UNHEARD_EARLIER_NOTE`). Noise with no speech makes no turn.
- **One source for both surfaces (`src/voice/call-asr-options.js`).** `callAsrOptions` gives the engine
  the live/accurate model dirs, language, precision, detector dir and the call log for Discord voice
  and the web call alike; `callAsrLanguage` replaced the two copies of `asrLang`. Off-switch:
  `PROTO_FAMILIAR_VOICE_CALL_VAD_DISABLED=1` (back to endpoint cuts).
- **Call log (`src/voice/call-events.js`).** One line per finished piece in `logs/voice-call-events.jsonl`
  (rotated past 2 MB through the shared `src/util/jsonl-log.js`, which `turn-log.js` now uses too):
  surface, outcome (turn / silence / noise / unheard / unheard-folded), engine, clip and speech
  seconds, peak, captions removed, word count. No words. `GET /api/voice/call-events?limit=N`. Off with
  `PROTO_FAMILIAR_VOICE_CALL_LOG_DISABLED=1`.
- **Bench and the real-model test.** `tests/call-hearing-real.test.mjs` runs speech with a car through
  it, then a car alone, through the real worker; it runs only with `PF_REAL_MODELS_DIR` pointing at an
  installed `models/audio` (read-only). On a 48 s synthetic walk at 0 dB broadband noise, endpoint cuts
  kept 54 of 96 reference words and lost a 17 s sentence entirely; detector cuts kept 92.

## Request log (0.14.177)

`src/diagnostics/model-log.js` writes one line for every request to a model, so a cache miss can be
traced to its cause. The turn log only has totals per turn. Each line has:

- `where` (web, voice, discord, noticing, sitting, triage, memory, pondering, …), conversation,
  provider, model, status, duration and the provider's request id;
- `in` / `cached` / `out` tokens. `cached: null` means the provider didn't say, which isn't 0;
- `sameStart` of `chars`: how much of the request is identical, from the start (tool list, then
  messages), to the last one from the same place and conversation, and `changedAt`, the first part that
  differs. Counted in 2,048-character chunks;
- `sinceLast`: seconds since that last request ended;
- `between`: what else used the same provider since then. `alongside`: what ran at the same time.

**Cache rates (0.14.193, `src/diagnostics/cache-rates.js`).** `share` is how much of everything sent came
from the cache; it also drops when the request itself was new. `kept` only counts what the provider could
have had: the part identical to the last request from the same place, at most five minutes before. Compare
providers by `kept`. Both the current and the rotated file are read.

A miss with a high `sameStart` and a short `sinceLast` didn't come from our side. Sizes and hashes are
kept in memory for the comparison; no message text is written. It never changes a request and never
throws into a turn. Off-switch: `PROTO_FAMILIAR_MODEL_LOG_DISABLED=1`; it also stays off in test runs.

**Every place that sends a request calls it:** `callProviderChat` (pass `where`, a label that is never
sent), both `/api/chat` tool loops and the raw path, Discord's `callChatRaw`, and memory extraction. A
new raw provider call does the same: `startModelCall({…})` before it, `.done({resp, text})` after.
The describe calls through z.ai's Vision MCP (`zai-vision.js`) aren't chat requests and aren't in it.

**Streams report token counts now (`src/util/stream-usage.js`).** NanoGPT only sends them when the
request has `stream_options.include_usage`, so streamed turns had none. It's asked for only where the
provider documents it. The extra event that carries the counts isn't passed on, and the turn log's
`tokens` now covers streamed turns too.

## The butler (0.14.180 looking things up, 0.14.182 putting things away, 0.14.198 changing them)

One tool, three kinds of order. An order with `task` goes to a small model that searches. An order with
`save`, or one with the `id` of something that's already there, goes to no model at all. The rest of this
section is about finding, up to "Putting things away".

A lookup used to cost one more request with the whole conversation in it for every step. With the
butler, the Familiar calls one tool (`butler`, up to five orders side by side), and a small model on its
own connection does the searching with only the order in its context. The Familiar keeps all its own
tools. Off unless `butlerEnabled`; hard off-switch `PROTO_FAMILIAR_BUTLER_DISABLED=1`. The switch and the
connection picker sit in Settings → Tools (0.14.184); the picker is also in the list in Connections, and
both set `featureConnections.butler`.

| File | Does |
|---|---|
| `butler.js` | the tool, the list of lookups an order may run (`FINDERS`), orders kept for a follow-up (one hour, same conversation, memory only), the text the Familiar gets, the log |
| `save-order.js` | an order to put something away: where it goes, what each place takes, what the Familiar reads afterwards |
| `change-order.js` | an order about something that's already there: new words, done, cancel, carry_over, delete; the order things run in; what's said back |
| `look-at.js` | the one entry behind an exact id (memory, schedule, intention, tome), looked at before it's touched |
| `run-order.js` | one order to find something, from start to `hand_back`, in the shared `runToolCallLoop`: 8 requests, 150 s (45 s in a call), connection chain |
| `results.js` | marks (`[r3]`) on the way in, originals on the way out, and what came up but wasn't brought |
| `known-links.js` | which web addresses an order may open |
| `worth-it.js` | the one line that brings the butler up after a second search in a row |
| `pace.js` | at most 4 requests at once and 20 a minute, all orders together, so the butler can't use up a request limit the Familiar's own replies share |

**When it's worth it (0.14.197).** Offered on every turn, it was hardly used: the description said how it
works and never when it pays. Every round of the Familiar's own tools sends the whole conversation again. A
replay of 523 turns with tools showed where that goes: 157 ended with nothing but something new to put away,
and each cost one more request just to finish, which `answered` spares. Lookups in a chain came second. So
the description says when before it says how, and `butlerNudge` adds one line to the end-of-context line
(`anchorWithToolRoster`'s `note`) for the one request after a second search in a row. Once a turn, only where
the butler is offered, never in a call, and it's kept nowhere. Any two lookups in a row was tried on the same
turns and was wrong more often than right, so opening a known id and `intention_list` don't count. News about
the butler in `RETIRED_LIMITS` carries `needs: butlerOn`: it waits, unticked, until the butler is on.

**It never carries text.** Every lookup tells the butler where its items stand in its result (`ctx._items`,
set only on a butler's lookups), each item gets a mark, and `hand_back` names marks. What the Familiar
reads is cut out of the lookup's own result by position. A line that is only the start of something (a
cut memory, a tome entry in a list) carries `more`, the call that fetches all of it. A long text without
items comes in pieces. The one sentence the butler writes itself (its note) is marked "In its own words, not
checked" (0.14.186): it once said a stretch of days was empty when it had only searched by name. A list with no items ("nothing found") has nothing to mark. **A new or changed lookup
in `FINDERS` reports its items the same way** (`tests/butler-lookups.test.mjs` checks each one).
A lookup that opens one known thing reports `{ of: key }`, so a memory a search found and then opened by its
id counts as one.

**All of them (0.14.189).** It used to stop at the first good match. When an order says all, every or each
(`wantsAll`) and the first `hand_back` leaves things a search brought up unnamed, it's told which ones and
looks once more. Both answers count together, and if no second one comes, the first stands. Not in the
second half of the time limit. A search cut short by its limit says so (`recall` only to the butler,
`search_conversation` to everyone). What stays behind is listed for the Familiar by what it says, ten at
most, and an order with `reply_to` can still get it.

**What it can't do.** `FINDERS` is checked when a call runs, not only when tools are offered, so text in a
page or file can't make it save, change or send. It opens only addresses that stand in the order or in
something the order already read: opening an address is the one lookup that hands text to a stranger. The
identity files aren't on the list.

**Budgets.** The last request offers only `hand_back`. Out of requests, out of time or no connection
left: the Familiar reads where it looked, that it wasn't finished, and the error as it came; my human sees the same
order in the Butler tab; `[butler]` logs a line.

| Surface | Butler |
|---|---|
| Web chat, Claude Code bridge, just my human and me | yes (`server.js`, `justUs`) |
| Calls (web and Discord), just my human and me | yes, 45 s per order |
| My human's Discord DM | yes (`discord-gateway.js`, `justUs`) |
| Any room someone else can read, villagers | no: not offered, and the executor refuses without `ctx._butler` |
| Noticing, sittings, triage, reach-outs, pondering | no: they compose their own tools |

**Putting things away** (`save-order.js`). The Familiar writes the words (`save`) and says where they go
(`to`: memory, tome, reminder, task, event, intention). Code picks the tool and its arguments, and the
words reach it character for character. The step 0 test had small models do this, and every one of them
filled in things nobody had said; with no model there is nobody to do that, it takes a fraction of a
second, and it needs no connection. The rules:

- What the order leaves out stays out: no title, no topic tag, no care mark. A memory without `about` is
  kept, marked as unsure, and the Familiar is told. A time without `to` isn't stored (it could be four things).
- A field that doesn't go with the place is named in the answer. A time that can't be read or is over, or
  a tome name that's only nearly right, stores nothing and says why.
- `SAVERS` holds only tools that add. The ones that change are in `CHANGERS` (below).
- The tools' own answers come back as they are. The text starts with "Saved." only when every order went in
  and there's nothing to look at; that word is what lets the turn end (`answered`, see turn-end.js).
- The same order again within ten minutes isn't stored twice. More than twenty in one call: the rest is named.
- `toolsIn` (change-order.js) tells the promise catch and the end of a turn which tools a butler call really used.

**Changing what's there** (`change-order.js`, 0.14.198). An order names one entry by its exact `id` and says
where it is (`to`), then brings new words (`save`, `when`, …) or a `do`: done, cancel, carry_over, delete. No
model is involved. The rules:

- The entry is looked at first (`look-at.js`). An id that isn't there, half a title, an id of another kind, a
  store that can't be read: nothing is touched, and why is said.
- A swap never ends with neither. Hard deletes run after everything else in the call, and nothing is let go of
  while new words from the same call didn't go in. Letting an intention go keeps its place in the call, since it
  may be making room for the next one; a failed one of those holds nothing up. A memory that a save just pointed
  to as holding the words already, word for word, isn't deleted.
- What's deleted, or loses most of its text, is said back in full, so it can be put in again. Schedule items have
  no snapshot. That answer never lets the turn end.
- Something that repeats needs `day` or `all: true`. A round of the Familiar's own is done for this time unless `all`.
- `care: false` never takes a memory off the care list: models fill in false, and the safety loops read that
  list. `about` isn't applied to an existing memory either, because a subject can read what's kept about them.
  Both are named in the answer. `just_us` is set before new words go in.
- A reminder can't be carried over (it would never go off again), and can't be moved into the past.
- `ticks_off` marks a deferred intent filed, only after the thing itself went in.

The same version closed three gaps in the tools underneath. `schedule_edit` refuses an item from the calendar
sync like `schedule_delete` does, since the next sync puts the calendar's version back. Something that moves keeps
its length (`src/schedule/moved-end.js`); its end used to stay behind. And writes to Phylactery go through
`callTool(…, { write: true })`, which turns "Update failed: …", a refused argument and `{ok: false}` into a
failure. They read as done before, so the Familiar could be told "ok" about a memory that wasn't there
(`tests/store-write-failures.test.mjs`).

**Who a memory is about** (`src/memory/about-whom.js`, in `save_memory` itself, so with or without the
butler). Marked `just_us` → `stays_private` in the memory's `source_json`. Phylactery then keeps it
`ward-private`: `list_content_gate_candidates` leaves it out, weekly, monthly and yearly summaries and
distilled patterns made from it carry the mark, and the same thing noted again by the memorizer stays
private too. My human can still open one by hand. Who it's about goes into `source_json.about`, not into
`subjects`: a subject can read what's kept about them (`!consent`). That alone doesn't lock it (0.14.183;
0.14.182 locked everything about others, which would have had the Familiar forget its friends in the rooms
it knows them from): the pass sees `about` and goes by `others-business.js`. "unsure" sets
`attribution_confidence` to 0.3.

**The memorizer asks the same question** (`tellsTheirBusiness`, memorization.js, 0.14.183). A fact my human
told in private carries `their_business`: true when it's somebody else's own business. Then it's stored
`ward-private` with the names in `source_json.about`, and the pass may look at it later. Before, a named
person who isn't in the Village dropped out of the subjects, and the fact was opened by topic like one about
my human. Without an answer, feelings, health, relationships and whereabouts of such a person stay private.
People from the Village named as subjects go through `deriveMemoryAudience` as before.

**Two saves that are alike.** What the Familiar puts down on purpose is always stored
(`memory_create(on_duplicate="keep")`), with the id of the one it resembles; word for word the same isn't
stored twice. The memorizer keeps merging as before.

The tool has no module in `TOOL_MODULES`, so it counts as part of the fixed list and never moves the
cached start of a request between turns.
