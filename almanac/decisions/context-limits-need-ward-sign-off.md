---
title: "Limits on What the Familiar Sees Need the Ward's Sign-Off"
topics: [decisions, architecture]
sources:
  - id: claude-md
    type: file
    path: CLAUDE.md
  - id: cache-stable-prompts-build-spec
    type: file
    path: docs/cache-stable-prompts-build-spec.md
---

# Limits on What the Familiar Sees Need the Ward's Sign-Off

**Status: decided, applied retroactively to one incident, and applied going forward.** A cap,
trim, or window on what the Familiar sees — how much conversation history rides in a prompt, how
big an injected block is allowed to grow, how far back a search reaches — is a decision for the
ward to make deliberately, not a default an engineer picks while building something else. The
rule exists because exactly that kind of default caused real harm before anyone weighed it
against anything: Discord's 30-message sliding history window.

## Context

`HISTORY_LIMIT` capped every Discord room's prompt history at the most recent 30 messages, sliding
the window forward one message at a time as a conversation grew. Nobody had ever asked the ward
whether 30 messages was the right amount, or whether a sliding cap was the right shape at all — it
was added as an ordinary engineering default, the kind of number an implementation reaches for
without treating it as a product decision [@cache-stable-prompts-build-spec].

The cap caused two separate harms, discovered at different times. First, and most visibly, it hid
context: anything said more than 30 messages ago in a busy Discord room was simply gone from what
the Familiar could see on its next reply, with no signal to the ward that this had happened. Second,
and found later during the 2026-12-05 cache-stability investigation (see [Prompt-cache-aware context
ordering](prompt-cache-aware-context-ordering)), the *sliding* part of the cap broke the LLM
provider's prompt cache on every single turn — because the window's start moved forward with every
new message, no two consecutive requests to the same room shared the same history prefix, so the
provider could never serve a cached hit on it [@claude-md]. A default nobody had signed off on was
quietly costing both context and money, for years, before either cost was traced back to it.

The cap was removed entirely: first for the ward's own Discord DM (0.14.139), then for shared
group rooms (0.14.143) [@claude-md]. History is now append-only on every surface — it only grows,
and a conversation that must shrink does so in one deliberate step (a new session, or a future
compaction/handoff pass), never by sliding a window forward turn by turn [@claude-md].

## Decision

Any future cap, trim, truncation, or windowing rule that changes what the Familiar can see — of
its own conversation history, of an injected context block, of search results, of anything else
that function the same way the removed history window did — is called out explicitly for the
ward's sign-off before it is built, the same way a safety-critical prompt change already requires
sign-off. `docs/cache-stable-prompts-build-spec.md` §10 is the concrete precedent for how this
plays out in practice: before building pass 1–3 of the cache-stability work, the spec listed four
points by name — group rooms carrying unbounded history until a long quiet period or a manual
reset, a changed meaning for a Tome entry's slot setting, the noticing loop's toolset, and a live
image budget that silently turns an older shared picture into a text stand-in — and asked the
ward to decide each one rather than shipping a default [@cache-stable-prompts-build-spec].

The underlying question to ask before adding any such limit: is this cap serving the Familiar and
the ward, or is it serving the convenience of whoever is building the feature? A limit that exists
only because it was easier to write than the unbounded version is the failure mode this decision
targets.

## Consequences

- A cap discovered to have shipped without sign-off is treated as a bug to fix, not a tuning
  parameter to adjust — exactly how `HISTORY_LIMIT` was treated once it was found.
- Removing a cap can have its own cost (unbounded history means some Discord rooms can carry
  "hundreds of thousands of tokens" per reply [@cache-stable-prompts-build-spec]), so sign-off cuts
  both ways: it is not a rule that limits must always be removed, only that they must always be a
  named, deliberate choice rather than an unexamined default.
- Future prompt-assembly work inherits a concrete checklist from this incident: before adding
  anything that caps, trims, or windows what rides in a request, check whether it also breaks the
  cache-stable layout [Prompt-cache-aware context ordering](prompt-cache-aware-context-ordering)
  requires, and bring both the size decision and the cache-shape decision to the ward together
  rather than finding the second cost later, the way this one was found.

## Related

- [Prompt-cache-aware context ordering](prompt-cache-aware-context-ordering) — the decision this
  page's precedent incident is a late chapter of: the removed Discord history window broke the
  provider's prompt cache as well as hiding context, and that page's "generalized rule" section
  records the regression in full.
- [Plain facts about limits, never a verdict](plain-facts-about-limits) — a related but distinct
  decision about limits: that page governs the *voice* used when the Familiar is told about a
  limit or gap; this page governs *who decides* whether a limit on the Familiar's own context
  gets to exist in the first place.
- [Architecture](../architecture) — the system-level map these context-assembly decisions
  constrain.
