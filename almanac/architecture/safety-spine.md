---
title: Safety Spine
topics: [architecture, safety]
sources:
  - id: claude-md
    type: file
    path: CLAUDE.md
  - id: architecture-doc
    type: file
    path: docs/architecture.md
  - id: unruh-design
    type: file
    path: docs/unruh-design.md
  - id: crisis-signals
    type: file
    path: src/safety/crisis-signals.js
  - id: threat-tracker
    type: file
    path: src/safety/threat-tracker.js
  - id: cerebellum
    type: file
    path: cerebellum.js
  - id: vision-js
    type: file
    path: src/vision/vision.js
  - id: engagement-conversation
    type: conversation
    path: /root/.claude/uploads/9d416675-4103-58c0-a09c-13cae19d1269/9736413b-Temporal_core_engagementweighted_k.txt
    note: "Tester-feedback report relayed mid-conversation, during early Unruh testing."
  - id: fable-review-conversation
    type: conversation
    path: /root/.claude/uploads/9d416675-4103-58c0-a09c-13cae19d1269/2acdb806-Welcome_to_Claude.txt
    note: "Review conversation in which the enqueue-time-vs-confirmed-delivery question for the acknowledgement clock was first raised and answered; the answer below already reflects the outcome."
  - id: village-support-conversation
    type: conversation
    path: /root/.claude/uploads/9d416675-4103-58c0-a09c-13cae19d1269/dbfa7a64-Village_Support_implementation_comp.txt
    note: "Follow-up conversation after Village Support shipped, in which the maintainer named a false-positive concern about threat/triage."
  - id: future-features
    type: file
    path: docs/future-features.md
  - id: voice-audio-tags
    type: file
    path: src/voice/voice-audio-tags.js
  - id: voice-tagging
    type: file
    path: src/voice/voice-tagging.js
  - id: providers-js
    type: file
    path: providers.js
  - id: crisis-classifier
    type: file
    path: src/safety/crisis-classifier.js
  - id: crisis-classifier-spec
    type: file
    path: docs/crisis-classifier-build-spec.md
  - id: text-normalize-js
    type: file
    path: src/util/text-normalize.js
  - id: unreachable-js
    type: file
    path: src/safety/unreachable.js
  - id: crisis-lines-js
    type: file
    path: src/safety/crisis-lines.js
  - id: connection-chain-js
    type: file
    path: src/util/connection-chain.js
  - id: crisis-contacts-js
    type: file
    path: src/safety/crisis-contacts.js
---

# Safety Spine

The safety spine is the chain of modules that notices when the bonded human may be in
distress, tracks how serious that looks over time, and — only when an LLM judgment decides
it is warranted — escalates to a real trusted contact. It runs on every chat turn
(`scoreThreatMessage()` in `crisis-classifier.js` combines the `crisis-signals.js` regex floor
with an ML second opinion — see below) and as a background loop (`silence-triage-loop.js`
checks in during silence), and its behavioral rules are treated as the highest-stakes code in
the repository: CLAUDE.md requires explicit human sign-off before shipping any behavioral
change (not a relocation, comment, or rename) to `crisis-signals.js`, `crisis-classifier.js`,
`threat-tracker.js`, `silence-triage-loop.js`, the triage/delivery/escalation logic in
`cerebellum.js`, or the `[CARE CHECK]` assembly in `thalamus.js` [@claude-md].

## Detection: crisis-signals.js and image-derived threat

`crisis-signals.js` is an auditable, pattern-based detector, not an LLM classifier — it
returns `{ level, signals[] }` for a message across five tiers (severe / high / moderate /
mild / safety) drawn from roughly thirteen signal categories, with damping for negation,
hypothetical framing, quoted others' speech, and hyperbole [@architecture-doc] [@crisis-signals].
Each signal carries a tier and a weight (for example `suicidal_direct` and `crisis_plan` are
`severe` at weight 8, `sadness` is `mild` at weight 1, and the `safety` tier carries negative
weight so reassurance language pulls the score back down) [@crisis-signals]. Being
pattern-based rather than model-judged is a deliberate application of the
"pure-code tagging beats LLM classification" rule: the label is crisp, so code assigns it;
the LLM is reserved for interpreting the pattern once assembled, not for tagging each message
[@claude-md]. The patterns are tuned for high precision specifically on the SEVERE tier — the
regression suite CLAUDE.md points to watches phrases like "cut me off" or "I want to die from
embarrassment," which read as crisis language on a naive scan but are not [@architecture-doc].

### Normalizing spelling before the floor scores it

The regex floor matches against the literal text, so a severe statement typed with a curly
apostrophe or a slang contraction could slip past every pattern entirely: "I don't want to be
here anymore" scored severe, but "I don't want to be here anymore" typed with a curly apostrophe,
or "I don't wanna be here anymore," scored 0 — the ML head does not cover this gap either, since
it is a second opinion layered on top of the floor, not a replacement for it. This was treated as
a safety-floor miss and fixed without a softer alternative considered, because the floor's whole
job is to catch the phrasing its patterns expect, and a spelling variant of an already-covered
phrase defeating it is exactly the failure the floor exists to prevent.

`normalizeForMatch()` in `src/util/text-normalize.js` is a shared matching-only normalizer:
curly/prime apostrophes and quotes become straight ASCII, `wanna`/`gonna`/`gotta` expand to their
full form, common un-apostrophed contractions (`dont`, `cant`, `wont`, `didnt`, `im`, `ive`,
`isnt`, `doesnt`) regain their apostrophe on a whole-word match only, and runs of whitespace
collapse [@text-normalize-js]. `scoreMessage()` in `crisis-signals.js` runs this normalizer on a
**copy** of the message before matching; the stored and displayed message is never touched, and
the patterns themselves are unchanged [@text-normalize-js] [@crisis-signals]. This makes the
change raise-only by construction: normalizing the matched copy can only make a pattern that
already exists match text it previously missed, never remove a match that already fired.

`normalizeForMatch` is deliberately a separate module from `normalizeForMl`, the ML head's
byte-for-byte mirror of its Python trainer (see below) — that mirror must never change, while the
matching normalizer is free to grow as new spelling gaps surface [@text-normalize-js]. The ML
input itself is not normalized by this change. `normalizeForMatch` is written as a general
matching utility, not a crisis-signals-only helper, so the Tome keyword matcher and the shipped
condition-tome rewrite can reuse the same normalization instead of each growing their own partial
copy.

### A second opinion: crisis-classifier.js and scoreThreatMessage

Because `crisis-signals.js` is a hand-written phrase lexicon, it has a structural
**recall** gap — it only catches distress phrased the way its patterns expect — and, at
the same time, a **precision** problem: it over-fired on mundane frustration, and a
false distress hit softened the Familiar's firm-caretaker register on small tasks it
should stay authoritative about (the reported case was "I can't figure out this bug,
nothing works" measurably denting the Familiar's tone) [@crisis-classifier-spec]. A
ward-approved ML classifier now supplies a second, raise-biased signal to close the
recall gap without weakening the regex floor, and the same combination fixes the
precision problem as a side effect (0.12.0-alpha) [@crisis-classifier].

`scoreThreatMessage(message, { settings })` in `crisis-classifier.js` is the one live
seam every threat-scoring site now routes through: web chat (`server.js`), the
diagnostics tracer, Discord ward messages (`discord-gateway.js`), and both voice paths
(`voice-call-server.js`, `voice-discord-server.js`) [@crisis-classifier]. It is a
drop-in for the regex-only `scoreMessage()` — same `{level, signals}` return shape —
plus ML detail (`ml`, `posture`, `adjustments`) for callers that want it
[@crisis-classifier]. `vision.js` deliberately does not route through it: it scores
image *descriptions*, not the kind of text the classifier was trained on, so it keeps
scoring those with the plain regex `scoreMessage()` [@crisis-classifier].

Runtime inference is pure JS reading a git-ignored artifact
(`models/crisis-classifier.json`, produced offline by
`scripts/train-crisis-classifier.py`): normalize → tokenize → TF-IDF → a logistic-regression
dot product → sigmoid, mirroring the Python trainer byte-for-byte so the two never
silently diverge [@crisis-classifier]. The shipped model measured recall .93 / precision
.94 at a calibrated threshold of 0.714, with an innocuous-frustration false-positive rate
of 0.3% on GoEmotions [@crisis-classifier-spec].

`combineThreat(regex, ml)` (pure) folds the ML read in under tier-asymmetric rules, not
a flat blend:

- **Raise-only for severe/high** — the classifier can add concern but never eases a
  regex-detected severe or high read.
- **Classifier-alone caps at HIGH, never SEVERE** — only a regex severe signal (or
  `flagDistress`) can push the combined level into the severe tier; a lone ML read is
  bounded below it by construction (`CLASSIFIER_MAX`) [@crisis-classifier].
- **MILD/MODERATE are softenable only on a confident not-distress read** — this is the
  precision fix: a message scoring at or below `SOFTEN_P` (0.25) eases a mild/moderate
  regex hit toward `SOFTEN_FACTOR` (0.30) of its original level, but never touches
  severe or high. "I can't figure out this bug, nothing works" scores 0.116 and is
  eased rather than left to soften the Familiar's register [@crisis-classifier].
- A **normalization** head (pending, see below) only ever raises the level and arms a
  `posture.normalization` pushback flag; it never softens anything.

The RAISE threshold is read from the artifact's own calibrated `distress.threshold`
(0.714 on the shipped model), not a constant guessed in JS — the same
[Exact values are code's job](../decisions/exact-values-in-code) discipline applied to
safety tuning: the trainer calibrates the number on held-out data, and the runtime
repeats it rather than re-deriving or hardcoding it. `CLASSIFIER_TUNING.RAISE_P` (0.60)
exists only as the fallback for an artifact that omits a threshold [@crisis-classifier].

Graceful degradation is absolute and **one-directional**: a disabled, absent, unparseable,
or version-mismatched artifact — or any thrown inference — yields no ML signal at all, and
`scoreThreatMessage` falls back to the bare regex result. Because the combination is
raise-only for severe/high, "no classifier" degrades toward the *more* sensitive prior
behavior, never a softer one [@crisis-classifier]. The artifact is git-ignored and
machine-built per install, so CI runs without it and exercises exactly this fallback path
on every run [@crisis-classifier].

The classifier has its own off-switches, layered under the existing ones:
`PROTO_FAMILIAR_CRISIS_CLASSIFIER_DISABLED=1` and settings `crisisClassifierEnabled:
false` disable the distress head; `PROTO_FAMILIAR_CRISIS_NORMALIZATION_DISABLED=1` and
`crisisNormalizationEnabled: false` disable only the normalization head; both also stand
down under the pre-existing `PROTO_FAMILIAR_THREAT_DISABLED=1` [@crisis-classifier].
Neither switch has a casual in-app toggle the way vision-threat and voice-threat do — an
open design question the ward has not yet settled.

A **normalization / pro-suicide-register head** — a distinct signal for the register
where someone treats suicide as settled or acceptable rather than as active ideation — is
built into the `combineThreat` plumbing (`posture.normalization`) but not yet trained: it
awaits the ward's access to a gated dataset of that register, and is scoped for detection
only, so the Familiar can flag the attitude as a warning sign and steer toward help, never
treat it as endorsement [@crisis-classifier-spec]. It is expected to fold in as an
additive 0.12.x follow-up rather than a scorer rewrite, since the posture plumbing already
exists [@crisis-classifier].

A test-discipline lesson came out of wiring this up: see
[Engineering conventions](../reference/engineering-conventions), "A test whose outcome
depends on an absent file is not a real test."

**Image-derived threat signals** (0.9.2-alpha, PR #219): The ward authorized shared images to raise threat tier through `scoreImageDescriptionThreat()` in `vision.js` [@vision-js]. The function scores the image's cached description (never raw model prose) using the same `scoreMessage()` that scores typed text, then feeds the resulting delta through the existing `recordThreat()` with `source:'vision'`. Three design constraints are ward-signed: (1) *full weighting* — an image-derived signal counts the same as a typed distress signal (no damping), (2) *raise-only* — images can only increase threat, never lower it, and (3) *ward-images-only* — only images tagged `audienceTag === 'ward-private'` move the ward's safety state, enforcing the no-covert-safety-move discipline so a villager's shared bytes never alter the ward's threat tracking [@vision-js]. The feature fires fire-and-forget on the ward's own live turn when `visionThreatScoringOn` is true (default enabled, gated by `PROTO_FAMILIAR_VISION_THREAT_DISABLED=1` and `PROTO_FAMILIAR_THREAT_DISABLED=1`) [@vision-js]. This `audienceTag` gate is the named precedent the unbuilt browser milestone cites for treating page content as unable to move safety state — see [Browser milestone: guardrails in code, not prompts](../decisions/browser-guardrails-in-code).

## Tracking: threat-tracker.js

`threat-tracker.js` holds threat level as a persistent, decaying scalar at
`tomes/.threat-state.json`, with a 3-day half-life, a raw weight capped at `MAX_RAW_WEIGHT`
(10.0), a floor of 0, and a FIFO audit history capped at the last 50 events
[@architecture-doc] [@threat-tracker]. Threat level is explicitly not a
trigger by itself — Unruh's design document frames it as a parameter that changes how soon
and how often triage checks in, never the decision to act [@unruh-design]. This is why a
false-positive detection is recoverable: an incorrectly elevated threat level means the
Familiar checks in a little sooner than necessary, which is judged tolerable, while the
actual reach-out-or-wait call always still goes through an LLM reading full context
[@unruh-design]. `PROTO_FAMILIAR_THREAT_DISABLED=1` silences *recording*, but `resetThreat()`
always works regardless of that switch [@architecture-doc].

## Deciding: silence-triage-loop.js

Every 5 minutes, for any tier at or above moderate, the LLM is **always** consulted — the
design deliberately removed any hardcoded silence floor so the model judges with full
context rather than a code gate pre-filtering when it gets asked [@claude-md]. Calm and mild
tiers never trigger a check. Re-check cool-downs apply only as defaults when the LLM's own
decision omits a `nextCheckInMs`: severe 15 minutes, high 30 minutes, moderate 60 minutes
[@claude-md]. The triage prompt carries the threat tier, the Familiar's own identity, recent
messages, elapsed silence, and trusted contacts, and is explicitly framed as "what would a
caring friend do here," not as a request for reasons to wait — see
[Proactivity over caution](../decisions/proactivity-over-caution) for the incident that
shaped this framing.

## Escalating: cerebellum.js

When triage decides to involve a trusted contact, the human is contacted first and the
trusted-contact delivery only fires if the acknowledgement deadline passes with no response —
`CONTACT_ESCALATION_DELAY_MS` sets that window per tier: 30 minutes for severe, 2 hours for
high, 6 hours for moderate [@cerebellum] [@unruh-design]. The acknowledgement clock starts
at the first *confirmed* push delivery of the check-in, not at enqueue time, because the
human can only veto an escalation they could plausibly have seen; it falls back to the
enqueue time when no push channel is configured, the push failed, or no delivery record
lands within the dispatch grace period, so a dead notification channel can never block
escalation indefinitely [@architecture-doc]. `contactDeadlineFor()` and
`CONTACT_ESCALATION_DELAY_MS` are named explicitly among the files requiring human sign-off
for behavioral changes [@claude-md]. Confirmed-delivery-over-enqueue-time was the answer settled
on when this exact tradeoff was raised in review [@fable-review-conversation].

**Trusted contacts can be picked from the Village, not just configured as a webhook
(0.14.185, ward-signed).** `settings.trustedContacts` now accepts an entry that names a
`villagerId` instead of only a webhook URL; a person picked this way receives the escalation as
a Discord DM from the Familiar's own bot, kept afterward in the Familiar's ordinary conversation
with them, with no webhook needed at all [@crisis-contacts-js]. Webhook-configured contacts keep
working exactly as before — the two entry shapes coexist on the same list, and when a contact
exists twice (an old webhook entry plus a Village pick for the same person), the Village pick is
used [@crisis-contacts-js]. A villager's own audience/category circle has no bearing on this list
whatsoever: being in a Village circle, even the "Emergency Contacts" one, adds nobody to
`trustedContacts` by itself — that circle only narrows which names the ward sees first in the
picker UI, it is never itself a grant of trusted-contact status [@crisis-contacts-js]. This is the
same read/write asymmetry [Trust tiers gate reads, not writes](../decisions/trust-tiers-gate-reads-not-writes)
describes for Village categories generally, applied to the one list in the codebase where a
category boundary could otherwise have been mistaken for a safety-critical grant.

A contact is found by the exact name stored on the trusted-contact entry first; only when nobody
on the list answers to that exact name do the person's other Village names (nicknames, linked
account handles) count, through the same shared lookup described in [Village name
resolution](village-name-resolution) [@crisis-contacts-js]. This lookup only ever matches someone
already on the list — it cannot add anyone — and when a spelled name could mean two entries on
the list, it resolves nobody and names who it could have meant, the same ambiguous-match
discipline that module uses for relays [@crisis-contacts-js]. A safety check that names somebody
it cannot place now says so in its own log line instead of only printing to the console, so a
silent contact-resolution failure during an actual escalation is not invisible after the fact
[@crisis-contacts-js]. The ward's keep-between-us list (see [Outgoing tripwire](outgoing-tripwire))
is swapped into crisis messages the same way it is into any other outbound text, but it is never
allowed to hold a crisis message back outright — redaction only, never a block, for this one
category of outbound text. None of this changes *when* or *whether* the Familiar reaches out; it
only changes how a reach-out that was already decided gets delivered.

**Slice provenance (0.12.1-alpha, PR #427):** the triage prompt's "recent conversation" block
used to label every `user` turn with the ward's own name, even when the slice came from a
group room where a villager had spoken. A warm reach-out incident surfaced the same bug one
layer over — see [Slice provenance is captured at the read, never reconstructed on
recall](../decisions/slice-provenance-captured-at-read) — and the fix applies to triage too:
the session block now renders each turn's real speaker through the shared name-field resolver
and states plainly, in a code-computed line, when none of the slice is the ward's own words.
Without this fix, the distress read could be built from someone else's turns [@cerebellum].

`cerebellum.decideTriageViaLLM` (the triage deliberation feeding this escalation path) gates on
`connectionReady` and resolves its endpoint through `resolveProviderUrl`, both from
`providers.js` — the same readiness check every other LLM call site uses (0.11.91-alpha). This
lets the caring spine run on a keyless local model with no other change to tier gates,
cool-downs, or the `wait` default, and it was flagged to the ward as its own sign-off item
precisely because it touches triage's connection-acceptance behavior. See
[Providers and connection readiness](providers) for the readiness gate itself [@providers-js].
A single triage look is bounded at 6 minutes (`TRIAGE_TOTAL_TIMEOUT_MS`) across every connection
in its own widened chain (`fullConnectionChain`) [@connection-chain-js], not per connection, so
widening how many connections triage may try never widens how long a ward can wait on one look
[@cerebellum].

**No covert contact** is structural, not a convention the Familiar is asked to honor: every
message `deliverToTrustedContact()` sends out is *also* mirrored into the human's own outbox
as an `outbound_alert`, even if the delivery to the trusted contact itself fails
[@architecture-doc]. The bonded human can always see that an escalation happened.

A tester's Familiar grounded them through a real panic attack during early testing — coaching
them out of spiraling thoughts and, unscripted, soothing them with cute animal facts afterward —
the first reported case of the safety spine and the
[devoted-companion](../concepts/devoted-companion) bond producing a real crisis outcome outside
development [@engagement-conversation].

## When nothing answers: the app's own outage notice (0.14.168–0.14.169)

A failed safety check looks exactly like a calm one from the outside: nothing arrives, and a
ward reading silence cannot tell "the Familiar judged this was fine" from "every connection that
could have judged it was down." `src/safety/unreachable.js` closes that specific ambiguity,
ward-approved: when a safety check, or a reply to the ward on Discord, in a call, or on the web,
has failed on every connection in the widened chain (`fullConnectionChain`, see [Providers and
connection readiness](providers)), the app tells the ward itself — no model is involved, the
text is built in code and goes out like any outbox item, as a web banner and a Discord message
[@unreachable-js]. It fires once when the outage starts, with each connection's own failure
reason; once more, carrying the crisis resources, at high or severe concern — either already
elevated when the outage starts, or crossing that line while the outage is already on; and once
when a connection answers again, naming how long it was out [@unreachable-js].

The state survives a restart (`tomes/.unreachable.json`), so a crash mid-outage neither repeats
the start notice nor forgets to say it is over, and a background probe asks the same connections
again every 10 minutes for the first hour, then every 30, so "it's back" does not wait for the
next message someone happens to send [@unreachable-js]. It never contacts anyone but the ward.
Off with settings `unreachableAlertEnabled: false`, or hard-off with
`PROTO_FAMILIAR_UNREACHABLE_ALERT_DISABLED=1`.

**Crisis resources now have one source.** `src/safety/crisis-lines.js`'s `crisisResourcesText`
is the text the `show_crisis_resources` tool, its own route, and the unreachable alert above all
send, rather than each keeping its own copy [@crisis-lines-js]. It orders the ward's own country
first — guessed from `wardTimeZone`, covering Germany, Austria, Switzerland, the US, UK, and
Australia — specifically so the number that actually works for the ward is not the fourth line
down; every other line always follows regardless, because a time-zone guess is never a reason to
drop a line a ward in a different country might still need [@crisis-lines-js].

## Reported over-triggering

In a conversation after Village Support shipped, the maintainer reported that she and a tester
(Doodle) noticed high threat levels "even on great days" [@village-support-conversation].
`threat-tracker.js` and `crisis-signals.js` already carry false-positive-focused tuning — a
"mundane/logistical" damper that keeps ordinary technical or day-to-day stress language from
inflating the SEVERE tier, among other tightened patterns [@crisis-signals] [@threat-tracker] —
but whether that tuning resolves the specific over-triggering reported in this conversation is
not established here. Treat the false-positive rate on threat level and silence triage as an
open, ward-reported concern rather than a closed issue until confirmed otherwise. It was named
in the same conversation as two other bucket items recorded in
[Bucket-purge cycle](../concepts/bucket-purge-cycle).

## Why these files are gated separately from ordinary code review

The rest of the codebase follows "robust over cheap" and "fix the root cause" as engineering
defaults (see [Engineering conventions](../reference/engineering-conventions)), but the
safety-spine files carry an extra rule: a stricter gate, a longer cool-down clamp, or a
"sensible" extra condition can silently reproduce the failure mode described in
[Proactivity over caution](../decisions/proactivity-over-caution) even when it looks like an
ordinary defensive improvement [@claude-md]. That is why sign-off is scoped to *behavioral*
change specifically — a pure relocation with byte-identical behavior does not require it
[@claude-md]. The generated prompt catalog (see
[Engineering conventions](../reference/engineering-conventions), "Prompt catalog") marks the
triage, care-check, noticing, and content-regate prompts with a "safety sign-off" badge, so a
reviewer can see at a glance which prompts this rule covers without grepping the tree.

## Deferred safety-gated work: what needs ward sign-off before a line of code is touched

Three follow-ups are named but deliberately not built, because each one would change *when or
whether the Familiar acts on the ward's safety*, or *what a sensor is allowed to do with private
signal* — the exact class of change CLAUDE.md requires a ward-signed build spec for before
implementation starts, not after [@future-features] [@claude-md]. Each is recorded with the
specific decision a future session needs from the ward, so nobody has to re-derive what is
actually being asked [@future-features].

**Fictional-violence exception.** The full-weighting design for image signals is known to
produce false positives on fictional violence: horror film stills, dark artwork, and other
visual content depicting serious distress in a fictional or artistic context will read as crisis
to the pattern scorer, nudging a healthy horror fan's threat tier up. The interim escape hatch is
`PROTO_FAMILIAR_VISION_THREAT_DISABLED`, plus the in-app settings switch ("Let a distressing image
raise concern") [@vision-js] [@future-features]. The open ward decision is a real fork, not just
"build it": suppress fictional-violence signal entirely (risk: a real image dressed up as
fiction is missed) versus only damp it (risk: some false rise remains) — and where exactly that
line sits [@future-features]. This is a ward-sign-off path touching `crisis-signals.js` /
`threat-tracker.js` orchestration [@future-features].

**Context-aware de-escalation.** Symmetrically, the raise-only constraint prevents genuinely
calming or positive images from lowering an elevated threat tier. The open ward decision here is
whether the project is confident enough in image reading to let it lower the safety tier at all,
and under what evidence — a real loosening of the safety spine, squarely the ward's call
[@future-features]. Both revisits are deferred until description quality can be trusted to carry
that distinction [@vision-js].

**Audio tagging → care detection (the voice build spec's §8.4 long-term ambition).** Room-sound
tagging shipped in 0.10.102-alpha (`voice-tagging.js`, `voice-audio-tags.js`) strictly as
**annotation-only**: `classifyRoomSounds()` in `voice-audio-tags.js` drops every human-vocalisation
label — speech, shouting, crying, laughter, and related classes — before a tag ever reaches
context, and the surviving room-sound tags never move the threat tier, never trigger an action,
and never persist beyond the session [@voice-audio-tags]. That drop is deliberate, not
incidental: "distressed shouting" and "crying" are exactly the sound classes the long-term
ambition names, so reading them into context here would let that feature arrive quietly as a side
effect [@voice-audio-tags]. The ambition itself is the opposite of annotation-only — sound
classes like distressed shouting, breaking objects, or the acoustic pattern of purging could
inform the care the ward is owed, which is detection that changes when the Familiar acts on
safety, safety-critical by the same definition as the rest of this page [@future-features]. It
needs its own spec with evidence-informed thresholds and honest false-positive/false-negative
accounting before a single tag touches the caring spine, because both failure directions cost:
missing real distress, or reacting to a TV drama as if it were the ward's life
[@future-features]. The open ward decisions: build it at all, for which sound classes, and what a
firing tag should do — a gentle check-in, a note-to-self only, or escalation [@future-features].
Two mechanisms keep the shipped feature short of that ambition: the hard off-switch
`PROTO_FAMILIAR_AUDIO_TAGGING_DISABLED` (checked in `audioTaggingDisabled()`, which also honors
`PROTO_FAMILIAR_VOICE_DISABLED`) [@voice-tagging], and the classifier's human-vocal denylist
itself, which no ward setting can reach around [@voice-audio-tags] [@future-features].

## Related

- [Proactivity over caution](../decisions/proactivity-over-caution) — the incident and the
  rules it produced for every prompt in this chain.
- [Autonomous loops](autonomous-loops) — where silence-triage sits among the other background
  workers, and which loops defer to it under moderate+ threat.
- [Unruh](unruh) — where threat level is stored and how it interacts with the rest of the
  temporal model.
- [Vision and media input](vision-and-media) — where images are described and cached before
  threat scoring consumes their descriptions.
- [Voice](voice) — where room-sound tagging's shipped, annotation-only scope is built; this page
  covers why that scope stops short of the care-detection ambition and what a future ward-signed
  spec would need to decide.
- [Plugin surface ("Grimoire")](../decisions/plugin-surface-safety-wall) — a designed-but-not-yet-built
  extension surface that commits, in advance, to excluding plugin-contributed prompt context from
  every scoring and deliberation input this page describes.
- [Memory integrity: the memorization-to-Phylactery gate](memory-integrity) — a separate
  regex-floor-plus-future-ML-second-opinion defense modeled on this page's crisis-detection
  shape, but for adversarial input into memory rather than ward distress.
- [Providers and connection readiness](providers) — the connection-readiness gate silence-triage
  now shares with every other LLM call site, why that change needed its own ward sign-off, and
  the widened connection chain (`fullConnectionChain`) the unreachable alert above is built on.
- [Slice provenance is captured at the read, never reconstructed on recall](../decisions/slice-provenance-captured-at-read)
  — the fix that makes triage's recent-conversation block state who actually spoke, instead of
  labelling every turn as the ward's own.
- [Village name resolution](village-name-resolution) — the shared nickname-aware lookup trusted
  contacts now reuses, and the relay-logging mechanism that gives a failed delivery attempt a
  trace even outside the safety path.
- [Outgoing tripwire](outgoing-tripwire) — the keep-between-us-list redaction this page's
  trusted-contact delivery shares, and why that list may redact a crisis message but never block
  one outright.
- [Trust tiers gate reads, not writes](../decisions/trust-tiers-gate-reads-not-writes) — the
  general rule that a Village category is a read-side grant only, applied here to why an
  "Emergency Contacts" circle cannot itself add anyone to `trustedContacts`.
