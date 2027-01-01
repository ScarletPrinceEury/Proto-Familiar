---
title: Session Search
topics: [architecture, memory-and-knowledge, sessions, session-search]
sources:
  - id: session-search-js
    type: file
    path: src/sessions/session-search.js
  - id: read-back-js
    type: file
    path: src/sessions/read-back.js
  - id: cerebellum-search
    type: file
    path: cerebellum.js
    note: "search_conversation and recall tool implementations"
  - id: tool-surfacing-js
    type: file
    path: tool-surfacing.js
    note: "Tool module registration"
  - id: read-file-parts-js
    type: file
    path: src/files/read-file-parts.js
  - id: file-parts-js
    type: file
    path: src/files/file-parts.js
  - id: own-files-js
    type: file
    path: own-files.js
---

# Session Search

Session search is how the Familiar finds what was literally said in a conversation, as opposed to what was inferred and stored in memory. Two distinct tools serve two distinct needs: `search_conversation` reads the raw session transcript, while `recall` searches Phylactery's distilled memories. The distinction is load-bearing: the tool descriptions tell the Familiar which to reach for depending on whether it needs verbatim words or extracted facts [@cerebellum-search].

## Why two search modes

The motivating case is the [noticing](noticing) loop closing an overdue projection: "did my human already tell me how the appointment went?" [@session-search-js]. The ward's answer often carries none of the event's keywords — "wasn't as scary as I thought" contains no mention of "doctor" or "appointment" [@session-search-js]. Pure keyword search cannot find such an outcome. The tool therefore accepts either:

- **query**: words we'd likely have used, working when the ward named the thing explicitly [@session-search-js]
- **since_hours** (or **before**): read back a time window, keyword-free, newest first and a batch at a time — the reliable "did they already tell me?" check for cases like "since this morning" [@session-search-js]

This two-mode design ensures noticing can distinguish between "I need the exact words on the topic of X" (use query) and "I need to know what happened in this window, regardless of keywords" (use since_hours) [@session-search-js].

`searchSessionLogs` also accepts an optional `days` argument that, when given, narrows the search to that many days back; when omitted, the search reaches the full session history with no implicit cutoff [@session-search-js]. An earlier version carried an unsigned 14-day default and a 60-day ceiling, so a session older than two months was unreachable by `search_conversation` regardless of what the ward asked for — a session simply looked gone. Both were removed (0.14.141) once the day limit was recognized as the same kind of unexamined engineering default as the Discord history window; see [Limits on what the Familiar sees need the ward's sign-off](../decisions/context-limits-need-ward-sign-off).

### Reading further back than one batch (0.14.195)

A stretch of time used to stop at its newest 20 messages, with a hint to raise the limit that showed even at the maximum. On a busy evening 20 messages are about an hour, so an answer given before that looked like no answer at all. Now:

- The line under a batch gives the exact `before` for the next one. Code makes that value, with milliseconds and offset, because a time the model formats itself would skip or repeat messages [@read-back-js].
- A batch never stops in the middle of one moment. Imported logs hold many messages with the very same timestamp, and paging by time would lose the rest of such a group [@session-search-js].
- `limit` is the Familiar's own choice, up to 200 (ward decision): a big batch costs fewer calls, a small one less reading. Without it, 20 for a stretch and 8 for a search by words. The butler stays at 20 because it reads whole messages, not their first 240 characters [@read-back-js].

What may be read did not change; the section below still holds.

## scope and privacy: ward-private access to shared conversations

`search_conversation` ONLY EVER RUNS on a private ward turn — the executor fail-closes on a gated villager turn, so its results never reach a villager regardless of what it read [@cerebellum-search]. Because resolution is private, the READ scope is not restricted to ward-private content: `isWardReadableLog` admits the ward's own chats (web + ward direct message), private voice, AND the GROUP rooms the ward shares [@session-search-js]. A group room is a space the ward is part of; an outcome the ward mentioned to friends is fair game for closing a loop in the ward's own private reflection [@session-search-js].

The one line HELD BACK is a villager's 1:1 direct message — excluded by default unless `includeVillagerDms` is explicitly set [@session-search-js]. Two reasons, both ward-signed:

1. **Content ownership**: A 1:1 DM is private to THAT villager (the content-gating boundary). A group room is a space the ward IS IN; a villager's DM is not the ward's to sweep [@session-search-js].

2. **Truth vs. privacy**: A villager's account of an event can differ from the ward's felt experience. The ward may have masked all day — a friend thinks the event "went great" while the ward was deeply drained. For closing the ward's OWN event, the ward's own account is the truer source, so the Familiar asking the ward is better than harvesting a third party's read. This is why villager-DM exclusion is a feature, not just caution [@session-search-js].

## Contrast with `recall`

`recall` searches Phylactery's distilled, semi-permanent memories using vector similarity and may return results across days or weeks [@cerebellum-search]. It respects content-gating rules and audience grants — on a gated villager turn, a villager sees only what it has been granted access to [@cerebellum-search]. `search_conversation` by contrast returns verbatim text from recent raw logs and runs only on private ward turns, so audience gating is moot — the results never leave the ward's private reasoning [@cerebellum-search].

The two tools have different retention and scope profiles: `recall` is for reaching durable extracted facts; `search_conversation` is for finding the exact words as they were spoken, in recent sessions, on the ward's own channels and shared spaces [@session-search-js].

## Implementation

`search_conversation` is part of the `core` toolset — always advertised to the Familiar on ward chat and noticing turns, never in the villager allowlist [@tool-surfacing-js].

The executor validates the turn is private, then calls `searchSessionLogs` from the session-search module [@cerebellum-search]. The search reads log files from the logs directory, filters by `isWardReadableLog`, and ranks results by query-term count (more matches first) and recency [@session-search-js]. The function is pure over the filesystem — it never throws (unreadable logs are skipped, a missing directory yields an empty result set) [@session-search-js].

`isWardReadableLog` is expressed over `sessionLogKind(log)`, a shared classifier that also backs the provenance metadata `getRecentSessionMessages` (`cerebellum.js`) attaches to a deliberation's recent-conversation slice — one rule for "whose conversation is this," used both to decide what `search_conversation` may read and to state, in warm reach-out/noticing/triage prompts, which room a slice came from. See [Slice provenance is captured at the read, never reconstructed on recall](../decisions/slice-provenance-captured-at-read) for the incident that made the two call sites share this classifier [@session-search-js].

Search results are returned as readable snippets, each including who said it (the ward or the Familiar), when it was said (in relative time like "3 days ago"), and the text (truncated to 240 characters) [@cerebellum-search].

## Reading the stretch a hit came from: `read_file` in parts

A search result only proves something was said; the Familiar often needs the surrounding stretch
of conversation, not just the matched snippet. `read_file` is the tool for that, and both
`search_conversation` and `recall` name the exact log path and, for a long log, which part the
hit is in, so the Familiar can open the stretch around it directly [@cerebellum-search].

Before 0.14.145, `read_file` on a session log showed only the newest 48,000 characters, so a hit
search found near the front of a long log was unreachable by `read_file` even though search had
just proven it existed [@file-parts-js]. `src/files/` fixes this by cutting a long file into
numbered parts, front to back, breaking at a natural pause or heading rather than mid-message, so
a conversation that keeps growing only ever changes its last part — every earlier part stays
byte-identical once it is settled [@file-parts-js] [@read-file-parts-js]. Calling `read_file`
with no `part` argument lists the file's parts; naming a `part` opens that one; a session log
defaults to its most recent parts, while any other long file defaults to its first ones, since a
session is read backward from "now" and most other files are read forward from the top
[@read-file-parts-js]. Both `search_conversation` and the file-content search behind
`own-files.js`'s `search_sessions` now report which part a hit sits in, so a result can point
directly at the part to open rather than leaving the Familiar to guess [@own-files-js].

Each settled part also carries a one-line "what it's about" label, generated by one batched model
call per log on the memorization connection and cached by the part's content hash, so a part is
only ever labelled once no matter how many times it is later read; the growing last part of a log
is deliberately left unlabelled until it settles, so it never costs a model call per read
[@read-file-parts-js]. The per-read character budget itself did not change — only how much of a
long file a single `read_file` call can reach changed; how much the Familiar sees in one read
remains a ward decision, per [Limits on what the Familiar sees need the ward's
sign-off](../decisions/context-limits-need-ward-sign-off).

**Timestamps inside a read render on the ward's own clock, not UTC (0.14.186).** Session logs
store every timestamp in UTC. Before this fix, `read_file` and `own-files.js`'s `search_sessions`
rendered those stamps as-is, so a message actually sent at 11pm local time could show as the next
calendar day, and every clock-time shown to the Familiar while reading a log was off by whatever
the ward's UTC offset happened to be [@file-parts-js]. `file-parts.js`'s `onClock(ts, timeZone)`
converts a UTC-stamped, zone-suffixed timestamp to the ward's local wall-clock time via
`wardLocalNowISO` before it is shown, and leaves a timestamp with no zone information untouched
rather than guessing [@file-parts-js]. Part boundaries and labels already written are unaffected —
this changes how a stored moment is *displayed*, never which messages land in which part.

## Testing

The tool is tested for keyword + time-window modes, group-in / villager-DM-out behavior (regression-confirmed it never reads a villager DM), the `includeVillagerDms` opt-in, result ranking, and empty/missing edge cases [@session-search-js].

## Related

- [Noticing](noticing) — the autonomous loop that uses `search_conversation` to check whether an outcome was already mentioned before asking.
- [Memory and Knowledge](memory-and-knowledge) — how session search fits alongside `recall`, Phylactery retrieval, Tomes activation, and other knowledge layers.
- [Phylactery](phylactery) — the distilled memory store that `recall` searches, contrasted with the raw transcript search here.
- [Session lifecycle](session-lifecycle) — where session logs are created and stored.
- [Content-based memory gating](content-gating) — how audience and topic grants apply to `recall` (but not to `search_conversation` since it runs only on private turns).
- [Slice provenance is captured at the read, never reconstructed on recall](../decisions/slice-provenance-captured-at-read) — the incident and fix that made `sessionLogKind` a shared classifier between this page's readability boundary and a deliberation's recent-conversation metadata.
- [Limits on what the Familiar sees need the ward's sign-off](../decisions/context-limits-need-ward-sign-off) — the standing rule behind both the removed `days` ceiling on `search_conversation` and the fix that made `read_file` able to reach every part of a long log, not just the newest one.
