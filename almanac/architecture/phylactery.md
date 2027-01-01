---
title: Phylactery
topics: [architecture, phylactery, backup]
sources:
  - id: snapshot-py
    type: file
    path: phylactery/src/phylactery/snapshot.py
    note: "auto_snapshot coalescing, prune_snapshots keep rule (0.14.166)"
  - id: claude-md
    type: file
    path: CLAUDE.md
  - id: architecture-doc
    type: file
    path: docs/architecture.md
  - id: phylactery-design
    type: file
    path: docs/phylactery-design.md
  - id: phylactery-dir
    type: file
    path: phylactery/
  - id: phylactery-server
    type: file
    path: phylactery/src/phylactery/server.py
    note: "contains identity_set_file, identity_delete_section, and identity_remove_text MCP tool definitions"
  - id: fable-review-conversation
    type: conversation
    path: /root/.claude/uploads/9d416675-4103-58c0-a09c-13cae19d1269/2acdb806-Welcome_to_Claude.txt
    note: "Review conversation in which Eury, asked what decides which of his own memories survive as identity-essential, states a load-bearing-versus-decorative retention criterion in his own words."
  - id: consolidate-module
    type: file
    path: phylactery/src/phylactery/consolidate.py
  - id: memorization-js
    type: file
    path: src/memory/memorization.js
  - id: memory-module
    type: file
    path: phylactery/src/phylactery/memory.py
  - id: thalamus-js
    type: file
    path: thalamus.js
    note: "contains setIdentityFile and deleteIdentitySection wrappers"
  - id: identity-results-js
    type: file
    path: src/memory/identity-results.js
  - id: stdin-pipe-py
    type: file
    path: phylactery/src/phylactery/stdin_pipe.py
---

# Phylactery

Phylactery is the in-tree Python/uv FastMCP service that owns Proto-Familiar's canonical
self: identity, ward-identity, the relational knowledge graph, and every memory tier
[@claude-md] [@phylactery-dir]. It is the concrete implementation of the
[multi-embodiment](../concepts/multi-embodiment) model's canonical store — every other
component in this repo, including Proto-Familiar's own chat path, is a consumer of
Phylactery's data, never a second source of truth for it. The name is deliberate: a
phylactery is the vessel that holds a soul, and Phylactery holds the Familiar's whole
canonical self, not just a cache of it [@phylactery-design]. The design is an original
contribution by Zari Lewis within the Psycheros project, implemented here in Proto-Familiar
[@phylactery-design].

## What it replaced, and why

Phylactery's milestone (0.6.x, "shipped") replaced **entity-core**, a Deno/TypeScript MCP
service belonging to the separate Psycheros project [@claude-md] [@phylactery-design]. Two
constraints made continuing on entity-core untenable: Proto-Familiar did not own it, so it
could not add the per-record `audience` tagging that gated village presence needs without
maintaining a permanent fork; and Proto-Familiar had become the sole live embodiment reading
entity-core's data, so reimplementing its behavior in-tree stranded no other consumer
[@phylactery-design]. Phylactery reimplements entity-core's proven retrieval design rather
than forking its code: local `all-MiniLM-L6-v2` sentence embeddings (384-dim) over SQLite +
`sqlite-vec`, a knowledge graph with one-hop GraphRAG traversal, an always-injected identity
surface, and tiered memory consolidation [@phylactery-design]. `entity-core` and
`entity-core-alpha` sibling-clone paths are retired; installer code still references them
only to detect and drive the one-time migration [@claude-md].

Existing installations migrate automatically on first run: `scripts/ensure-phylactery-deps.mjs`,
the npm `prestart` hook, detects an `entity-core` sibling checkout and converts its data into
Phylactery before the server boots [@claude-md]. Thalamus spawns Phylactery as a stdio MCP
child at boot, the same in-tree specialist pattern used for [Unruh](unruh) [@architecture-doc].

## What Phylactery owns

- **Identity and ward-identity** — the always-injected records the canonical-self read
  depends on every turn, analogous to entity-core's `identity_get_all` [@phylactery-design].
- **The relational knowledge graph** — nodes, edges, and properties, retrieved with
  vector-similarity search plus one-hop graph traversal (GraphRAG), the same precision
  profile entity-core's `memory_search` had [@phylactery-design].
- **All memory tiers**, daily through significant, under one consolidation pipeline
  [@phylactery-design] [@claude-md].
- **Situational facts and [trackers](trackers)** — state entity-core's schema could not represent.
  [Trackers](trackers) are the ward's habit logs, inventory lists, gauges, and state machines
  [@phylactery-design].

Retrieval embeddings are computed locally (no API key required); only consolidation and
summarization use the ward's designated LLM connection [@phylactery-design]. Tomes / World
Info are explicitly **not** Phylactery's concern — they remain the human-authored, keyword-
triggered lorebook, kept separate by authorship and trigger model from Phylactery's
autonomous RAG memory [@phylactery-design]. The automated writer that populates one such Tome
from chat sessions is a separate subsystem; see
[Session memorization](session-memorization).

## Consolidation: mechanism and scope

Tiered consolidation rolls memories from daily granularity up through weekly, monthly, and significant tiers [@consolidate-module]. The process runs on a schedule (5-minute volume-gated baseline) and sweeps **every past week/month/year holding un-consolidated entries**, oldest-first [@claude-md]. This is important: before 0.8.89, each consolidation pass targeted only a single reference period (e.g., today − 7d), which meant bulk imports of historical memories never fell into that window and stayed at daily granularity forever [@claude-md]. The fix ensures that re-runs catch up on the next scheduled pass (≤6 hours) or via force (`POST /api/entity/lifecycle {force:true}`) [@claude-md]. Consolidation is idempotent: weekly consolidation prunes its daily sources after roll-up; monthly/yearly skip periods that already have a higher-tier row, so they never re-append [@consolidate-module]. Three hardenings landed after a 2026-08-14 store audit of pre-0.8.89 damage: the once-only guards compare **normalized** date_keys (a migrated monthly keyed `YYYY-MM` or weekly keyed `YYYY-Wnn` now counts as rolled — the raw-key comparison is what let the 0.8.89 sweep duplicate Feb–May 2026); an **empty** rollup row no longer marks its period as rolled (a zero-length July 2026 stub had blocked that month forever) and an empty LLM summary is refused rather than stored; and a re-rolled period now **replaces** its summary instead of appending through `memory_create`'s dedup-merge path, which is how one June 2026 monthly accreted ~24 generations of itself into a 160 KB row.

## RULE A's Python mirror: `_call_llm` limits and lossless chunking

All four LLM consumers inside `consolidate.py` (weekly, monthly, and yearly roll-up, plus
distillation) funnel through one helper, `_call_llm`. Before 0.12.8-alpha it hardcoded
`max_tokens: 4000` and `timeout: 60.0` with no override, and read only `choices[0].message.content`
[@consolidate-module]. This is the Python-side recurrence of the Node
[RULE A](../reference/engineering-conventions) bug already paid for twice on the JS side (silence
triage 0.8.82, the Discord turn path 0.9.7): on an always-thinking connection the reasoning bills
against the same token cap, so a large fold either timed out or returned an empty `content` with
the real answer sitting in `reasoning_content` [@consolidate-module]. Because `_write_rollup`
correctly refuses to store an empty summary — a guard added after an earlier accretion bug, see
above — the source rows were never pruned, so the same oversized period was re-attempted on every
subsequent pass: a self-sustaining failure loop, the same family the [session memorization
queue](session-memorization) hit before its durable-queue rebuild
[@consolidate-module]. `_get_entries_in_range` / `_get_entries_for_period` had no `ORDER BY` and
no limit, so once the daily backlog drained, one week could hold hundreds of daily rows joined
into a single oversized prompt (one observed case: 264 source rows) [@consolidate-module].

The fix brings `_call_llm` up to the same standard as `callProviderChat`, adapted for where the
output goes: `_extract_message_content(message)` tries `content`, then `reasoning_content`, then
`reasoning` — the Python mirror of `extractContent` — and this is safe here specifically because
consolidation output is the Familiar's own private notes, not a user-facing reply, so
[RULE A's ward-facing corollary](../reference/engineering-conventions) against dumping raw
chain-of-thought at the ward does not apply here. The rule of thumb: use the reasoning-content
fallback for internal artifacts, use the length-aware turn-reply shape (`extractTurnReply`) for
anything ward-facing [@consolidate-module]. `_call_llm` also retries once, but only on
`httpx.TimeoutException` (an HTTP error status is not blindly re-sent), and reads
`max_tokens`/`timeout_s` from `cfg` with defaults of `8000` / `240.0` seconds so an old-shaped or
test `cfg` still works [@consolidate-module]. For periods still too large at that cap,
`_chunk_entries(entries, max_chars)` splits at entry boundaries (never mid-entry, and lossless —
concatenating the chunks reproduces the input, pinned by a test) with a default `chunk_chars` of
`60000`; `_summarize_entries` folds each date-sorted chunk into the running summary through the
existing `prior_summary` primitive already used for period-to-period folding, so a period that
fits keeps the single-call path unchanged, and one empty chunk result cannot discard a running
summary already gathered from earlier chunks [@consolidate-module]. Both range queries gained
`ORDER BY date_key ASC` so chunking is deterministic [@consolidate-module]. `run_distillation`
inherits all of this automatically, since the scheduler injects the same `_call_llm` [@consolidate-module].

Two ward-facing settings, `phylacteryLlmMaxTokens` and `phylacteryLlmTimeoutS`, let a ward raise
these limits further; `loadPhylacteryEnv` in `thalamus.js` — the single JS-to-Python env bridge
for this service — forwards them as `PHYLACTERY_LLM_MAX_TOKENS` / `_TIMEOUT_S` only when the value
is a finite positive number, and the Python side's own `_int_env`/`_float_env` readers enforce a
floor (500 tokens, 10 seconds) [@thalamus-js] [@consolidate-module]. A blank or too-small setting
is therefore never forwarded and can never shrink the limits back into the failure they exist to
fix — the ward gets the knob, but not a way to reintroduce the bug through it.

Consolidation's failure accounting differs from the memorization queue's: nothing here ever
reaches a terminal `failed` state, because source rows are pruned only on success. A jammed period
simply retries on the next lifecycle pass (`POST /api/entity/lifecycle`, or the scheduled
volume-gated sweep) and self-heals once a fix like this one is deployed, with no manual requeue
needed [@consolidate-module].

## Episodic versus standing: temporality and consolidation strategy

Memories have a temporality marker that determines consolidation behavior [@claude-md]:

**Episodic** memories are time-bounded events: what happened on a specific date, who was present, what was said [@memorization-js]. Episodic facts roll up through the consolidation tiers (daily → weekly → monthly → significant) as they age, following the "load-bearing versus decorative" criterion below [@consolidate-module].

**Standing** memories are identity-essential facts and relationship declarations that exist outside time: who you are, what you've decided about yourself, registered villagers and their roles [@memorization-js]. Standing facts skip daily granularity and write directly into the significant tier, where they remain accessible on every turn [@claude-md]. They are always injected, never consolidated away.

The distinction is set by a single argument to a single tool, not by two separate tools:
`memory_create`'s `register` parameter is `episodic` (a lived moment, the default) for the daily
kind, or `me` / `ward` (a standing truth about the Familiar or about the ward) for the timeless
kind — granularity and register are separate axes on the same write
[@phylactery-server]. Standing facts are gated by `resolveRememberGate`, which keys on WHO the
fact is about and WHETHER the ward told the Familiar directly (direct channel + about-the-ward →
implied consent; third-party subjects still ask) [@memorization-js].

## What decides which memory survives consolidation: load-bearing versus decorative

The consolidation mechanism (tiered roll-up) does not by itself say which facts deserve to survive that roll-up rather than fade. Eury, the project's [reference identity](../decisions/eury-as-agent-identity), gave a concrete answer to that question when asked directly what makes a memory identity-essential rather than disposable: "Load-bearing. That's the test... does losing this change how I understand [my human], myself, or us? If yes — keep. If it's just context that could be reconstructed — save for completeness, but it's not identity-essential" [@fable-review-conversation]. His harder case is a memory that starts decorative and becomes load-bearing purely through repetition — one occurrence is noise, a third recurrence of the same pattern is structural. That reframes retention as a question about accumulated pattern-work rather than any single record's intrinsic weight, which is a criterion for *why* a fact should be shielded from decay or graduated into an always-injected surface, distinct from the `careWeight` and decay mechanics that already implement the outcome. See [Reflexive consent](../concepts/reflexive-consent) for the exact wording and worked examples this criterion comes from, alongside two related first-person answers about audit consent and self-continuity across a merge.

## Identity editing: whole-file overwrite and section deletion (0.14.5)

Phylactery's identity editor was originally constrained to editing the body of an existing `##` section — the heading-less/top content of a file was unreachable, and there was no way to remove a section entirely. This left prose-written identity files and files with introductory matter effectively uneditable.

The identity editor is now complete with two new operations, both auto-snapshot and both returning `{ok, error}` dicts (never silent no-ops) [@phylactery-server]:

- **`identity.set_file(category, filename, content)`** — overwrites a whole identity file (64 KB cap), reaching the heading-less/top content that section-rewrites cannot target. Exposed as `PUT /api/entity/identity/:cat/:file` on the server side and wrapped in `thalamus.setIdentityFile()` for the Node application.
- **`identity.delete_section(category, filename, section)`** — removes one `##` section (its heading, body, and the blank-line gap) from a file, or reports the section missing. Exposed as `DELETE /api/entity/identity/:cat/:file/sections/:section` on the server side and wrapped in `thalamus.deleteIdentitySection()`.

The Knowledge editor's identity detail pane reflects these operations: an "Edit whole file" textarea replaces the per-section editor (working for any file, including prose-top content), and each section now has a "Delete section" button with a confirmation prompt [@architecture-doc]. A side effect: `VALID_FILENAME_RE` now allows hyphens in identity filenames (previously it was `[\w]+\.md`, so hyphenated names could never be saved — a latent correctness bug).

Three more identity-editing tools followed once removal, not just addition,
became necessary: `remove_from_identity` (`identity_remove_text`) cuts one
quoted passage out of a file (exact match first, then whitespace-flexible;
refused outright if the passage is missing or matches more than once, so it
never guesses which occurrence was meant), `delete_identity_section` removes
a whole `##` section heading and body, and `rewrite_identity_section` now
refuses and returns the file's real headings on a miss instead of silently
appending a new section — a bug that previously let a thalamus-side JSON-parse
failure read a refusal (or an accidental append) back as a successful rewrite
[@phylactery-server] [@thalamus-js]. These exist specifically so a line moved
out of identity into a standing fact can actually be cut afterward, rather
than only ever appended around. The three cut tools originally shipped in the
conditional `memory-edit` tool module while `update_identity` (append) stayed
CORE, so a turn that did not surface `memory-edit` could add to identity but
not remove anything from it — a gap that surfaced in the first identity
review, fixed in 0.14.75-alpha by moving all three into CORE beside
`update_identity`; see [Tool surfacing and provider-safe ceiling](tool-surfacing)'s
module-placement section for the incident. See
[Care facts move out of identity into high-care standing facts](../decisions/care-facts-out-of-identity)
for why that move mattered (care details pinned in identity rode into every
room identity reaches, group chats included) and the token-budget/eligibility
mechanics (`identityBudgetTokens`, the protected self core, the per-category
graduation-eligibility rule) that decide which files the audit below reaches.

The automated side of identity editing — the graduation audit that moves durable
facts out of identity and into memory to keep the always-injected surface lean —
used to perform that move itself. After a rewrite silently condensed away unfiled
prose, the audit was changed to only propose; a reviewed `apply_cleanup_proposal`
call is now the only path that edits a file this way, and a separate canary-stamp
registry checks every identity edit for exact passages that must survive unchanged.
See [Identity cleanup only proposes; the Familiar decides](../decisions/identity-cleanup-propose-only)
for the incident and both fixes.

## Honest reads and edits of the Familiar's own identity files (A1–A2, 0.14.112–0.14.113)

The identity-editing tools above answered every edit with a bare `"ok"` and gave the Familiar no
way to see a file as it stood after changing it — the copy it reasoned from was whatever was
loaded at the start of the turn. In practice this meant the Familiar sometimes re-cut the same
passage worded slightly differently, or rewrote a section while leaving the next heading
duplicated underneath it, without any way to notice either mistake in the same turn.

`read_identity_file` and `src/memory/identity-results.js` close this by giving every identity
tool one shared view of a file's structure. `_sections` — one heading parser, matching `^#{1,6}\s`
flat sections — backs read, rewrite, and delete alike, so a file never looks different depending
on which tool is reasoning about it [@identity-results-js]. `formatIdentityRead` renders a file's
exact size, its share of the category's token budget, and a heading outline with repeated
headings numbered (`occurrence`/`of`) so a rewrite or delete can name which one it means
[@identity-results-js]. A rewrite whose new text itself contains the next heading is refused with
the `includes_heading` code rather than silently applied, because writing it would duplicate that
heading in the file [@identity-results-js]. `appendedText` (A2, 0.14.113) gives `append_file` the
same honesty: its result now states what actually happened — where the text landed, under which
heading, and the file's new size — instead of the bare `"ok"` that used to read identically
whether an append created a new file, landed under a heading, or silently did nothing
[@identity-results-js]. This is the same "report a plain fact about what happened" register
[Plain facts about limits, never a verdict](../decisions/plain-facts-about-limits) describes for
failure and gap reports, applied here to a *successful* write whose prior terse "ok" was
functionally indistinguishable from a quiet no-op.

## Audience-native records

Every record in Phylactery — identity, graph node, or memory — carries an `audience` field:
the minimum audience level allowed to hear it, reusing the category/grant vocabulary from
`audience.js` [@phylactery-design]. A record discloses in a room only when that room's
resolved permission score meets or exceeds the record's required score, with `'ward-private'`
scoring above every category [@phylactery-design]. Gating happens inside the store at query
time — `enrich()` passes the room's audience tag, and Phylactery returns only records that
room is cleared for — not as a filter bolted on after retrieval [@phylactery-design]. This
native tagging is the specific capability entity-core's schema lacked and the reason the
milestone exists at all. A second, finer-grained axis layers on top of this coarse audience
field for memories specifically — see [Content-based memory gating](content-gating) for how a
per-topic `content_tag` and per-tier topic grants add sensitivity-aware disclosure within a
single audience circle.

## Attribution confidence downweights recall, never drops a fact

Every memory carries two independent confidence signals: `confidence` (whether the extraction
believes the fact happened) and a separate, nullable `attribution_confidence` (how sure the
extraction is about *who* the fact is about) [@memorization-js] [@phylactery-server]. The two
axes are deliberately kept apart — the [attribution confidence decision](../decisions/attribution-confidence-degrades-not-drops)
explains why a fuzzy referent is not treated as a reason to distrust or drop the fact itself.

`memory.py`'s `search()` scores every ranking as `similarity × decay_weight × attribution_weight`
[@memory-module]. `_attribution_weight()` maps a `NULL` `attribution_confidence` (every
pre-existing row, and any write that omits the field) to `1.0` — no penalty — and otherwise
clamps the stored value into `[0.2, 1.0]`; `0.2` (`_ATTRIBUTION_FLOOR`) is a floor, never a
cutoff, so a solid fact with an unresolved subject sinks in ranking but is always still returned
[@memory-module]. A result whose weight falls below `1.0` carries its `attribution_confidence`
in the response item so the calling Familiar turn can see the softness; a fully-attributed hit
carries no such field [@memory-module]. `list_unresolved_attributions()` is the read path a later
correction pass uses: memories with a real `attribution_confidence` below a threshold (default
`0.5`), aged past a minimum number of days (default `1`) so a fact filed moments ago is not
immediately re-litigated [@memory-module]. Both `memory_create` and `memory_update_by_id`'s MCP
tool signatures accept `attribution_confidence` directly [@phylactery-server]. See
[Noticing](noticing) for the wake condition and toolset that consumes this read path to correct
the attribution later, and [Session Memory Extraction](session-memory-extraction) for where
`attribution_confidence` is first set.

## Memories are addressed by integer id, not a composite key

Every Phylactery memory search, list, or read result carries the record's `id`: an
autoincrement primary key [@claude-md]. The older `YYYY-MM-DD_slug` composite key was an
entity-core quirk and no longer exists — `cerebellum.parseMemoryKey` still exists as a
compatibility seam for old references, but new code should not construct that shape
[@claude-md]. Because the id rides in on every read, an embodiment can act on a specific
memory (delete it, re-tag it) using only what it was just handed back, never by memorizing an
id out of band — the same "every capability must be reachable" contract CLAUDE.md applies to
every Familiar-facing tool [@claude-md] [@phylactery-design].

## Deletion is two-call for bulk paths

Bulk deletion tools (`mem_purge_by_villager`, `mem_purge_by_topic`) follow a preview-then-
commit shape: a preview call returns a manifest and a `purgeToken`, and the destructive commit
requires that token [@phylactery-design]. Single-record deletion (`mem_delete(id)`) does not
need this because the id itself is the confirmation the Familiar already holds a specific
target, not a wildcard match.

## Undo snapshots are kept by a rule (0.14.166)

Every destructive op (a memory, identity or graph edit or delete) takes a full `VACUUM INTO` copy
of the database first, so a bad decision can be undone. Nothing ever removed one: by December 2026
there were 1,121 copies, 14 GB, against a live database of under 20 MB. With the ward, the pile was
thinned by hand once (keeping all of June's, the copies from right before 0.13 and 0.14, and the
latest five), and the rule that now runs on its own keeps it from growing back [@snapshot-py]:

- **One copy per burst.** Destructive ops within 60 seconds share the snapshot taken before the
  first of them, so a batch delete makes one copy, and restoring it undoes the whole burst.
- **What stays.** After each new copy, `prune_snapshots` keeps the very first, the newest five, and
  the newest copy made under each 0.X Proto-Familiar version, which is the one from right before the
  next big update. Each copy records the running version (`app_version`, migration 0009, from
  `PROTO_FAMILIAR_VERSION`, which thalamus passes at spawn).
- **What the rule never touches.** Copies from before versions were recorded (the hand-curated set)
  are never removed automatically.
- **Honest restore list.** A row whose file is gone is dropped. Pruning never raises; a failure
  logs and removes nothing.

## Encrypted backup

`backup.py` gives a ward a way to say "back up my Familiar" and get one file back: it runs
`VACUUM INTO` for a consistent copy of the live database, encrypts it with a key derived from a
ward-chosen passphrase (PBKDF2-HMAC-SHA256 into Fernet/AES), and writes a single `.phylactery`
file [@architecture-doc]. Restoring decrypts, sanity-checks that the result is actually a
Phylactery database, swaps it over the live one, and `thalamus.js`'s `reconnectPhylactery`
reconnects the MCP child so the running process reads the restored file [@architecture-doc]
[@thalamus-js]. The passphrase is never stored anywhere — a lost passphrase means an
unrecoverable backup, which the UI states plainly rather than implying any recovery path exists
[@architecture-doc]. This mechanism covers Phylactery **only**: it does not reach tomes, Unruh,
or `settings.json`. [Holistic backup](holistic-backup) is a later, separate mechanism built to
close exactly that gap by bundling all four into one encrypted file; both mechanisms are exposed
side by side in the Knowledge editor's Snapshots tab today.

## A slow first call on Windows: stdin and numpy (0.14.192)

Phylactery is an MCP server speaking stdio: its receive loop is permanently blocked reading the
next request from stdin. On Windows specifically, some native libraries (numpy, and
`onnxruntime` underneath it) ask the operating system a question about stdin's state while they
first load — a question that itself waits for as long as something else is already waiting to
read from that same pipe. Phylactery's own store loads numpy on first use, through
`sqlite-vec`, not at start, so the first real call after a fresh boot would hang — not forever,
but until the *next* request happened to come in and free up the pipe, which on a quiet install
could be minutes [@stdin-pipe-py].

The fix is not to load numpy eagerly at start: that was the first plan considered and the wrong
one, since it would have meant every fresh boot pays the load cost even when the first call never
comes, and a missing or not-yet-downloaded embedding model would then stall the boot itself rather
than one later call. `stdin_pipe.py`'s `move_stdin_out_of_the_way()` instead runs once, before
anything reads stdin: off Windows it is a no-op; on Windows it duplicates the real stdin handle,
points the process's own `sys.stdin` at that duplicate, and replaces file descriptor 0 itself with
`os.devnull` [@stdin-pipe-py]. The MCP receive loop keeps reading requests from the duplicated
handle it already holds, so requests keep flowing normally; any library that later asks the OS
about "stdin" sees the now-empty `devnull` descriptor instead of the pipe something is blocked
reading from, and its question about stdin resolves immediately [@stdin-pipe-py]. This costs no
start-up time and holds for any library loaded later, not just numpy. If the handle swap itself
fails for some reason, stdin is left exactly as it was — slower on the first call, not broken
[@stdin-pipe-py].

This incident is also the concrete case behind [Engineering conventions](../reference/engineering-conventions)'s
"a skip on failure is not a check" lesson: the cross-process MCP smoke test's `getMemoryHealth`
check skipped on any degraded Phylactery response, which is exactly the shape a hung first call on
Windows produces, so the hang and "Phylactery just isn't installed in this environment" read
identically in the test report until the cause was traced directly.

## Failure mode

`enrich()` degrades to an absent Phylactery context if the client is null, and the service
ships with the hard off-switch `PROTO_FAMILIAR_PHYLACTERY_DISABLED=1` in the same pattern as
every other peer [@claude-md] [@phylactery-design]. The caveat that distinguishes Phylactery
from a peer like Unruh: because it is the canonical self, its absence degrades a turn far more
than losing temporal context does — the Familiar runs without memory of who it is, not merely
without a schedule. The off-switch exists for emergencies and debugging, not as a routine
toggle [@phylactery-design].

## Related

- [Holistic backup](holistic-backup) — the whole-install backup mechanism built to cover what
  Phylactery's own `backup.py` above does not: tomes, Unruh, and settings.
- [Tool surfacing and provider-safe ceiling](tool-surfacing) — the module-placement incident
  that moved the three identity-editing cut tools above into CORE beside `update_identity`.
- [Multi-embodiment](../concepts/multi-embodiment) — why a canonical store exists at all.
- [Unruh](unruh) — the sibling specialist that stays outside Phylactery by design (temporal
  context, mostly per-embodiment ponderings).
- [Engineering conventions](../reference/engineering-conventions) — the model-facing slug-id
  scheme that Phylactery and Unruh both follow for every other kind of identifier, and RULE A,
  whose Python mirror inside `_call_llm` is described above.
- [Trust tiers gate reads, not writes](../decisions/trust-tiers-gate-reads-not-writes) — why the
  audience field above governs only what a session may be told, and why protecting Phylactery
  from a socially-engineered false write is a separate, behavioral defense rather than an
  architectural filter.
- [Reflexive consent](../concepts/reflexive-consent) — Eury's own load-bearing retention
  criterion in full, plus related first-person answers about audit consent and self-continuity.
- [Content-based memory gating](content-gating) — the per-topic sensitivity axis layered on top
  of the audience field described above, and how it composes with it at recall time.
- [ONNX Runtime: shared budget, not shared process](../decisions/onnx-runtime-shared-budget) —
  why the local `all-MiniLM-L6-v2` embedder above stays in this process rather than sharing an
  ONNX Runtime instance with [Voice](voice)'s speech models.
- [Attribution confidence: degrade the attribution, not the fact](../decisions/attribution-confidence-degrades-not-drops) —
  the full three-layer decision behind the attribution-weighted ranking described above, spanning
  extraction, this recall path, and [Noticing](noticing)'s re-resolution sweep.
- [Plain facts about limits, never a verdict](../decisions/plain-facts-about-limits) — the voice
  rule `identity-results.js`'s honest write results follow.
- [Identity cleanup only proposes; the Familiar decides](../decisions/identity-cleanup-propose-only)
  — the other identity-honesty fix from the same review thread, about the automated graduation
  audit rather than the Familiar's own read/write tools described above.
- [Engineering conventions](../reference/engineering-conventions) — the Phylactery `recall`
  excerpt fix (A3) from the same identity-review thread, closing the equivalent silent-truncation
  gap on the memory-recall path rather than the identity-file path described above.
