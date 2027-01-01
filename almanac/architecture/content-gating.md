---
title: Content-Based Memory Gating
topics: [architecture, content-gating, phylactery]
sources:
  - id: build-spec
    type: file
    path: docs/content-gating-build-spec.md
  - id: claude-md
    type: file
    path: CLAUDE.md
  - id: content-tags-js
    type: file
    path: src/memory/content-tags.js
  - id: content-regate
    type: file
    path: src/memory/content-regate.js
  - id: content-gate-py
    type: file
    path: phylactery/src/phylactery/content_gate.py
  - id: audience-js
    type: file
    path: src/village/audience.js
  - id: village-js
    type: file
    path: src/village/village.js
  - id: memorization-js
    type: file
    path: src/memory/memorization.js
  - id: content-tag-migration
    type: file
    path: phylactery/src/phylactery/migrations/0005_content_tag.sql
  - id: cerebellum-js
    type: file
    path: cerebellum.js
  - id: discord-gateway-js
    type: file
    path: src/discord/discord-gateway.js
  - id: others-business-js
    type: file
    path: src/village/others-business.js
  - id: about-whom-js
    type: file
    path: src/memory/about-whom.js
---

# Content-Based Memory Gating

Content-based memory gating is a second, finer-grained axis layered on top of
Village's existing audience-circle system, shipped complete across 0.9.17–0.9.24
[@claude-md] [@build-spec]. Before this feature, every Phylactery record carried
one `audience` value — the minimum Village category tier allowed to hear it — so
a villager sitting in two overlapping tiers could not be gated per subject: a
fact either fit their one circle or it did not [@build-spec]. Content gating adds
a `content_tag` (a topic plus a sensitivity level, e.g. `medical:sensitive`) to
each memory and a per-topic grant map to each Village tier, so a memory now
surfaces to a villager only when it clears **both** the coarse audience floor
described in [Phylactery](phylactery)'s "Audience-native records" section **and**
this finer per-topic gate [@claude-md]. The two axes are additive by design —
overlapping tiers can each unlock different topics for the same villager, which
the single-circle model could not express [@build-spec].

## The model: topics, levels, tags, and grants

`content-tags.js` is the pure spine both languages' gates are built on, with no
I/O, so it can be unit-tested directly and mirrored into Python without drift
[@content-tags-js] [@build-spec]. It fixes a closed vocabulary in `CONTENT_TOPICS`
— `general`, `medical`, `mental-health`, `sexuality`, `gender`, `family`,
`relationships`, `finances`, `legal`, `substance`, `religion`, `politics`,
`work`, `location`, `contact-info` — so the extraction prompt, the tier-grant
editor, and the gate itself all speak the same fixed language rather than free
text [@content-tags-js] [@build-spec]. `CONTENT_LEVELS` is `open < sensitive`:
`open` means shareable with any tier that is granted the topic at all,
`sensitive` means visible only to a tier trusted with that topic deeply
[@content-tags-js] [@build-spec].

A memory's tag is one `{topic, level}` pair, stored as the string `topic:level`
[@content-tags-js]. A Village tier's grants gained a second axis alongside its
existing coarse booleans: a `topics` map like
`{ general: 'open', medical: 'open', sexuality: 'none' }`, where a topic absent
from the map is treated as `none` — fail-closed, so a tier only sees topics it
was explicitly granted [@build-spec] [@village-js]. `topicVisibleToGrants` in
`content-tags.js` is the gate primitive: a tag is visible against a grants map
when the map's level for that topic is at or above the tag's level
[@content-tags-js]. `memoryVisibleToVillager(tag, unionedGrants)` wraps that
check and also implements the fail-closed default for an untagged memory,
treating it as `general:sensitive` so it can never leak to a tier that only has
the baseline `general:open` [@content-tags-js] [@build-spec]. `unionTopicGrants`
takes the most-permissive level per topic across a list of tier grant maps — the
"most-permissive tier wins" ward decision — extending the union `audience.js`
already performed across a villager's categories to this new per-topic map
[@content-tags-js] [@build-spec].

`categoryToTag` is the legacy bridge used both as a one-time migration source and
as the code-side fallback whenever a tag cannot be trusted: `basics` →
`general:open`, `health_info` → `medical:sensitive`, `emotional_content` →
`mental-health:sensitive`, `relationships` → `relationships:open`,
`whereabouts` → `location:open` [@content-tags-js] [@build-spec].

## Where the vocabulary lives, and how a tier's grants gained the axis without breaking anything

Village category `grants` (`village.js`) gained a nested `topics` map as the one
exception to an otherwise-flat grants object: `sanitizeGrants` strips every other
key to a primitive, but validates and preserves `topics` through
`content-tags.js`'s `sanitizeTopicGrants` [@village-js] [@build-spec]. Landing
that nested field required closing several surfaces in the same commit that a
naive addition would have silently broken [@build-spec]:

- `permissionScore` already ignored a nested object and adds zero for it, so
  `topics` cannot inflate a tier's coarse permission score [@build-spec].
- `grantUnion`/`grantIntersection` special-case `topics` to deep-union or
  deep-intersect per topic rather than collapsing it to a boolean — a boolean
  collapse would both destroy the map and, as a bare `true`, inflate
  `permissionScore` enough to shift `audienceTagFor` [@build-spec] [@village-js].
- `upsertCategory` preserves an existing tier's `topics` across a save that omits
  the field, because the legacy category editor does not send it
  [@village-js] [@build-spec].
- The category-editor UI excludes `topics` from its free-form key/value rows so
  it cannot be re-serialized into a plain string and corrupted [@build-spec].

A first-time-only migration (`normalizeRegistry` /
`deriveTopicGrantsFromCoarse` in `village.js`) seeds `topics` from a tier's
existing coarse grants and never overwrites a ward edit once `topics` is set
[@village-js] [@build-spec]: `identitySensitive` seeds every topic at
`sensitive` (visibility-preserving — the old "everything except address" grant
— the ward narrows it later); `health` seeds `medical`/`mental-health` at
`sensitive`; `memories`/`identityBasic` seed `general:open`; `location` seeds
`location:open` [@build-spec]. The migration guard checks specifically for
`topics === undefined`, so an explicit empty object (`{}`, meaning "every topic
hidden," set by the ward clearing every row in the editor) persists instead of
being re-derived [@village-js] [@build-spec]. The Village pane in `public/app.js`
renders a collapsed-by-default "Content topics" section — one None/Open/Sensitive
select per topic — only for an existing category, so a brand-new category omits
`topics` and lets the migration seed it from whatever coarse grants the ward
picked first [@build-spec].

## Extraction: the model suggests, code validates

Both memorization extraction prompts (`memorization.js`'s `buildPrompt` and
`buildSharedRoomPrompt`) gained a shared `content_tag` field, built from one
constant pair (`CONTENT_TAG_JSON_LINE` and `CONTENT_TAG_FIELD_RULE`) so the two
prompts cannot drift apart [@memorization-js] [@build-spec]. The prompt frames
`content_tag` as answering a different question than `category`: category is how
the fact is filed, `content_tag` is who is ever allowed to see it, and the model
is asked to reason about it in first person — "who I'd be comfortable knowing
this" [@memorization-js]. The full `CONTENT_TOPICS` vocabulary is interpolated
into the prompt text directly, so the extractor and the gate can never diverge on
what topics exist [@memorization-js] [@build-spec].

The model's output is never trusted as a machine value on its own. `processJob`
in `memorization.js` runs `normalizeTag(fact.content_tag) || categoryToTag(category)`
in code, falling back to the category-derived tag whenever the model's tag is
missing or does not match the fixed vocabulary [@memorization-js] [@build-spec].
This is the same pattern [Exact values are code's job](../decisions/exact-values-in-code)
describes for other model-adjacent values: the model may suggest, but code
canonicalizes at the boundary, and a mis-tag is designed to gate a memory
*tighter* than intended, never looser [@build-spec].

On the storage side, Phylactery's `memory.create` accepts an optional
`content_tag` and otherwise derives one itself from `category`, using a Python
mirror of `categoryToTag` so the fallback holds even if a caller skips the field
entirely [@build-spec]. Migration `0005_content_tag.sql` adds a nullable
`content_tag` column with an index, and `backfill_content_tags` idempotently
tags pre-existing NULL rows from their `category`, running once automatically at
server boot [@content-tag-migration] [@build-spec].

## Recall: a layered gate, not a replacement

Recall composes two checks deliberately, rather than treating content gating as
a replacement for the existing audience floor [@build-spec]:

1. **Coarse floor** — the unchanged `visibleAudiences` check from
   [Phylactery](phylactery)'s audience-native records: the room's ward-private
   and provenance ceiling. A memory made in a higher-trust context never
   surfaces in a lower one, and `ward-private` is excluded from every villager
   room [@build-spec].
2. **Fine content gate** — among what clears the floor, a memory surfaces only if
   `memoryVisibleToVillager`/`memory_visible_to_grants` passes against the room's
   topic grants: each villager's tiers unioned internally, then intersected
   across every participant in the room [@build-spec] [@content-gate-py].

`audience.js`'s `topicGrantsForRoom(effectiveGrants, roomTag)` is the deliberate
companion to `visibleAudiences`, derived together at every call site so the two
halves cannot drift apart: a ward room returns `null` (no content filter at
all), and a villager room with no topics returns `{}` (fail-closed — nothing by
content) [@audience-js] [@build-spec]. Phylactery's `memory.search` and
`memory.by_timerange` accept a `topic_grants` parameter and post-filter each row
after overfetching, so a per-row content drop still fills the caller's limit
[@build-spec]. On the Node side, `enrich` threads `topicGrants` into
`memory_search`; the Discord tool context carries `topicGrants` through
`cerebellum.discordReadTopicGrants(ctx)`, the fail-closed (`{}`) companion to
`discordReadAudiences` [@cerebellum-js] [@build-spec].

**One shared derivation, since 0.14.124.** `server.js`'s `/api/chat` and
`discord-gateway.js`'s `resolveLocationGate` used to derive `audienceTopics` and
`audienceVisible` independently; they now both call `audience.js`'s single
`roomGate(sessionAudience, registry)`, which returns `grants`, `tag`, `visible`,
and `topics` together, so the two call sites cannot drift apart on what a room's
gate actually is [@audience-js] [@discord-gateway-js]. The web chat path wraps
this in `roomGateOrStranger`, which falls back to the narrowest possible
gate — a stranger's — rather than to the ward's own unscoped view, on a Village
registry read that fails while someone else is marked present; see [A room's
audience that can't be resolved falls back toward
strangers](../decisions/audience-resolution-fails-to-strangers) for why that
fallback direction matters [@audience-js].

Two paths deliberately stay outside the content gate:

- **Ward-context recall** — the pondering/reflection loop, tome-graduation
  dedup, and the ward's own API endpoints — omits `topic_grants` entirely, so
  the Familiar's own memory of itself stays unscoped: the ward always sees
  everything [@build-spec].
- **Graph nodes and edges** keep the coarse audience gate only, because they
  carry no `content_tag` at all; `graph_node_search` and `graph_subgraph` are
  unchanged by this feature [@build-spec].

## Memory-manager UI

The memory manager (`public/app.js`, KE Memories tab) shows each memory's
content tag as a badge next to its audience badge, and the detail editor exposes
a topic `<select>` plus a level `<select>` so the ward can retag or clear a
memory by hand — clearing sends it back to the untagged
`general:sensitive` default at recall time [@build-spec]. `PUT
/api/entity/memories/by-id/:id` accepts a `contentTag` value and canonicalizes it
in code with the same `normalizeTag` used everywhere else, rejecting anything
outside the fixed vocabulary rather than trusting the client [@build-spec].

## Retroactive re-tagging: bringing existing history along (Phase B)

Everything above is the forward gate (Phase A): new ward-about-self facts are content-gated as
they are written. That leaves the ward-private history written before this feature existed
untouched. The `content-regate-loop.js` background worker (see
[Autonomous loops](autonomous-loops)) is Phase B: an opt-in, 30-minute-tick pass that has the
Familiar itself review its own old ward-private facts and decide, per fact and with judgment
rather than a mechanical bulk re-tag, which should be pulled under the content-gating rules and
which stay strictly private [@content-regate]. It is deliberately conservative: a fact the
Familiar is unsure about stays private (the parser fails closed to "keep"), every fact it does
open is recorded as a disclosure notice, and any opened fact can be reverted to
private per-fact [@content-regate]. Candidates are code-selected — ward-private, ward-self facts
only, never a third-party fact — and one batched LLM judgment covers a whole tick, reusing the
existing `updateMemoryById` wrapper as the only mutation surface [@content-regate]. The loop stays
dormant until the ward enables "Review my private notes for content-sharing" in Settings.

**The notice the Familiar reads was rewritten from a full list to one line (0.14.138).** The
original `[DISCLOSURE NOTICE]` listed every fact the loop had ever opened on every single ward
turn — about 87 entries and 21,000 characters at the time it was measured, the single largest
"owed" block in the prompt [@content-regate]. `formatDisclosureLine` replaced it with one line:
a count of everything opened, how many of those are on sensitive topics, where the ward reviews
the list (Knowledge → Opened for sharing in the web UI), and — only when something is new since
the Familiar's last live turn with the ward — up to three named items plus a tally of the rest
[@content-regate]. The full list moved behind a dedicated tool, `list_opened_facts`, which the
Familiar calls when it needs the actual items rather than having them pushed into every turn
unconditionally; `acknowledge_disclosure` (told the ward, or judged no mention needed) and
`keep_memory_private` (revert a specific id back to ward-private) both read their ids from either
that tool's output or the notice line's own fresh-items list [@content-regate]. This is the same
general move as the cache-stable-prompts work elsewhere in the codebase (see
[Prompt-cache-aware context ordering](../decisions/prompt-cache-aware-context-ordering)): a
block that grows without bound and rides every turn regardless of whether anything changed is
replaced by a short per-turn summary plus an on-demand tool for the full detail.

## A privacy gate has to be checked against real data, not just logic (0.14.183)

The retroactive re-tagging loop shipped several fixes together after the gap between its
intended design and what it actually did on real notes was checked against the data rather than
only reasoned about in the abstract.

**Whole notes, not their first 500 characters.** The loop originally read `FIRST_LINES_CHARS`
(500) of each candidate, so a long note or a rolled-up weekly/monthly/yearly summary was judged
on its opening lines alone — the Familiar could decide to open a note it had never actually read
past the first couple of sentences of [@content-regate]. `selectBatch` now takes whole notes up to
`NOTE_MAX_CHARS` (40,000 characters) each, closing a batch by total size rather than by count, and
any note already opened under the old first-lines behavior gets one second look so it is judged on
its full content before the fix is trusted [@content-regate]. Summaries at every rollup tier and a
plain day's journal are excluded from candidates entirely — a summary necessarily compresses facts
about more than just the ward, so no single topic tag could ever describe it accurately
[@content-regate].

**A name in a note is not, by itself, a reason to keep it shut — but the person's own settings are
read first, in code, before the Familiar's judgment runs at all.** `src/village/others-business.js`
(0.14.183) encodes the order explicitly: a villager's Village-entry "Memory consent: Never" for
that kind of fact locks the note to `ward-private` outright; an explicit "Disclosure" setting for
that kind sends it to exactly the circle the person named; only when *neither* is set does the
Familiar's own judgment about whether the note tells someone else's own business apply, and an
unclear or unnamed case defaults to staying private [@others-business-js]. This is the concrete
instance of the general lesson this ingest's own source material states directly: check a privacy
gate against the real data before shipping it, because a name alone locking everything means the
Familiar effectively forgets its own friends in the rooms where it actually meets them, while
the wrong default in the other direction leaks somebody's stated "never." Both directions were
real failure modes this fix had to hold apart at once.

**A private fact about somebody outside the Village is not a fact about the ward.** A name that
isn't in the Village drops out of a fact's subjects, so such a fact used to look like one about
the ward alone, which the content rules may share. `tellsTheirBusiness` in `memorization.js`
catches it: when the extractor says the fact tells somebody else's business, or doesn't say and
the fact is of a private kind and names somebody who isn't in the Village, it is stored
`ward-private` and waits for this loop's proper look [@memorization-js]. A made-up character's
business is nobody's [@memorization-js].

**The candidate query was silently starving itself.** Selection fetched the newest 40 ward-private
facts and dropped the already-reviewed ones from that fixed window afterward, so once 40 or more
of the newest facts had already been judged, the query returned nothing further to review even
though older, never-reviewed facts still existed — the loop looked finished when it was actually
stuck [@content-regate]. The store now excludes already-reviewed ids from the query itself, before
the limit is applied, so the window of 40 is 40 actually-new candidates rather than 40 recent ones
regardless of review state [@content-regate].

**A fact set private by hand is treated as judged, not as an open question.** `settlePrivate(id)`
marks an id reviewed when the ward sets a memory private in the Knowledge editor, and when the
Familiar takes one back with `keep_memory_private`, so it isn't offered for judgment again on a
later tick [@content-regate]. Together with `just_us` (see [The butler](butler)'s "Who a saved
memory is about, and what stays private" section) that makes two ways for a privacy decision to
stick: one while saving, one afterwards. Who a memory is about is recorded separately
(`source_json.about`) and locks nothing by itself [@about-whom-js].

**Graceful degradation when an answer can't be parsed.** A batch whose LLM judgment comes back
unreadable retries at a smaller batch size rather than failing the whole tick outright, and a note
that still cannot be judged after that stays private rather than defaulting open [@content-regate].

## Invariants

These hold at every seam this feature touches, and any future extension of
content gating must preserve them [@build-spec]:

- **Fail-closed everywhere.** An unknown tag, an unknown topic, an absent grant,
  or a gate error all resolve to "not shown" for a villager. The ward always
  sees everything on a ward-private turn.
- **The most-permissive union is villager-scoped, never global.** Only the tiers
  a given villager actually belongs to are unioned when deciding what they can
  see — not every tier in the registry.
- **The tag is a machine value at the boundary, not model output trusted
  directly.** The model suggests a topic and level; code validates against the
  fixed vocabulary and falls back to `categoryToTag` on anything invalid, the
  same exact-values discipline [Exact values are code's job](../decisions/exact-values-in-code)
  applies to timestamps, ids, and other model-adjacent values elsewhere in this
  codebase.
- **Every phase shipped with a recall-path pipeline test**, not only pure-function
  unit tests, because a wiring gap in the gate is exactly the kind of failure a
  pure-function test cannot catch [@build-spec].

Because this feature governs what a session is allowed to be told, it is a
read-side control in the same sense [Trust tiers gate reads, not writes](../decisions/trust-tiers-gate-reads-not-writes)
describes for the underlying single-audience system: content gating narrows
*what a villager tier can see* further than the coarse floor already did, but it
still has no bearing on what a conversational partner can get written into
memory in the first place — that remains the model's own behavioral judgment,
not an architectural filter [@build-spec].

## Related

- [Phylactery](phylactery) — the canonical store whose audience-native records
  provide the coarse floor this feature layers on top of.
- [A room's audience that can't be resolved falls back toward strangers](../decisions/audience-resolution-fails-to-strangers) —
  the shared `roomGate`/`roomGateOrStranger` derivation this page's `audienceTopics`/
  `audienceVisible` pair now comes from, and the fail-toward-strangers rule for when the
  registry read behind it fails.
- [Shared web chat](shared-web-chat) — the 0.14.122 feature that gave the web chat the
  per-message room concept `roomGateOrStranger` resolves against.
- [Trust tiers gate reads, not writes](../decisions/trust-tiers-gate-reads-not-writes) —
  why the underlying category/grant system is read-only gating, and why write
  protection is a separate, behavioral defense; this feature inherits that same
  read/write split.
- [Exact values are code's job](../decisions/exact-values-in-code) — the general
  rule that a model-suggested value must be validated and canonicalized in code,
  which `normalizeTag(...) || categoryToTag(...)` applies here.
- [Session memorization](session-memorization) — the extraction pipeline whose
  prompts gained the `content_tag` field this page describes.
- [Autonomous loops](autonomous-loops) — where the content-re-gate background worker sits
  alongside the rest of the loop set, and the shared off-switch/degradation contract it follows.
- [Villager proactive context](villager-proactive-context) — a third caller of this gate: the
  villager-facing "what we've been talking about" recall extends `list_by_subject` with the same
  audience-floor-plus-content-tag pair `memory.search` applies, rather than adding a second gate.
- [Tomes and keyword lore](tomes-and-lore) — a fourth caller, added 0.14.89–0.14.92: `room-lore.js`
  gates keyword-triggered Tome entries by room with `memoryVisibleToVillager`, the same per-topic
  grant check this page describes, filtering entries before keyword activation rather than after.
- [Prompt-cache-aware context ordering](../decisions/prompt-cache-aware-context-ordering) — the
  cache-stable-prompts rule whose logic the disclosure-notice collapse above follows: a growing,
  unconditional per-turn block replaced by a short summary plus an on-demand tool for detail.
