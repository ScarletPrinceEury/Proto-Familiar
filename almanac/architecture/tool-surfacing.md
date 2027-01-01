---
title: Tool Surfacing and Provider-Safe Ceiling
topics: [architecture, providers, tools]
sources:
  - id: tool-surfacing-js
    type: file
    path: tool-surfacing.js
    note: "context-sensitive tool surfacing, module map, TOOL_MODULES, SAFE_TOOL_CEILING, surfacing logic"
  - id: server-js
    type: file
    path: server.js
    note: "server-side surfacing enforcement, tool composition, ceiling application"
  - id: cerebellum-js
    type: file
    path: cerebellum.js
    note: "tool registry, executor mapping, initial list composition"
  - id: discord-gateway-js
    type: file
    path: src/discord/discord-gateway.js
    note: "Discord tool composition with surfacing + ceiling (composeDiscordTools, recomposeDiscordTools)"
  - id: architecture-doc
    type: file
    path: docs/architecture.md
    note: "architectural overview mentioning tool ceiling + surfacing (0.14.6)"
  - id: troubleshooting-doc
    type: file
    path: docs/troubleshooting.md
    note: "PROTO_FAMILIAR_MAX_TOOLS environment variable documentation"
  - id: round-calls-js
    type: file
    path: src/util/round-calls.js
  - id: tools-at-depth-js
    type: file
    path: src/tools/tools-at-depth.js
    note: "fixed tool list, depth-list block, use_tool, request_tools-joins-the-list growth"
  - id: effective-call-js
    type: file
    path: src/util/effective-call.js
    note: "effectiveName/effectiveCall, which name a use_tool call is logged under"
---

# Tool Surfacing and Provider-Safe Ceiling

Proto-Familiar's full tool registry contains ~110 tools (~110 KB of schema), a size that breaks tool-calling on some providers — notably z.ai's GLM endpoints, which silently fail on oversized tool schemas [@architecture-doc]. Tool surfacing is a context-sensitive mechanism that selects which tool modules travel on each turn, and a hard provider-safe ceiling ensures no single turn ever exceeds the maximum tools a provider can safely handle.

## The registry and module organization

Every Familiar-facing tool belongs to exactly one module, defined in `TOOL_MODULES` [@tool-surfacing-js]. The module map covers ~20 modules:

- **core** — always advertised on every turn: time, memory in/out, identity, session info, interests, safety (crisis tools, distress flagging), `request_tools` (the toolbox-lid mechanism), and, by a ward directive recorded in `tool-surfacing.js` (2026-09), every `intention_*` tool (`intention_set`, `intention_list`, `intention_drop`, `intention_drop_many`, `intention_done`, `intention_mark_fired`, `intention_visibility`) — the Familiar's hand on its own open-intentions list is never gated by what a turn's text happens to mention [@tool-surfacing-js]. See [Batch deletes](../reference/batch-deletes) for `intention_drop_many`'s own contract.
- **Subject modules** — schedule, memory-edit, graph, village, web, weather, trackers, files, etc.
- **Contextual modules** — schedule-read vs. schedule-write (reads need result-reading; writes trigger differently), acks (acknowledgment tools), stewardship, and others.

The module map is comprehensive: a parity test asserts that every builtin tool has exactly one module assignment, so adding a tool without a module makes the test suite fail rather than silently vanishing [@tool-surfacing-js].

**Complementary tools need matching module placement, not just matching capability.** A tool
that only adds and a tool that only cuts are a pair, and if one rides in CORE while the other is
conditional, a turn can surface the half that adds without ever surfacing the half that cuts.
This shipped as a live bug: `update_identity` (append) is CORE, but `remove_from_identity`,
`delete_identity_section`, and `rewrite_identity_section` originally lived in the conditional
`memory-edit` module, so a turn that did not happen to surface `memory-edit` could add to
identity but had no way to remove anything — in the first identity review the Familiar, trying
to undo a duplicated section, "removed" it by appending it a second time instead, because the
only identity tool actually on offer that turn was the append one. The fix (0.14.75-alpha) moved
all three cut tools into CORE beside `update_identity`, keeping the add/cut pair reachable
together on every turn [@tool-surfacing-js]. A test pins the fix by asserting a core-only turn
offers all four, and that none of the four is on any villager allowlist. See
[Phylactery](phylactery)'s "Identity editing" section for the tools themselves and
[Care facts move out of identity into high-care standing facts](../decisions/care-facts-out-of-identity)
for why identity needed cut tools at all.

## Context-sensitive surfacing: when modules travel

The same turn may need different tool modules depending on the context — a turn mentioning "mood" should surface trackers, a turn with outside-event language should surface weather, a turn asking to search should surface web tools. Surfacing is **default-ON** and cheap (regex + block markers + a sticky TTL), never an LLM decision [@tool-surfacing-js].

Three channels bring modules into scope:

1. **Static vocabulary** — words like "mood", "sleep", "hydration", "pantry", "laundry" and actions like "log", "add to", "how are my" automatically surface the `trackers` module. Similar patterns exist for weather ("leaving the house", "outside"), web (search terms), schedule (calendar/event language), and others [@tool-surfacing-js].

2. **Registry regex** — an existing tracker's own label (e.g., "spoons" energy tracking) surfaces the `trackers` module if that label appears in the turn text. This is generated per-turn from active tracker labels [@tool-surfacing-js].

3. **Dynamic block** — a `[Tracker cues]`, `[Weather alerts]`, or other dynamic block injected into the context can carry its own `modules` hint, surfacing the module needed to act on that context [@tool-surfacing-js].

**Naming a tool or a file surfaces its group outright (0.14.173).** A message like "read_file
with path notes.md opens it" named neither vocabulary nor a registry label, so none of the three
channels above fired and the Familiar had no file tools to act with. A regex built straight from
`TOOL_MODULES`'s own keys now matches any non-core tool's exact name anywhere in the turn and
surfaces that tool's module regardless of what else the message says, so a newly added tool is
covered the day it is registered rather than needing its own vocabulary pattern [@tool-surfacing-js].
Separately, a text file's name or a folder mentioned in the turn surfaces the file tools module —
a web address does not count, since naming a URL is not a request to open a local file
[@tool-surfacing-js].

## The provider-safe ceiling (0.14.6)

The problem: the full registry is ~110 tools, which breaks tool-calling on providers like z.ai/GLM. Before 0.14.6, nothing capped what a turn sent — surfacing happened passively, and some turns would still exceed provider limits.

The solution: a hard ceiling, default 64 tools per turn, tunable via `maxToolsPerTurn` in settings or `PROTO_FAMILIAR_MAX_TOOLS` environment variable [@tool-surfacing-js] [@server-js]. When the composed tool list would exceed the ceiling:

1. **Auto-trim via surfacing** — even if the ward's surfacing toggle is OFF, the turn auto-trims by narrowing which modules travel [@tool-surfacing-js]. This ensures that a large registry can never break tool-calling by itself.

2. **Hard enforcement** — a final `enforceToolCeiling` call hard-caps the list while **always keeping CORE** (safety tools, `request_tools`, and identity) [@tool-surfacing-js]. The safety floor ensures the Familiar always has crisis tools and the ability to request any module via `request_tools`.

3. **Recovery via `request_tools`** — the toolbox-lid mechanism (`request_tools`, the tool that asks for other modules) is always advertised. If surfacing trimmed away a needed module, the Familiar can reach it in the next round via `request_tools`.

## Discord parity (0.14.6)

Discord turns previously always surfaced the full registry (never surfaced), creating a provider ceiling violation when the Familiar ran on z.ai via Discord. The fix brings Discord tool composition into parity with the web path:

**Ward Discord turns** now run the same surfacing + ceiling logic as web turns, with `composeDiscordTools` taking a `modules` Set parameter that narrows its composition [@discord-gateway-js]. When the Familiar requests a module via Discord's `request_tools` equivalent, the call flows through `recomposeDiscordTools` (wired via `getTools`) to pull the requested module into scope for the next turn, maintaining the recovery contract.

**Villager Discord turns** (a Discord guest or party member) keep their fail-closed grant-based allowlist and only get the ceiling guard — they cannot request arbitrary modules [@discord-gateway-js].

## The module-composition flow

1. `cerebellum.js` holds the tool registry and executor mapping [@cerebellum-js]; `server.js` measures the full registry at boot and throughout a turn.
2. For each turn, `composeActiveTools` (web) or `composeDiscordTools` (Discord) applies surfacing logic and receives a narrowed `modules` Set if the full list would exceed the ceiling.
3. Each call site that builds tool lists (chat proxy, autonomous loops, Discord gateway) calls `enforceToolCeiling` as a final guard.
4. The result is a provider-safe tool list that never breaks z.ai, GLM, or other provider-limited backends.

## Tools at depth: a fixed list, the rest called through `use_tool` (0.14.147)

Everything above this section still decides *which* modules are in scope for a turn. 0.14.147
("tools at depth," cache-stable prompts pass 2) changed *where* the surfaced-but-not-core tools
ride in the request, because the surfacing/ceiling scheme above has a cost a prefix cache cannot
absorb: the provider's `tools` array sits first in the request, and surfacing sent a different
array on nearly every turn, so nothing after it was ever a cache hit [@tools-at-depth-js]. See
[Prompt-cache-aware context ordering](../decisions/prompt-cache-aware-context-ordering)'s
"generalized rule" section for the broader five-part request layout this closes pass 2 of.

`planTurnTools` (`src/tools/tools-at-depth.js`) splits a turn's full tool composition into two
groups instead of sending one list [@tools-at-depth-js]:

- **The fixed list** — unchanged for the whole session: CORE, the `web` and `weather` modules
  (gated by their own settings, not by turn content), a short list of settings-gated single tools
  (`FIXED_NAMES`, currently just `view_image`), the surface's own tools (Discord voice tools,
  noticing's knock), the ward's custom tools, and one dispatcher tool, `use_tool`.
- **The depth list** — whatever surfacing selected for this turn, plus any fixed-list overflow
  past the provider-safe ceiling (a custom tool is the one thing that can overflow out of the
  fixed list, never CORE). It rides as plain JSON lines in the per-turn section of the prompt
  (`formatDepthTools`, under the heading `[My other tools this turn: I call them with
  use_tool]`), not as a second `tools` array entry [@tools-at-depth-js].

The Familiar calls a depth-list tool with `use_tool({name, arguments})` instead of calling it
directly. `runUseTool` checks the name against everything the turn is actually allowed to use
(the full composition, not just the depth list), checks required arguments, and hands the real
tool to the surface's own executor — so every name-based gate downstream (noticing's knock, the
villager write audit) still sees the real tool name, never `use_tool` itself
[@tools-at-depth-js]. `effectiveName`/`effectiveCall` (`src/util/effective-call.js`) is the shared
helper every bookkeeping site reads instead of the raw call, so app records, the last-turn line,
the turn log, the per-reply call signature, sticky surfacing, the bridge's tool list, and the
pantry scan all see the inner tool rather than the dispatcher [@effective-call-js]. A live format
test (2026-12-05) found that an alternative — naming depth tools as native call wording instead
of plain JSON — made providers bend the model's attempted call onto whatever single tool *was*
declared; `use_tool` plus a plain JSON listing worked on every model tried [@tools-at-depth-js].
This mode is the default; Settings → "Keep the tool list the same every turn" (`toolsAtDepth`) or
`PROTO_FAMILIAR_TOOLS_AT_DEPTH_DISABLED=1` turns it off and falls back to the direct
surfacing-and-ceiling behavior described above.

### Provider name-bending: a call to an unlisted tool lands on a listed one

Tools at depth's first version (0.14.147) had `request_tools` hand back schemas for the pulled-in
modules without adding them to the actual `tools` list, on the theory that the list should stay
fixed all the way through a turn for the cache's sake. This missed a sharper constraint some
providers enforce: a provider that constrains decoding to the names in its own request's `tools`
array does not reject a call to a name outside that array — it silently rewrites ("bends") the
call onto whichever listed name is closest, and returns that as if the model had asked for it
[@tools-at-depth-js].

Two incidents (2026-12-11, GLM) showed the same mechanism with very different stakes. A quiet-moment
turn called `request_tools`, got schemas back, then tried to call `list_care_facts` by its own
name — not in the fixed list — and the provider bent every one of five attempts onto
`list_tomes` instead [@tools-at-depth-js]. Both tools only read, so the result was five wasted
calls, not five wrong ones. The harmful case is the Google Calendar one the fixed-list placement
rule above exists to prevent: `schedule_push_to_google` sat in the fixed list while
`schedule_edit` sat one step away in the depth list, and three calls meant for `schedule_edit`
were bent onto `schedule_push_to_google`, writing three entries into the ward's real calendar in
one day. See [A tool that reaches outside the app never rides the fixed tool list](../decisions/external-effect-tools-never-fixed)
for that incident's fix and the placement rule it produced.

The general fix (0.14.152): what `request_tools` pulls in now joins the actual `tools` list for
the rest of that turn — `toolsWithRequested(plan, requested, settings)` adds the requested
module's tools after the fixed list, as far as the provider-safe ceiling leaves room; anything
past the ceiling still comes back as a depth-list schema for `use_tool` [@tools-at-depth-js]. Only
the rounds *after* a `request_tools` call miss the cache — a turn's first round, and every
following turn, still start from the untouched fixed list. The pulled-in tools stay in scope
(sticky, via `_requestedModules`) for the next few turns' depth lists, same as before this fix.
Web (both tool loops), Discord, and noticing all route through `toolsWithRequested`
[@tools-at-depth-js].

Reading a turn back after the fact needed its own fix to match: a call bent onto a listed tool
looks, from a result alone, exactly like a deliberate call to that tool. `describeRound`
(`src/diagnostics/turn-log.js`) now records `viaUseTool` — which of a round's calls actually went
through the `use_tool` dispatcher, as opposed to a fixed-list tool called directly — so a bent
call shows up in the turn log and the noticing log (which now keeps its own tool rounds) instead
of only being inferable after the fact [@tools-at-depth-js] [@effective-call-js].

## Settings and safety

`toolCeiling(settings)` reads the ward's custom ceiling (if set and > 0) or returns `SAFE_TOOL_CEILING` (64) [@tool-surfacing-js]. An invalid setting (negative, non-numeric, too small) defaults to the safe baseline without raising an error — the ward gets the knob but not a way to reintroduce the ceiling breach through misconfiguration. The ceiling is tunable via the `maxToolsPerTurn` setting or `PROTO_FAMILIAR_MAX_TOOLS` environment variable [@troubleshooting-doc].

The off-switch `PROTO_FAMILIAR_SURFACING_DISABLED=1` turns off surfacing logic entirely, but the hard ceiling still applies — surfacing auto-trim is bypassed, but `enforceToolCeiling` remains a non-negotiable guard [@tool-surfacing-js].

## The tool roster: a names-only reminder, and saying "I can't" plainly

Deep into a long conversation, the model loses track of which tools it actually has this
round — the provider puts the full tools schema at the very top of the prompt, far from where
the model is actually reading by the time a conversation has grown long, and it has been
observed narrating calls it never made or "calling" a tool that was not even in that turn's set
[@tool-surfacing-js]. `formatToolRoster(tools)` (0.14.74-alpha) is a short, names-only, first-person block that
rides at the END of the context every round instead, grouped by module, naming which other
modules could still be pulled in with `request_tools`, with a hard off-switch
(`PROTO_FAMILIAR_TOOL_ROSTER_DISABLED=1`) [@tool-surfacing-js]. `anchorWithToolRoster` appends it
under the turn's time anchor; it renders as `''` on a closing text round (no tools) or when the
roster is disabled. It shipped alongside a per-turn tool-call diagnostic log built from the same
review (`src/diagnostics/turn-log.js`) — see [Autonomous loops](autonomous-loops)'s Diagnostics
panel section for that mechanism, and [Engineering conventions](../reference/engineering-conventions)'s
collapseToolTurns section for the specific narrated-call pattern it later helped diagnose.

The roster's closing line is a deliberate, plain statement of the structural fact "a tool only
runs when I actually call it" [@tool-surfacing-js], and, since 0.14.83-alpha, an explicit
permission to say so without self-blame: "If something I'd need isn't here, I just say I can't do
that from here, in my own voice, and move on. A missing tool is a gap in my kit, nothing I did
wrong" [@tool-surfacing-js]. That wording exists because an identity-verification review showed
the opposite habit shipping by default — any mention of a limit, including one that was plainly
the app's own gap, turning into self-blame and a new self-imposed rule. See [Plain facts about
limits, never a verdict](../decisions/plain-facts-about-limits) for the incident and the decision
this line, the round-cap note, and the last-turn record all now share.

## A tool's own description can contradict what it's actually offered

Surfacing and the ceiling both decide *whether* a tool is offered; neither one checks whether a
tool's own description still describes the turn it is being offered on. The browser-vs-plain-reader
choice (0.14.65-alpha) is the case that exposed this gap: with browsing on, `composeActiveTools`
already removed `read_webpage` and offered `browse_open` in its place, but `web_search`'s
description still told the Familiar its results were links "I can then open with `read_webpage`",
and `browse_open`'s own description added "`read_webpage` is cheaper for plain reading, so I try
that first" — both strings kept steering the model toward a tool that was not in that turn's list
at all, so it kept reaching for the wrong one regardless of what composition had actually decided
[@tool-surfacing-js]. See [Browser](browser)'s "The browser becomes how the Familiar reads pages"
section for the fix: `browser-gate.js`'s `browserReadsPages(settings)` is now the single predicate
both the tool filter and the tool descriptions read, so the two can no longer drift apart, and
`withPageReaderModule` keeps whichever reader is actually in play riding alongside the `web`
surfacing trigger so a search-then-open never burns a `request_tools` round just to reach a tool
that was always going to be offered. The general lesson for this page: a tool description is part
of the contract composition enforces, not just documentation — a description that recommends a
tool the current composition will never offer is a bug in the same family as an unreachable
capability, even though the tool itself is reachable.

## A reply's calls are capped too, not just its rounds (0.14.142)

The round budget this page's sibling pages reference (`maxRounds` / `toolRoundsPerTurn`) caps how
many sequential tool rounds a turn may run — but, before this fix, it never capped how many
individual tool calls one model reply could ask for *inside* a single round. Each round sends one
upstream request and reads back one `message.tool_calls` array; nothing bounded the length of that
array. A live test on 2026-12-05 against GLM got 990 calls out of one reply, every one of which
would have run at once [@round-calls-js].

`runRoundCalls(toolCalls, { max, exec })` (`src/util/round-calls.js`) closes this by reusing the
same number already governing round count as the ceiling on calls-within-one-round: it runs an
identical call only once no matter how many times the model repeats it, executes at most `max`
distinct calls, and gives every call beyond that budget a held result — a plain app note saying
the call did not run, following the same budget-exhaustion-is-never-silence discipline the
round-cap note already uses [@round-calls-js]. See [Plain facts about limits, never a
verdict](../decisions/plain-facts-about-limits) for why that note reads as a fact rather than a
verdict, and [Engineering conventions](../reference/engineering-conventions)'s RULE B for the
general rule this is an instance of. Both the live-turn and background tool loops in `cerebellum.js`
route every round's calls through `runRoundCalls` now, so a future loop that runs tool calls
inherits the same cap by construction rather than needing its own bound added by hand.

**The held note counts, not just states, the overrun (0.14.164).** The first version of
`heldCallNote` said only "this didn't run" for every call past the limit, which left the Familiar
unable to tell, out of a reply that asked for 25 calls, which of them had actually landed without
reading every result back by hand. `heldCallNote(max, { position, total, ran })` now says which
call it was out of how many the reply asked for, and how many ran before it, whenever the caller
has that context (`planRoundCalls` always supplies it) [@round-calls-js]. `anchorWithToolRoster`'s
tool roster gained a matching line stating the per-reply limit up front — "One reply runs at most
N calls; past that they don't run, and I can make them in my next reply" — so the budget is known
before a large batch is attempted, not only discovered afterward in a held note [@tool-surfacing-js].

## Consequences and constraints

- A turn's tool list is now determined by context, not just request, and changes from turn to turn. A feature expecting a specific tool present every turn must either land in CORE or work with `request_tools` recovery.
- The "always advertise" safety floor for crisis tools means crisis tools are always visible, matching the philosophical commitment: the Familiar's hand on the safety toolbox lid is unconditional and reachable on every turn.
- Providers with tool-count limits (now known to include z.ai/GLM) are now supported without requiring massive schema compression on the operator's side.

## Related

- [Autonomous loops](autonomous-loops) — the Diagnostics panel's "Tool turns" tab, built from the
  same 0.14.74-alpha review, that records per-round whether a call actually ran.
- [Phylactery](phylactery) — the identity-editing tools this page's module-placement worked
  example is about.
- [Browser](browser) — the one-page-reader-per-turn rule (0.14.65) that is this page's worked
  example of a tool description drifting from what composition actually offers.
- [Noticing](noticing) — `composeNoticingTools` (0.14.82) rebuilds the background noticing turn's toolset from this same module-surfacing and `request_tools` growth mechanism, replacing an earlier fixed tool list that silently fell behind live-turn capabilities.
- [Trackers](trackers) — applies surfacing to bring tracker modules into scope based on vocabulary and tracker labels.
- [Weather](weather) — surfaces the weather module based on leaving-the-house language and readiness blocks.
- [Providers and Connection Readiness](providers) — handles which connection/model is used; surfacing/ceiling is orthogonal (both are necessary for provider compatibility).
- [Engineering conventions](../reference/engineering-conventions) — the exact-values and graceful-degradation rules that tool composition follows, plus the companion `ROUND_CAP_NOTE`/`lastTurnRecord`/`findTextToolCalls` plain-fact self-report mechanisms.
- [Plain facts about limits, never a verdict](../decisions/plain-facts-about-limits) — the decision behind the tool roster's missing-tool line.
- [A tool that reaches outside the app never rides the fixed tool list](../decisions/external-effect-tools-never-fixed) — the decision this page's provider-name-bending section produced: settings-gated stability is not the test for the fixed list, reversibility from inside the app is.
- request_tools — the toolbox-lid mechanism (a CORE tool always advertised) that provides recovery when surfacing trims a needed module, letting the Familiar request any module for the next round.
- [The butler](butler) — a single tool, surfaced only on ward-private live turns, that delegates lookups to a small model on its own connection and routes saves straight to code, so those orders never cost a round through the Familiar's own, much larger context.
