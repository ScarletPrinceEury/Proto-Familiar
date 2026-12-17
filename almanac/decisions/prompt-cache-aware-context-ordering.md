---
title: "Prompt-Cache-Aware Context Ordering: Static Prefix, Dynamic Depth-Injection"
topics: [decisions, architecture]
sources:
  - id: server-js
    type: file
    path: server.js
    note: "Also citing commit ceb75a5, 'Prompt-cache-aware enrichment: split static prefix from dynamic depth-injection' (2026-05-19), the commit that introduced this file's static/dynamic split — its message records the diagnosis and a measured ~90% reduction in re-billed prefix tokens."
  - id: thalamus-js
    type: file
    path: thalamus.js
  - id: architecture-doc
    type: file
    path: docs/architecture.md
  - id: engagement-conversation
    type: conversation
    path: /root/.claude/uploads/9d416675-4103-58c0-a09c-13cae19d1269/9736413b-Temporal_core_engagementweighted_k.txt
    note: "Conversation where the maintainer, mid-testing session with Unruh, reports exhausting both ZAI and NanoGPT usage for the first time and diagnoses why: Phylactery/entity-core content sat first in the prompt and changed on most messages, so the provider's prefix cache could not preserve it."
  - id: message-sanitize-mjs
    type: file
    path: message-sanitize.mjs
    note: "0.12.9-alpha (commit 69dbed9): injectDynamicAtDepth and resolveDynamicDepth moved here from server.js so both surfaces share one implementation."
  - id: discord-gateway-js
    type: file
    path: src/discord/discord-gateway.js
    note: "assembleTurnMessages (0.12.9-alpha) is the Discord-side counterpart to server.js's inline static-prepend-then-depth-inject steps."
  - id: claude-md
    type: file
    path: CLAUDE.md
    note: "'Cache-stable prompts' section, added 2026-12-05, generalizes this page's static/dynamic split into a repo-wide five-part request layout."
  - id: cache-stable-prompts-build-spec
    type: file
    path: docs/cache-stable-prompts-build-spec.md
    note: "Pass 1/2/3 build spec for closing the gaps the generalized rule exposed; §10 lists the points that needed the ward's sign-off before building."
  - id: lore-timers-js
    type: file
    path: src/tomes/lore-timers.js
    note: "Server-side, per-conversation sticky/cooldown tome-timer store, added in pass 1 after the browser's own timers were found never to expire."
---

# Prompt-Cache-Aware Context Ordering: Static Prefix, Dynamic Depth-Injection

**Status: decided, implemented.** `thalamus.enrich()` splits the context it injects into a
prompt into two parts with different cache lifetimes: a `static` block (base instructions plus
identity files — self, user, relationship, custom) that barely changes within a session, and a
`dynamic` block (RAG memory matches, the knowledge-graph excerpt, and `[Temporal Context]`) that
is re-derived on every turn [@thalamus-js] [@architecture-doc]. `server.js` prepends `static` to
the system message at index 0, where an upstream LLM provider's prefix cache can hit on it for
the lifetime of the session, and depth-injects `dynamic` as a separate `role: 'system'` message
`max(1, messages.length - depth)` positions from the end, so it never sits in front of the static
block and never invalidates the cache above it [@server-js]. This ordering exists because the
previous architecture concatenated identity and per-turn content into one prefix, which meant any
per-turn change silently defeated caching for the entire identity block on every single message.

## Context

The problem surfaced as a resource exhaustion, not a design review. While testing Unruh, the
maintainer ran out of usage on both of the two LLM providers in active use for the first time
ever [@engagement-conversation]. The diagnosis was that entity-core (now Phylactery) content sat
first in context and changed on most messages, so the prefix cache "can't preserve most of the
prompt" — instead of the LLM freshly ingesting roughly 20% of the prompt per turn, it was
re-ingesting roughly 80% [@engagement-conversation]. The fix proposed at the time was exactly what
shipped: keep identity and user files high in the prompt where they stay stable, and move the
memory retrievals that are expected to change into the conversation layer where their volatility
cannot contaminate the cached prefix above it [@engagement-conversation].

The commit that implemented this reconstructs the same diagnosis in its own words: "Old
architecture glued all of them into the system-message prefix, so every dynamic byte invalidated
the whole identity block. Now the static parts cache; only the dynamic slot churns" [@server-js].
It records a rough measured effect: "~90% reduction in re-billed prefix tokens per turn on long
sessions" [@server-js].

## Decision

`enrich()` returns `{ static, dynamic }` instead of one concatenated string
[@thalamus-js] [@architecture-doc]. `static` is `base_instructions.md` plus the identity files;
`dynamic` is the RAG memory matches, the knowledge-graph excerpt, and later additions that also
churn per turn ([CARE CHECK], recent ponderings, deferred intents, the surface-candidates block)
[@architecture-doc]. Empty strings on either side mean "skip that injection," so the split
degrades the same way the rest of Thalamus's peer-fanout does [@thalamus-js].

`server.js` applies the split in two steps, and the order matters: the static prepend runs first,
against the caller's original `messages` array, and the dynamic depth-injection is computed
*after* it, so the depth index counts the (possibly newly created) system message the static step
may have added [@server-js]. The dynamic block lands at `max(1, messages.length - depth)`, never
at index 0 — the `max(1, …)` clamp is what keeps a large configured depth or a short conversation
from ever pushing the dynamic block above the static prefix, which would silently reproduce the
original bug [@server-js]. The depth is a server setting (`thalamusDynamicDepth`, default 4, range
1–50) rather than a hardcoded constant, so a ward can tune how deep in the conversation dynamic
content surfaces without touching code [@architecture-doc].

## Consequences

The cache boundary is now a load-bearing architectural line, not an implementation detail: any
future content that changes per turn must go into `dynamic`, and anything added to `static` is
implicitly promising it will not change within a session. Getting this wrong reintroduces the
original failure mode invisibly — a single per-turn-varying string placed back into the static
block would quietly defeat caching for everything after it, with no error and no test failure
short of a token-cost regression. The Tomes system independently converges on the same rule: a
later change ("Tomes: keep non-constant entries out of the cacheable prefix") keeps non-constant
Tome entries out of the same cacheable region, and `server.js`'s own comment on that class of entry
notes they are placed at depth "not a system-message position — these keyword-triggered entries
would invalidate the prompt prefix cache if injected into it," citing this same rationale
[@server-js].

This is also why [Unruh](../architecture/unruh) and [Phylactery](../architecture/phylactery) are
fanned out and awaited together inside `enrich()` rather than injected independently by each
specialist: one call site owns the static/dynamic split, so no future specialist can bypass it by
writing its own content directly into the prompt.

### Incident: the two surfaces drifted, then the functions moved (0.12.9-alpha)

The "reintroduces the original failure mode invisibly" risk above was not hypothetical. A
2026-09-16 web-vs-Discord turn-trace audit — tracing one ward message end-to-end through both
surfaces and diffing the provider payloads — found that `discord-gateway.js` had never carried
this ordering rule at all: it appended `enriched.dynamic` as a system message *after* the whole
conversation, so it sat at the bottom of the prompt instead of riding just above the last few
turns where it is most salient, and it carried no ward-zone `[Now]` time anchor beyond one
server-zone clock line buried inside that bottom block [@discord-gateway-js]. `server.js` had the
correct order from the start; Discord's turn assembly had simply been written independently and
never made to match it.

The fix folded `injectDynamicAtDepth(messages, dynamicContent, depth)` and
`resolveDynamicDepth(settings)` out of `server.js` and into `message-sanitize.mjs` — the module
both surfaces already imported for `collapseToolTurns` — so there is exactly one implementation of
the depth-injection rule this page defines, not two that can independently drift
[@message-sanitize-mjs]. `server.js`'s `getThalamusDynamicDepth()` now delegates to the shared
resolver instead of inlining the clamp. A new pure `assembleTurnMessages({systemContent, convo,
dynamic, depth})` in `discord-gateway.js` is Discord's counterpart to `server.js`'s inline
prepend-then-inject steps: it builds the conversational tail, depth-injects the dynamic block via
the shared helper, and prepends the static system block [@discord-gateway-js]. A ward-zone `[Now]`
anchor (`buildTimeAnchorBlock`, vague-tier on gated rooms so it can't leak location) is appended
last and re-appended every tool round, matching how `server.js` keeps its own `[Now]` anchor at
maximum salience as tool traffic grows the tail [@discord-gateway-js]. The lesson this incident
adds to the one above: sharing the *rule* is not enough if each surface reimplements the
mechanism — the fix here is the same shared-function move the static/dynamic split itself already
relied on for `enrich()`, applied one layer further out to the ordering step that consumes it.

### The split generalized into a repo-wide rule, after a second cache regression (0.14.140–0.14.143)

The static/dynamic split above governs Thalamus's own context block. It does not, by itself,
stop some *other* piece of per-turn prompt assembly from being added later without ever being
checked against the cache — which is exactly what happened next. Measured with `/api/last-prompt`
on 2026-12-05, two consecutive Discord turns to the same room shared only 1–36% of the request
[@claude-md] [@cache-stable-prompts-build-spec]. Three features, each added independently and
each reasonable on its own terms, were the cause: keyword-activated Tome lore sat inside the
system message rather than at depth, a 30-message sliding window kept moving the start of
Discord's history every turn, and per-turn tool surfacing changed the tools block on nearly every
message [@claude-md]. None of the three had ever been weighed against the cache, because no rule
yet said to.

**CLAUDE.md's "Cache-stable prompts" section is the fix, and it generalizes this page's two-block
split into a five-part layout every surface must build in the same order** [@claude-md]:

1. **Tool list** — fixed for the session.
2. **System message** — identity, core prompts, always-on (constant) lore. Changes only when the
   ward or the Familiar edits it.
3. **Conversation history** — append-only; never trimmed or rewritten from the front.
4. **The per-turn section** — everything that can differ between two turns (time, recall,
   keyword-activated lore, presence, care framing, notices, tools that come and go), riding at
   `thalamusDynamicDepth` messages from the bottom, same clamp and same setting this page's
   dynamic block already used.
5. **The last few messages and the post-history prompt.**

The rule this generalizes to: *anything that can differ between two turns belongs in the per-turn
section; a conversation shrinks in one step (a new session or compaction), never by sliding*
[@claude-md]. The static/dynamic split this page describes was the first instance of that rule;
the 2026-12-05 regression is the record of what happens when a second feature reinvents the same
tradeoff without the rule to check it against.

**Pass 1 (0.14.143), shipped:** keyword and at-depth Tome lore moved out of the system message
into the per-turn section — only a `constant`, non-timed entry still rides in the system message
(see [Tomes and keyword lore](../architecture/tomes-and-lore)); Discord's presence and
availability blocks moved to the per-turn section; and the 30-message sliding window was removed
entirely, first for the ward's own DM (0.14.139) and then for shared Discord rooms (0.14.143) —
history now only grows, matching rule 3 above [@cache-stable-prompts-build-spec]. Removing the
window surfaced an unrelated, latent bug in the same code path: Tome sticky/cooldown timers were
kept in the browser's own page state (gone on reload, never shared with a Discord DM of the same
conversation) and the browser's copy restarted the timer on every turn, so a "sticky" entry never
actually expired; Discord carried no timer mechanism at all. `lore-timers.js` replaced both with
one server-side store keyed by conversation id [@lore-timers-js].

**Pass 2 (0.14.147), shipped:** tool surfacing (part 1) still varied per turn because the full
tool registry is too long for some providers; pass 2 fixes the provider-facing `tools` array for
the whole session and moves the *conditional* tool set into the per-turn section instead, called
through one fixed dispatcher tool (`use_tool`), after a live test showed that a tool described
only in prompt text gets bent onto the wrong declared tool by a provider's constrained decoding
[@cache-stable-prompts-build-spec]. See [Tools at depth](../architecture/tool-surfacing) for the
mechanism (`planTurnTools`, the fixed/depth split, `use_tool`) and the 0.14.152 follow-up fix,
after the same name-bending showed up again for a tool `request_tools` had pulled in mid-turn —
harmlessly once (`list_care_facts` read back as `list_tomes`) and harmfully once
(`schedule_push_to_google` wrote three entries into the ward's real calendar that were meant for
`schedule_edit`), which produced [A tool that reaches outside the app never rides the fixed tool
list](external-effect-tools-never-fixed).

**Pass 3 (0.14.148–0.14.149), shipped:** a server-side handoff note on every session end, an
optional ward-issued `!new` on Discord, and a rollover announcement in the Familiar's own voice,
so a conversation that must shrink still does so in one deliberate step rather than by trimming
[@cache-stable-prompts-build-spec].

See [Limits on what the Familiar sees need the ward's sign-off](context-limits-need-ward-sign-off)
for the standing rule this regression also produced: the removed 30-message window had never
been signed off as a ward decision in the first place, and the points named for explicit
sign-off at the time (group-room token growth, the Tome slot picker's new meaning, the image
budget) were each decided individually rather than shipped as an engineering default
[@cache-stable-prompts-build-spec].

## Related

- [Limits on what the Familiar sees need the ward's sign-off](context-limits-need-ward-sign-off) —
  the standing rule this page's second regression produced, and the precedent (the removed
  30-message Discord window) that motivated it.
- [Tomes and keyword lore](../architecture/tomes-and-lore) — where pass 1's lore-placement change
  and the `lore-timers.js` fix are described in full, alongside the rest of the Tome activation
  engine.
- [Architecture](../architecture) — where Thalamus's `enrich()` and the `{ static, dynamic }`
  return shape are introduced at the system level.
- [Unruh](../architecture/unruh) — one of the two specialists whose output is split across the
  static/dynamic boundary this decision defines.
- [Phylactery](../architecture/phylactery) — the other specialist, and the source of the identity
  files that make up the static block.
- [Exact values are code's job](exact-values-in-code) — a different instance of the same broader
  pattern of keeping a specific, narrow contract rather than trusting ad hoc placement.
- [liveTurn is scoped to the ward's own turns](live-turn-scoped-to-ward) — a companion
  0.12.10-alpha fix from the same web-vs-Discord audit, addressing *which* dynamic content and
  side effects render rather than where the dynamic block lands in the prompt.
