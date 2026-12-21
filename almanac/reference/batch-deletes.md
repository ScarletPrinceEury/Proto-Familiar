---
title: "Batch Deletes: Confirm-Then-Act Removal of Schedule Items, Intentions, and Memories"
topics: [reference, tools, unruh]
sources:
  - id: batch-delete-js
    type: file
    path: src/tools/batch-delete.js
  - id: confirm-codes-js
    type: file
    path: src/util/confirm-codes.js
  - id: thread-ref-js
    type: file
    path: src/pondering/thread-ref.js
  - id: cerebellum-js
    type: file
    path: cerebellum.js
  - id: tool-surfacing-js
    type: file
    path: tool-surfacing.js
  - id: batch-delete-test
    type: file
    path: tests/batch-delete.test.mjs
---

# Batch Deletes: Confirm-Then-Act Removal of Schedule Items, Intentions, and Memories

`schedule_delete_many`, `intention_drop_many`, and `memory_delete_many` (0.14.165) remove several
schedule nodes, intentions, or memories in one call instead of one id at a time [@batch-delete-js].
Before they existed, a weekly rebuild of nine reminders was nine separate tool calls, and clearing
a pile of near-duplicate intentions took one round per intention. All three share one
implementation, `src/tools/batch-delete.js`'s `runBatch`, and the same two-call confirm shape the
Google Calendar write-back gate introduced for `schedule_push_to_google` (see [Autonomous
loops](../architecture/autonomous-loops)'s "Write-back is a confirm-then-act gate" section) — the
one-time-code primitive that gate used, `issueCode`/`takeCode`, was pulled out into its own module,
`src/util/confirm-codes.js`, so both features (and any future two-call destructive action) read the
same code-TTL contract [@confirm-codes-js].

## The two-call shape

Every batch tool takes the same two calls, keyed by `kind:ids` so a changed match set invalidates
a stale code [@batch-delete-js]:

1. **Preview.** The first call removes nothing. It lists every item the filters currently match
   and returns a short, one-time code (`issueCode`) bound to that exact id set, good for 30
   minutes [@confirm-codes-js].
2. **Confirm.** The second call repeats the same filters and passes `confirm` with that code
   (`takeCode`). If the matching set changed in between — a new item appeared, an old one was
   already removed — the code no longer matches the freshly computed key, and the tool returns the
   new preview instead of deleting anything [@batch-delete-js].

This is deliberately the same shape [A tool that reaches outside the app never rides the fixed
tool list](../decisions/external-effect-tools-never-fixed) was written to protect: a call that
reaches a batch-delete tool by mistake (a provider bending a call meant for one tool onto a
different, listed one) previews instead of deleting, because the mistaken call will not be
carrying the right code.

`MAX_BATCH` caps one run at 100 items; a match set over that limit is refused outright ("narrow it
down") rather than silently truncated [@batch-delete-js]. Every item actually removed is appended
to `logs/batch-deletes.jsonl` *before* the delete runs — the same archive-before-destructive-write
discipline [Archive before destructive autonomous writes](../decisions/archive-before-destructive-autonomous-writes)
established for pondering consolidation — and a removed memory additionally gets Phylactery's own
per-write snapshot [@batch-delete-js].

## Narrowing a batch: ids or filters

A batch call always needs something that narrows it — exact ids, or a combination of filters —
never "everything of a type" [@batch-delete-js]:

| Tool | Filters | Always skipped |
|---|---|---|
| `schedule_delete_many` | `ids`, `label` (text or `/regex/`), `type` (`event`/`task`/`reminder`/`hold`), `from`/`to` date range | already-resolved items; calendar-synced (`payload.source === 'gcal'`) items; items in a recurring series; a `reminder` with a set time, unless the call is a live turn with the ward |
| `intention_drop_many` | `ids`, `what` (text or `/regex/`), `thread` (the pondering topic a tell came from, via `threadRefFor`), `source`, `trigger` | only active intentions are matched; a dropped or already-done one never shows up |
| `memory_delete_many` | `ids`, `query` (search), `content` (text or `/regex/`), `from`/`to` date range | — |

A pattern is a `/regex/` (case-insensitive) when it is wrapped in slashes, or plain
case-insensitive substring text otherwise (`compilePattern`) [@batch-delete-js]. The `thread`
filter resolves through the same `threadRefFor(about)` helper pondering uses to merge a new tell
into one already waiting from the same topic (see [Noticing](../architecture/noticing)'s tells
section) — a batch can drop every intention a pondering thread produced by naming the thread once
[@thread-ref-js] [@batch-delete-js].

## Ward rules baked into the matcher, not left to the model

Three restrictions are enforced in code, before a batch ever reaches the confirm step
[@batch-delete-js]:

- **Reminders with a set time, and memories in bulk, only run on a live turn with the ward** —
  `ctx.wardPrivate`/`ctx.noticing` gate both `scheduleBatch` and `memoryBatch` — never from a
  noticing tick, because the ward often relies on several reminders for one thing and a background
  loop acting on a misread filter is a harder mistake to notice than one made in conversation.
- **Calendar-synced items and recurring series are never batched** — a synced item is resolved or
  deleted in Google Calendar itself, and a series ends through `schedule_resolve` with
  `scope:'series'`, so both are filtered out of the match set before the preview is even shown.
- **A batch call needs a real narrowing input.** Ids carry no dates, so "this week's reminders"
  needs a `from`/`to` range rather than an id list — this was found by asking the Familiar to draft
  the calls before the tool was built, which surfaced that date-only selection had no filter to
  reach for until `from`/`to` was added.

## Tool placement: every intention tool is core

`intention_drop_many` is tagged `core` in `TOOL_MODULES`, like every other `intention_*` tool —
`intention_set`, `intention_list`, `intention_drop`, `intention_done`, `intention_mark_fired`, and
`intention_visibility` are all always advertised, never surfaced conditionally, by a ward directive
recorded in `tool-surfacing.js` (2026-09) [@tool-surfacing-js]. See [Tool surfacing and
provider-safe ceiling](../architecture/tool-surfacing) for the surfacing/ceiling mechanism this
placement sits inside; `schedule_delete_many` and `memory_delete_many` instead ride their ordinary
contextual modules (`schedule-write`, `memory-edit`) and surface the same way their single-item
siblings do.

The three executors in `cerebellum.js` are thin: each passes the real Unruh or Phylactery calls into
the shared engine as injected dependencies, which is what lets the tests run every rule against
fakes and then cross into a real Unruh for the schedule and intention pipelines [@cerebellum-js]
[@batch-delete-test].

## Related

- [Autonomous loops](../architecture/autonomous-loops) — the Google Calendar write-back gate this
  tool family's two-call shape and `confirm-codes.js` generalize from.
- [Archive before destructive autonomous writes](../decisions/archive-before-destructive-autonomous-writes) —
  the archive-before-delete discipline `runBatch` follows, applied here to a ward-triggered rather
  than autonomous deletion.
- [A tool that reaches outside the app never rides the fixed tool list](../decisions/external-effect-tools-never-fixed) —
  why a confirm-code gate also protects against a provider bending a call onto the wrong tool.
- [Noticing](../architecture/noticing) — the tells-delivery mechanism that produces the
  `on_next_contact` intentions a `thread`-filtered `intention_drop_many` call can clear in bulk.
- [Tool surfacing and provider-safe ceiling](../architecture/tool-surfacing) — the module-placement
  system `intention_drop_many`'s always-core status is a worked example of.
