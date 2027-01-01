---
title: Providers and Connection Readiness
topics: [architecture, connections]
sources:
  - id: providers-js
    type: file
    path: providers.js
  - id: docs-architecture
    type: file
    path: docs/architecture.md
  - id: cerebellum-js
    type: file
    path: cerebellum.js
  - id: llm-call-js
    type: file
    path: llm-call.js
  - id: server-js
    type: file
    path: server.js
  - id: discord-gateway-js
    type: file
    path: src/discord/discord-gateway.js
  - id: thalamus-js
    type: file
    path: thalamus.js
  - id: app-js
    type: file
    path: public/app.js
  - id: vision-js
    type: file
    path: src/vision/vision.js
  - id: media-retention-js
    type: file
    path: src/vision/media-retention.js
  - id: pondering-js
    type: file
    path: src/pondering/pondering.js
  - id: providers-test
    type: file
    path: tests/providers.test.mjs
  - id: readiness-commit
    type: commit
    ref: "5291688"
    note: "feat: local + custom OpenAI-compatible providers, key optional (0.11.91-alpha) — the commit that introduced providers.js's resolveProviderUrl/connectionReady/authHeader and threaded them through every LLM call site."
  - id: connection-chain-js
    type: file
    path: src/util/connection-chain.js
  - id: models-gone-js
    type: file
    path: src/util/models-gone.js
  - id: unreachable-js
    type: file
    path: src/safety/unreachable.js
  - id: memory-connection-js
    type: file
    path: src/memory/memory-connection.js
---

# Providers and Connection Readiness

`providers.js` is the one module every LLM call site in Proto-Familiar goes through to turn a
saved **connection** (provider tag, model, optional API key, optional base URL) into an actual
request: which URL to POST to, whether the request needs an `Authorization` header, and whether
the connection is usable at all [@providers-js]. Before 0.11.91-alpha, "is this connection
usable?" was answered separately at each call site with some variant of `conn.apiKey &&
conn.model`, which silently rejected any connection that legitimately has no key — a local
server on the ward's own machine. Centralising the three questions (URL, key requirement,
readiness) in one module means the whole call graph agrees on the answer, and a keyless local
model became a first-class connection everywhere at once instead of one call site at a time
[@docs-architecture] [@readiness-commit].

## The provider catalog: cloud presets, and keyless local/custom

`PROVIDER_URLS` is a static map from a provider tag to its full `chat/completions` endpoint,
covering the cloud presets for the popular OpenAI-compatible chat sources SillyTavern lists —
OpenAI, OpenRouter, DeepSeek, Groq, Mistral, Together AI, NanoGPT, Google AI Studio (Gemini, via
its OpenAI-compatible surface), and z.ai's two GLM endpoints [@providers-js]. Chat sources that
are *not* OpenAI-compatible — Anthropic's native API, Vertex, Bedrock — are deliberately out of
scope: each would need its own request adapter, not another entry in this URL map
[@readiness-commit].

Three provider tags resolve their URL from the connection's own `baseUrl` instead of the static
map, tracked in `BASE_URL_PROVIDERS` — `custom` (paste any OpenAI-compatible endpoint: llama.cpp,
KoboldCpp, TabbyAPI, oobabooga, vLLM, a self-hosted gateway, or any cloud not otherwise listed),
and the two local presets `ollama` (default `localhost:11434`) and `lmstudio` (default
`localhost:1234`) [@providers-js]. The same three tags are also the members of
`PROVIDER_KEYLESS`: `providerRequiresKey(provider)` is `false` for exactly these three, because
local servers and arbitrary custom endpoints commonly need no API key at all
[@providers-js].

## Resolving the endpoint: `normalizeBaseUrl` and `resolveProviderUrl`

`normalizeBaseUrl(base)` turns whatever the ward typed into a full endpoint: a bare host
(`http://localhost:11434`) gets `/v1/chat/completions` appended, a versioned base (`…/v1`) gets
`/chat/completions` appended, and a string that already ends in `/chat/completions` passes
through unchanged [@providers-js]. This is the exact-values rule (see
[Exact values are code's job](../decisions/exact-values-in-code)) applied to a URL specifically:
the ward types a base URL once, and code — never the model — canonicalises it into the shape the
fetch call needs. `resolveProviderUrl(conn)` is the single entry point that decides which source
wins: a base-URL provider with a `baseUrl` set uses `normalizeBaseUrl` on it, everything else
looks up `PROVIDER_URLS[conn.provider]`, and an unresolvable connection (most commonly `custom`
with no `baseUrl` yet) returns `null` rather than a broken string [@providers-js].

## The single readiness gate: `connectionReady`

`connectionReady(conn)` answers one question — is this connection usable right now? — by
requiring a non-empty `model`, plus a non-empty `apiKey` only when `providerRequiresKey` says the
provider needs one [@providers-js]. It replaced the scattered `conn.apiKey && conn.model` checks
that every call site used to write for itself, each of which rejected a keyless local connection
identically and independently.

`connectionReady` deliberately does **not** check whether the URL actually resolves. The old
per-call-site gates never checked that either, and every call site already resolves the URL
itself and guards on `resolveProviderUrl` returning a falsy value, so a misconfigured `custom`
connection with no `baseUrl` degrades exactly where it always did — at the URL-resolution step,
not inside the readiness check [@providers-js]. `tests/providers.test.mjs` pins this directly:
`connectionReady({ provider: 'custom', model: 'm' })` (no `baseUrl` at all) is asserted `true`,
"keyless custom passes the key/model gate," specifically so the readiness check stays decoupled
from URL-resolvability [@providers-test]. Keeping the two checks separate — "is this connection
configured enough to try" versus "does this connection's URL actually resolve" — means a
provider-less or otherwise minimal connection object (as a test fixture, or an old settings entry
predating a field) still gets a readiness answer instead of being rejected for an unrelated
reason.

## `authHeader`: no header beats a broken one

`authHeader(apiKey)` returns `{ Authorization: 'Bearer ' + key }` when a key is present and `{}`
otherwise — never a header with an empty or malformed Bearer value [@providers-js]. This matters
specifically for local servers: several reject a request carrying a blank or garbage
`Authorization` header with a 400, where the same request with no `Authorization` header at all
succeeds. Sending no header for a keyless connection is therefore not a simplification, it is the
difference between the request working and failing on some local backends.

## Threaded through every LLM call site

`resolveProviderUrl`, `connectionReady`, `providerRequiresKey`, and `authHeader` are imported
directly by the chat proxy and its tool loop (`server.js`), `callProviderChat` (`llm-call.js`,
the shared call used by the autonomous background loops), `callChatRaw` and the Discord revisit
path (`discord-gateway.js`), the silence-triage deliberation and `connectionForFeature`
(`cerebellum.js`), the warm reach-out composer (`reachout.js`), tome graduation
(`tome-graduation-loop.js`), the content-regate loop (`content-regate-loop.js`), all three voice
call paths (`voice-chat-turn.js`, `voice-call-server.js`, `voice-discord-server.js`), the
memorization worker (`memorization.js`), the pondering loop (`pondering.js`, covering
`ponder-research.js` too) [@pondering-js], and the Phylactery environment builder in
`thalamus.js`, which resolves a connection into
`PHYLACTERY_LLM_BASE_URL`/`PHYLACTERY_LLM_API_KEY` for the Python child process
[@providers-js] [@server-js] [@llm-call-js] [@discord-gateway-js] [@cerebellum-js]
[@thalamus-js]. Vision's `describeAsset` and media-retention's judgment call
(`media-retention.js`) reach `providers.js` indirectly, through `callProviderChat`, rather than
importing it themselves [@vision-js] [@media-retention-js] — one more reason every LLM request
should ride `callProviderChat` in the first place (see
[Engineering conventions](../reference/engineering-conventions), RULE A).

Every one of those call sites inherits a bound that is enforced inside `llm-call.js` itself
rather than at each caller: `callProviderChat` carries a 300-second default wall-clock deadline
over the whole round-trip (headers and body), because a provider that sends headers and then
trickles keep-alive bytes defeats undici's own idle timeout and never settles otherwise
[@llm-call-js]. See [Stall resilience](stall-resilience) for why that bound exists, the narrower
deadlines silence triage and noticing use instead of the shared default, and the matching
Discord-side and tick-level bounds from the same resilience pass.

On the settings side, `public/app.js` (a classic script, not an ES module, so it cannot import
`providers.js`) hand-maintains its own copies of `BASE_URL_PROVIDERS` and the keyless provider
set, plus `connUsable(c)`, a client mirror of `connectionReady` [@app-js]. The mirror is not
byte-identical: `connUsable` additionally requires a non-empty `baseUrl` for `custom` connections
specifically (`providerNeedsBaseUrl`), which `connectionReady` itself does not check
[@app-js]. That asymmetry is intentional, not drift — the UI wants to stop the ward from saving a
`custom` connection that cannot possibly resolve, while the server-side gate deliberately leaves
URL-resolvability to the call site (see above). A future change to either side's readiness logic
should preserve that difference rather than "fixing" it into parity.

## Falling back across a chain of saved connections (0.14.121)

A saved connection can name `fallbackConnectionIds`, an ordered list of other saved connections
to try if the primary one fails. Before 0.14.121, the only code that ever walked that list was
the web chat, and only in the browser — a server-side caller (a background loop, a Discord turn)
that hit a dead or rate-limited connection had no fallback at all. `src/util/connection-chain.js`'s
`chainCaller` is the first server-side consumer: it wraps a call so that a failure moves to the
next connection in the chain, but only when the failure is one another connection could plausibly
get past. `fallbackWorthy` admits a usage-limit error, a 429, a 5xx, a timeout, or a network
error, and specifically excludes a 400/401/403-other (a bad request or bad key will fail
identically on every connection in the chain) and excludes a failure caused by the caller's own
deliberation deadline already having aborted the call [@connection-chain-js].

The chain is **sticky** — a later round of the same deliberation starts at whichever connection
last answered, rather than resetting to the primary every round — and it operates **per provider
call**, not per turn, so a tool round that already ran against one connection is never re-run
against the next [@connection-chain-js]. This is the opposite shape from the web chat's own
fallback, which re-runs a whole turn on the next connection in the chain and therefore only works
cleanly before any tool call has happened; `chainCaller`'s per-call scope is what makes it safe to
use mid-turn, after tool rounds are already in flight. NanoGPT and z.ai both accept another
model's prior tool rounds, including `reasoning_content`, when they appear in history, which is
what makes switching providers mid-deliberation viable at all.

`isUsageLimitError`/`providerErrorStatus` in `llm-call.js` are the shared classifiers
`fallbackWorthy` and Discord's own `providerFailureNote` both read, matched against real provider
wording (z.ai's "Weekly/Monthly Limit Exhausted", NanoGPT's "Weekly included input token limit
exceeded", a pay-as-you-go 403) rather than a generic "rate limit" or "temporarily overloaded"
string, which is not treated as a usage limit [@llm-call-js]. See [Noticing](noticing)'s
reliability section for the first feature built on this chain — `noticingFallbacksEnabled`,
on by default — including the hold-at-once rule for the case where every connection in the chain
reports the same usage limit.

## A retired model is passed over for the main connection, not retried forever (0.14.164)

A connection's own fallback chain (above) answers "this call failed, what else can I try right
now?" It does not answer a longer-lived question: a room or a feature can be pinned to a specific
saved connection whose *model* the provider has permanently retired, in which case every call
through it fails identically and forever, not just once. A live incident was exactly this: a
Discord room was set to a connection whose model the provider had retired, and every message in
that room failed the same way for days with nothing telling the ward. `src/util/models-gone.js`
closes this specific case [@models-gone-js]:

- **`isModelGoneError(err)`** classifies a provider response as "the model itself is gone," not a
  passing failure — an HTTP 410, or wording like "retired," "no longer available," "deprecated and
  removed," "decommissioned," or `model_not_found`, plus a 404 whose body names a missing model
  [@models-gone-js].
- **`markModelGone({provider, model, ...})`** records the pair once, in `tomes/.models-gone.json`,
  the first time any call hits it, and returns `true` only that first time — the caller tells the
  ward exactly once, through `noteModelGone()`'s one-time outbox notice, naming the model and
  where it was being used, and stating plainly that the Familiar is using the ward's main
  connection there until the ward picks another one in Village (for a room) or Connections (for a
  feature) [@models-gone-js].
- **`usableConnection(chosen, primary)`** is the read side: wherever a connection is chosen for
  something specific — a room's own, a feature's own — a `chosen` connection recorded as gone is
  passed over for `primary` from then on, without another round-trip to the provider
  [@models-gone-js]. `connectionForFeature` (`cerebellum.js`) wraps its result in this check
  [@cerebellum-js]. The **main connection itself is never swapped out this way**: if the primary
  connection's own model is gone, there is nothing better to fall back to, and the failure stays
  visible exactly as it is, rather than being silently papered over.
- **A Discord turn that hits a gone model mid-reply retries immediately on the main connection**,
  inside the same turn: `discord-gateway.js`'s tool-loop `callUpstream` catches the error, calls
  `noteModelGone()`, swaps `conn` to `primaryConn`, and re-issues the same call, rather than
  failing the turn outright [@discord-gateway-js].

`isModelGoneError`/`markModelGone`/`usableConnection` never throw — a recording failure (disk
error) is logged and the call still proceeds with whatever was already decided for this run
[@models-gone-js].

## Widening the chain: every saved connection, not just the fallback order (0.14.168)

`connectionChain`/`chainCaller` (above) answer "move to my human's own fallback order when this
one fails." That order can be empty, and when it is, a used-up plan or a dead provider silences
every call that only knew the one connection — even with other saved, working connections sitting
right there. `fullConnectionChain(settings, first, { others = true })` is the ward-decided widening:
`first`, then the main connection, then the ward's own fallback order, then — with `others` —
every other saved connection, the ones on a different provider than `first` tried before the ones
on the same provider, since a used-up plan or an outage usually takes the whole provider down at
once [@connection-chain-js]. Unlike `connectionChain`, an unready `first` is skipped rather than
making the whole chain empty; a connection whose model the provider retired (see "A retired model
is passed over" above) is passed over the same way; and two entries that would send an identical
request (same provider, model, address, key) count once [@connection-chain-js].

`others` is false for calls that should stay inside the ward's own circle of saved connections —
memory work (below) never reaches into connections the ward set up for their own turns or safety
checks — and true for a call that must not end in silence for the ward themselves
[@connection-chain-js]:

- **Discord.** The ward's own turns walk the whole widened chain; a villager's or an ambient turn
  stops at the main connection and the ward's own fallback order, never reaching into connections
  the ward never meant a stranger's message to use [@discord-gateway-js]. The walk is sticky
  (`chainCaller`), so tool rounds that already ran are never re-run on the next connection, and
  `conn` itself follows whichever one answered, so the outgoing room gate and the turn log see the
  connection that is actually up. A connection that cannot see swaps in picture stand-ins for the
  one the first connection was prepared with, message for message, rather than sending it live
  images blind. When nothing in the chain answers a message meant for the ward, the ward reads
  what each connection actually said — never a connection's name in a shared room, which stays
  the ward's own business [@discord-gateway-js].
- **Voice calls and triage** get the same widened chain; see [Safety spine](safety-spine) for the
  6-minute bound silence-triage puts over the whole widened walk, and for the app's own message to
  the ward when every entry in the chain fails [@unreachable-js]. A voice turn keeps its 90-second
  limit over all connections together, and a turn whose tools already ran is not started again.
- **Memory work** gets a narrower version scoped to the ward's own saved connections, covered next.

## Memory work falls back too, inside the ward's own connections (0.14.179)

Saving memories, catching promises made in chat, the said-check, logging tome contents, and tome
sorting each used to run on one connection the ward picked for memory work specifically; when that
one was used up, each of those jobs failed until it reset, even with a working main connection
saved right there. `src/memory/memory-connection.js`'s `memoryConnections(settings, first)` calls
`fullConnectionChain(settings, first, { others: false })` — the main connection, then the ward's
own fallback order, but never the ward's other saved connections, which exist for the ward's own
turns and safety checks rather than for background memory jobs [@memory-connection-js].
`memoryCaller` wraps `chainCaller` with `worthy: () => true` (any failure, including a refused key,
moves on — either way that connection gave no usable answer) and names every connection tried in
the thrown error when none answers; `memoryChat` is the one-call convenience built on top, using
`callProviderChat` per [Engineering conventions](../reference/engineering-conventions) RULE A
[@memory-connection-js]. Off with settings `memoryFallbacksEnabled: false`, which makes memory work
wait for its own connection exactly as it used to.

## Safety implication: triage can run on a keyless local model

`cerebellum.decideTriageViaLLM` — the silence-triage deliberation that decides whether the
Familiar reaches out during an elevated-threat silence, see [Safety spine](safety-spine) — now
gates on `connectionReady` and resolves its endpoint through `resolveProviderUrl`, the same as
every other call site [@cerebellum-js]. The practical effect is that the caring spine can run
entirely on a keyless local model; nothing about tier gates, cool-downs, escalation deadlines, or
the `wait` default changed. Because triage sits inside the set of files CLAUDE.md requires
explicit human sign-off to change behaviorally (see
[Engineering conventions](../reference/engineering-conventions), "Safety-critical sign-off"),
this specific change — which connections triage is willing to run on — was called out explicitly
as a ward sign-off item in the commit that shipped it, rather than folded silently into the rest
of the provider work [@readiness-commit].

## Related

- [Stall resilience](stall-resilience) — the default 300-second deadline every `callProviderChat`
  call carries, why that number is safe, and the narrower bounds silence triage and noticing use.
- [Tool Surfacing and Provider-Safe Ceiling](tool-surfacing) — the complementary mechanism that ensures tool schemas never exceed provider limits; a keyless local connection is usable here, and large tool registries are managed there.
- [Per-feature model routing](../decisions/per-feature-model-routing) — how a saved connection
  gets bound to a specific background job in the first place; this page covers what happens once
  a call site has that connection in hand.
- [Plain facts about limits, never a verdict](../decisions/plain-facts-about-limits) — the voice
  rule `modelGoneNotice`'s one-time ward note follows.
- [Ward Discord console](ward-console) — the `!connection` menu that edits `primaryConnectionId`,
  per-feature routing, and `reasoningEffort`, all read back through `providers.js` at call time.
- [Safety spine](safety-spine) — the triage deliberation this page's readiness gate now covers,
  and the unreachable-alert mechanism built on the widened chain above.
- [Exact values are code's job](../decisions/exact-values-in-code) — the general rule
  `normalizeBaseUrl` applies to a ward-typed base URL.
- [Engineering conventions](../reference/engineering-conventions) — RULE A (every LLM call site
  goes through `callProviderChat` or replicates its guarantees) and the safety-critical sign-off
  rule this page's triage change was flagged under.
- [Noticing](noticing) — the reliability pass (0.14.121) that is `connection-chain.js`'s first
  server-side caller, including the retry ladder and held-intention note built on top of it.
- [The butler](butler) — a later consumer of `fullConnectionChain`: the butler's own connection
  first, then the primary, then the ward's ticked fallbacks, for every find order it runs.
