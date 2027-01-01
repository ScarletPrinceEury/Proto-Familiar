---
title: Decisions
topics: [decisions]
sources: []
---

# Decisions

This folder records the architecturally meaningful choices behind Proto-Familiar — not what the
code currently does (the [Architecture](../architecture) pages cover that), but why it is shaped
this way, what alternatives were rejected, and what a future change has to respect or
deliberately reverse. Each page states a status: **decided and shipped**, **decided but not yet
implemented**, or **proposed**. A "proposed" or "not yet implemented" status is not stale — it is
the page's honest record of how far the decision has actually traveled from conversation into
code. None of the decisions below have been reversed outright; where later work amended one in
place instead ([Slice provenance is captured at the read](slice-provenance-captured-at-read) and
[liveTurn is scoped to the ward's own turns](live-turn-scoped-to-ward) both do this), the page
keeps an inline "Update (version):" note rather than a separate superseded page, because the
original decision still holds and only its scope narrowed.

Thirty-nine decisions live here. Grouped by the question each one answers:

## Naming and module identity

Three modules in [Architecture](../architecture) are named after brain structures on purpose, and
the naming conversations doubled as design conversations about what each module is and is not
allowed to do:

- [Naming Thalamus: mediator, not generator](thalamus-naming) — why the inward-facing context
  module is named after the brain's relay structure, not a generic "context builder."
- [Naming Cerebellum: executes, does not decide](cerebellum-naming) — the motor-structure name
  for the outward-facing action module, and the executes/decides boundary it encodes.
- [Eury as the agent's identity](eury-as-agent-identity) — how the project's reference identity
  became the concrete default other design decisions are checked against.

## Safety and proactivity

The safety cluster records both the incidents that shaped Proto-Familiar's approach to crisis
intervention, and the structural defenses built to prevent those failure modes from
reoccurring.

- [Self-originated interest and the `me` register](self-originated-interest-and-me-register) —
  why the Familiar's individuality read as generic assistant-friendliness: the interest layer
  mirrored the human's chat topics and the Familiar's own standing views were filed under the
  human; a ponder can now plant its own curiosity (`drawn_to`) and self-facts route to `me`.
- [Proactivity over caution](proactivity-over-caution) — the incident where caution-biased
  language in a safety prompt reproduced dangerous passivity at the worst possible moment,
  producing a standing rule against "bias toward staying quiet" in every prompt that decides
  whether the Familiar acts.
- [Trust tiers gate reads, not writes](trust-tiers-gate-reads-not-writes) — why Village's
  category/grant system only ever controls what a session can be told, never what it can write
  into memory, and how that differs from `injection-guard.js`.
- [Slice provenance is captured at the read, never reconstructed on recall](slice-provenance-captured-at-read)
  — the incident where a warm reach-out reasoned from a villager's words as if they were the
  ward's own, and the fix that stamps every deliberation slice with who was actually in the
  room at the moment it is read.
- [Voluntary and autonomic lanes in Cerebellum](cerebellum-consent-lanes) — a proposed,
  not-yet-built consent distinction for any future feature that continuously renders
  Familiar-side state outward.
- [Single-user before platform](single-user-before-platform) — the founding scoping decision that
  bounds Village and every multi-channel surface to one ward's own support network rather than a
  general multi-user platform.
- [A room's audience that can't be resolved falls back toward strangers](audience-resolution-fails-to-strangers)
  — the 0.14.124 fix for a web chat room whose Village registry read fails during audience
  resolution: the general rule that such a failure must land on the narrowest known gate, never
  on the ward's own unscoped room.
- [Browser milestone: guardrails in code, not prompts](browser-guardrails-in-code) — settled
  decisions for letting the Familiar click and fill on the web: an in-process SSRF proxy,
  treating page content as a Village Stranger, and gating credentials, dialogs, and handoff in
  code rather than by prompt. Pass 1 through Pass 4 (0.11.0 through 0.11.7) are shipped,
  including the credential/payment gates and the consent-vault handoff flow — see
  [Browser](../architecture/browser) for the built subsystem.
- [First contact with anyone but the ward follows their relationship stance](first-contact-follows-relationship-stance)
  — the 0.14.172 rule that one shared function, not two independent outbound paths, decides
  whether and how the Familiar may write to a villager first: a DM for a warm relation, a shared
  active room for a neutral one, nothing at all otherwise.
- [CDP mode: driving the ward's own Chrome](browser-cdp-mode) — the browser milestone's §9
  Horizon #2 alternate engine backing: designed in full, deliberately parked while the owned
  SSRF-proxy floor it cannot rely on proved itself elsewhere, then shipped to spec at
  0.11.31-alpha behind a forced single-domain allowlist and two human gates nothing can fake —
  still pending the live desktop shakeout that would verify the actual attach-and-drive.

## The Initiative build spec: wait-streak and contact rhythm

A connected sequence of passes that gave the Familiar a self-observed sense of its own waiting
and of what is normal for its bond with the ward:

- [Wait-streak experiment](wait-streak-experiment) — Pass 0/1: removing pre-resolved "nothing is
  wrong" axioms from the warm reach-out prompt, and the neutral wait counter that replaced them.
- [Contact-rhythm baselines](contact-rhythm-baselines) — Pass 2: computed median/p90/longest
  contact-gap statistics per weekday-class, so a silence can be read against what is actually
  ordinary for this bond.

## Memory, Tomes, and memorization

- [Session memorization: durable server-side queue](session-memorization-queue) — why session
  memorization was rebuilt from a fire-and-forget client call into a durable, resumable
  server-side queue.
- [Archive before destructive autonomous writes](archive-before-destructive-autonomous-writes) —
  the pondering-consolidation data-loss incident (a fold hard-deleted months of real ponderings
  with no backup) and the archive-before-delete-plus-restore shape any future feature that deletes
  or overwrites the Familiar's own content must follow before it can default on.
- [Tome multi-writer merge policy](tome-multi-writer-merge-policy) — a proposed, not-yet-built
  reconciliation policy for a Tome receiving writes from more than one source.
- [Per-feature model routing](per-feature-model-routing) — letting the ward bind each background
  LLM job to its own saved connection instead of one shared provider.
- [Attribution confidence: degrade the attribution, not the fact](attribution-confidence-degrades-not-drops)
  — why a memory whose subject is unclear is downweighted in recall rather than dropped or
  guessed at, and the three-layer stack (extraction, Phylactery recall, a noticing re-resolution
  sweep) that implements it.
- [Care facts move out of identity into high-care standing facts](care-facts-out-of-identity) —
  identity rides every turn and every room with basic identity access, so care details (meds,
  allergies, triggers, who to call) pinned there leaked past the ward into group chats; the fix
  gives identity a token budget, moves care lines into standing facts the Familiar can flag
  itself, and builds the first tools that can actually remove a line from identity rather than
  only append to it.
- [Identity cleanup only proposes; the Familiar decides](identity-cleanup-propose-only) — the
  incident where an autonomous identity-budget rewrite condensed away unfiled prose, and the
  fix that removed the audit's own write entirely (propose-only, human-applied) alongside an
  automated canary-stamp check for exact passages that must survive an edit unchanged.

## Vision and multimodal input

- [Message attachments ride beside content, not inside it](message-attachments-format) — why
  `message.content` stays a plain string forever and images are stored as a separate
  `attachments` field, so every existing consumer of message data keeps working unchanged.
- [Vision capability defaults to BLIND; prove capability via allowlist](vision-capability-defaults)
  — the trust-break incident that produced a conservative default: an unknown connection is
  treated as unable to see images until an allowlist match, a ward override, or a cached success
  proves otherwise.

## Voice and shared hardware budgets

- [ONNX Runtime: shared budget, not shared process](onnx-runtime-shared-budget) — why the
  voice milestone's speech models and Phylactery's embedder stay in separate processes on
  the project's low-end reference hardware, sharing static thread caps rather than one ONNX
  Runtime instance.

## Extending Proto-Familiar: a plugin surface

- [Plugin surface ("Grimoire"): Psycheros-compatible, walled off from the safety paths](plugin-surface-safety-wall)
  — the decision to make Familiar source-compatible with Psycheros plugins via a tiered Node/Deno
  loader, and the one hard divergence: plugin-contributed context is excluded from crisis, threat,
  and triage scoring by construction. Design approved and build spec written; no code shipped yet.

## Operating rules applied across components

- [Deliberations delivered as system messages](deliberations-as-system-messages) — why every
  autonomous loop's inner-voice deliberation (triage, pondering, warm reach-out, voice-call
  greeting, and the job-brief group: memorization, content-regate, tome-graduation, media
  retention, page-watch, research-plan) rides to the LLM as a `system` message rather than a
  `user` turn, and the two-axis rule (cognition vs. spoken output) that keeps this distinct from
  role-faithful transcript replay.
- [Exact values are code's job](exact-values-in-code) — the rule that any machine-correct value
  (a timestamp, a UID, an RRULE) is computed by code and only ever referenced by the model, never
  produced by it.
- [Elapsed-time macros read stored history, not `Date.now()`](time-macros) — the concrete
  instance of that rule for `{{elapsedTime}}` and `{{timeSinceLastSession}}`.
- [Location privacy](location-privacy) — why geographic locations stay local and never reach
  the model, even through qualitative weather sense.
- [Prompt-cache-aware context ordering](prompt-cache-aware-context-ordering) — the static-prefix
  / dynamic-depth-injection split in `thalamus.enrich()`, and the usage-exhaustion incident that
  motivated it. Also records a 0.12.9-alpha incident where Discord had reimplemented the ordering
  independently and drifted, fixed by moving the shared logic into `message-sanitize.mjs`; and a
  second, 2026-12-05 regression where the same tradeoff was reinvented ad hoc elsewhere in the
  prompt, generalizing the split into a repo-wide five-part request layout (CLAUDE.md's
  "Cache-stable prompts" rule).
- [Limits on what the Familiar sees need the ward's sign-off](context-limits-need-ward-sign-off) —
  the removed 30-message Discord history window as the precedent: a cap on context was shipped as
  an ordinary engineering default, never weighed against anything, and it both hid context and
  broke the provider's prompt cache every turn.
- [liveTurn is scoped to the ward's own turns](live-turn-scoped-to-ward) — the companion
  0.12.10-alpha fix: Discord's turns were shallower than web's in the same unified session because
  `liveTurn` was hardcoded `false`; passing `decision.isWard` restores parity, and the page records
  the still-latent conflation (ward-state writes vs. ward-private content) a future permission
  change would need to split.
- [Local process over VM/Docker sandboxing](local-process-over-vm-sandboxing) — why every
  autonomous loop runs inside one continuously-running Node process instead of a sandboxed or
  lazily-woken alternative.
- [Domain folder layout](domain-folder-layout) — why domain-specific modules moved from a flat
  repository root into `src/<domain>/` folders one domain at a time, and which cross-cutting
  files were deliberately left at the root.
- [Runtime state must not write git-tracked files](runtime-state-not-git-tracked) — why
  application-discovered or ward-generated state always lands in a git-ignored overlay file,
  merged with the shipped file at load time, instead of writing into a file the repo also
  commits.
- [A tool that reaches outside the app never rides the fixed tool list](external-effect-tools-never-fixed)
  — why settings-gated stability is not the test for [tools at depth](../architecture/tool-surfacing)'s
  always-present tool list, after a provider's name-bending put real entries into the ward's
  Google Calendar; the two-step confirm-and-undo gate that backs the placement rule up.
- [Tool usage audits follow the cue, not the tally](tool-usage-audits-follow-the-cue) — the
  0.14.199 audit that found several "never used" capabilities were actually blocked between the
  store and the prompt (a window limit that also capped links, a tool nothing ever pointed at, a file
  path broken by a move), and the rule that a usage count alone never justifies cutting a tool.

## How the decisions connect

Several of these decisions form coherent sub-stories:

**The armature counters** — Why the Familiar cannot just be asked to be different, and what
actually works: [Armature](../concepts/armature) concept → [Proactivity over caution](proactivity-over-caution)
incident → [Wait-streak experiment](wait-streak-experiment) non-crisis application →
[Devoted companion](../concepts/devoted-companion) relational schema.

**The safety cluster** — How to detect crisis and escalate without being either dangerously
passive or intrusive: [Structural authorization](../concepts/structural-authorization) concept
→ [Proactivity over caution](proactivity-over-caution) → [Trust tiers gate reads, not
writes](trust-tiers-gate-reads-not-writes) → [Injection guard](../architecture/injection-guard-gap) wiring
history → [Plugin surface safety wall](plugin-surface-safety-wall), the same discipline applied in
advance to a not-yet-built extension surface.

**The entity stance** — Why the Familiar is not a tool the user operates, but an entity the
code helps serve: [Entity-as-subject](../concepts/entity-as-subject) concept → [Eury as the
agent's identity](eury-as-agent-identity) → [Single-user before platform](single-user-before-platform) scoping
→ [Multi-embodiment](../concepts/multi-embodiment) → [Deliberations delivered as system
messages](deliberations-as-system-messages), the same stance enforced at the LLM message-role
level.

See [Architecture](../architecture) for the system these decisions constrain, and
[Concepts](../concepts) for the design stances several of them are built to serve.
