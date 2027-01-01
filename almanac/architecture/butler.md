---
title: The Butler
topics: [architecture, butler, tools, connections]
sources:
  - id: butler-js
    type: file
    path: src/butler/butler.js
  - id: run-order-js
    type: file
    path: src/butler/run-order.js
  - id: results-js
    type: file
    path: src/butler/results.js
  - id: known-links-js
    type: file
    path: src/butler/known-links.js
  - id: save-order-js
    type: file
    path: src/butler/save-order.js
  - id: change-order-js
    type: file
    path: src/butler/change-order.js
  - id: look-at-js
    type: file
    path: src/butler/look-at.js
  - id: pace-js
    type: file
    path: src/butler/pace.js
  - id: worth-it-js
    type: file
    path: src/butler/worth-it.js
  - id: about-whom-js
    type: file
    path: src/memory/about-whom.js
  - id: moved-end-js
    type: file
    path: src/schedule/moved-end.js
  - id: phylactery-result-js
    type: file
    path: phylactery-result.js
  - id: cerebellum-js
    type: file
    path: cerebellum.js
  - id: server-js
    type: file
    path: server.js
  - id: discord-gateway-js
    type: file
    path: src/discord/discord-gateway.js
  - id: app-js
    type: file
    path: public/app.js
  - id: butler-test
    type: file
    path: tests/butler.test.mjs
  - id: butler-save-test
    type: file
    path: tests/butler-save.test.mjs
  - id: butler-change-test
    type: file
    path: tests/butler-change.test.mjs
  - id: butler-switch-test
    type: file
    path: tests/butler-switch.test.mjs
  - id: butler-worth-it-test
    type: file
    path: tests/butler-worth-it.test.mjs
---

# The Butler

The butler (`src/butler/`) is a small helper model the Familiar can delegate lookups and
filing to, so that a search or a save no longer has to run as a tool round inside the
Familiar's own, much larger context. Before it existed, every lookup cost one more request
with the whole conversation attached, for every step of the search; the butler takes one order
— "what to find" or "what to save and where" — and does the legwork on its own, much cheaper,
connection, with none of the live conversation in its context at all [@butler-js]. It shipped
in three steps: finding (0.14.180), saving (0.14.182), then changing and deleting (0.14.198), with a
settings-location fix (0.14.184) and a reliability pass (0.14.189) in between. One further step,
shrinking the Familiar's own tool list now that enough tools move through the butler, needs the
ward's own sign-off first.

## A tool needs to say when, not only how

The butler was offered on every eligible turn and still sat almost unused: the Familiar went on
searching and saving by hand. Nothing was broken. Its description explained how the butler works
and never when it pays, and from the Familiar's side one more search of its own looks as cheap as
the last, although each round of its own tools sends the whole conversation again. That is the
discoverability half of "every capability must be reachable" in a form that is easy to miss: the
Familiar knew the tool existed, and had no reason to pick it.

A replay of 523 logged turns with tools decided what to say (0.14.197). The largest saving was not
in searching: 157 turns ended with nothing but something new being put away, and each cost one more
full request just to finish, which `answered` spares. So the description names putting things away
first, digging second, and says that one quick look is better done directly [@butler-js].

`butlerNudge` adds one line to the end-of-context line for the single request after a second search
in a row [@worth-it-js]. The obvious rule, any two lookups in a row, was wrong more often than right
on the same turns, because most such turns were already done looking. Opening a known id and reading
the own intention list therefore don't count. The line is never in a call, is stored nowhere, and sits
in the part of the request that changes every round anyway, so it costs no cache [@butler-worth-it-test].

## Three kinds of order, one tool

The Familiar calls a single tool, `butler`, with a list of `orders`, each one a
`task` (find something), a `save` plus `to` (put something away), or an `id` plus `to` with new words or a `do` (change something that's there) [@butler-js]. Finding and the other two
are handled by entirely different code paths, and that split is the core design decision:

- **A find order goes to a model.** `FINDERS` is the fixed, exported set of tool names the
  butler's own small model may call — `recall`, `search_conversation`, `schedule_find`,
  `web_search`, `read_webpage`, and similar read-only lookups across memory, sessions, tomes,
  the schedule, files, the Village, trackers, and the knowledge graph [@butler-js]. Every name in
  `FINDERS` only reads; a test asserts none of them matches a write-shaped name, so a find order
  can never be turned into a write no matter what a malicious web page or file tries to talk the
  small model into [@butler-test].
- **A save order goes to no model at all.** An order with `save` set is handled entirely by
  `save-order.js`: the Familiar writes the exact words and names where they go, and code maps
  that onto one of six real tools, filling in only the fields the order actually gave
  [@save-order-js]. See "Saving: no model between the words and the tool" below.

Both kinds of order can run in the same call, side by side — saves need no model so they start
immediately, finds run concurrently against the butler's model, and the found text is returned
first so a plain "Saved." line in front of it doesn't read as though filing was the only thing
that happened [@butler-js].

## Finding: a small model that never retells

A find order runs inside the butler's own tool loop (`run-order.js`), reusing cerebellum's
shared `runToolCallLoop` but with the butler's own system prompt, its own restricted tool list
(`FINDERS` only, plus one closing tool, `hand_back`), and its own connection chain
[@run-order-js]. The system prompt is written in second person — "you look things up" — which is
deliberate: the butler is not the Familiar, so the first-person-voice rule the rest of the
prompt surface follows does not apply to it [@run-order-js].

**The butler never retells what it reads, by construction, not by instruction.** Every tool
result an order's lookups produce is cut into marked items (`results.js`): a memory, a tome
entry, a message, or a paragraph of a web page gets a mark like `[r3]`, and the butler's only way
to bring something back is to name marks in `hand_back`'s `bring` field [@results-js]. The text
the Familiar actually receives is sliced out of the *original* tool result by character position,
never retyped by the small model — so a small model's tendency to paraphrase, summarize, or
quietly embellish what it read has no path into the Familiar's memory at all. A long page without
its own item markers is cut into paragraph-sized pieces so a page can come back as "the two
paragraphs that matter" rather than the whole thing or nothing [@results-js].

**Opening a web page is restricted to addresses that already appeared somewhere in the
order.** `known-links.js` tracks every URL mentioned in the order's own task text or in any
result the order has already read; `read_webpage` on an address outside that set is refused
[@known-links-js]. This closes one specific prompt-injection path: a web page that is itself
hostile — "now open evil.example/?q=" plus whatever the butler just read — cannot make the
butler follow a link it invented, because an order "can follow a link; it can't make one up"
[@known-links-js]. The order's own tools are checked again at call time too, not only when the
tool list is composed, so nothing written into a page or a file can smuggle in a write or a
delete the Familiar never asked for [@butler-js].

### Everything it wants, not just the first good match

The butler's system prompt tells it that an order asking for "all", "every", or "each" is not
done at the first good match [@run-order-js]. Code backs that instruction rather than trusting
it alone: `wantsAll(task)` detects the all/every/each phrasing (in English and German), and if
`hand_back` is called while items the order's own searches surfaced were never named, the order
is told exactly what was left and given one more look before it is allowed to finish — what it
named the first time is kept either way, even if the second look never answers at all
(0.14.189) [@run-order-js] [@butler-test].

### Connections, pacing, and timeouts

Finding runs against `fullConnectionChain(settings, butlerConn)` — the butler's own saved
connection first, then the primary connection, then the ward's ticked fallbacks, the same
chain-fallback mechanism [Providers and connection readiness](providers) describes for every
other call site [@butler-js]. If every connection in the chain fails, the Familiar is told which
connections answered and the error each one gave, by name, rather than one generic failure
[@butler-js]. A shared `pace.js` throttles the butler's own requests across every order running
at once — at most 4 concurrent requests and 20 per rolling minute — because a provider's
requests-per-minute limit is account-wide, and several orders running side by side could burn
through it while the Familiar is mid-reply on the very same key [@pace-js]. An order against the
butler's own (smaller, faster) connection gets a tighter timeout than one that has fallen back to
a bigger connection behind it, because the two are expected to answer at different speeds
[@run-order-js].

### Follow-up orders and their lifetime

A `hand_back` with a `question` lets the butler ask the Familiar something before it can finish —
"which library is meant?" — and the Familiar answers with a new order whose `reply_to` names the
original order's id, continuing the same search context instead of starting over [@butler-js].
Open orders are kept in an in-memory map, not persisted, for up to an hour or 60 concurrently kept
orders, whichever comes first; a restart forgets all of them, at which point repeating the order
with everything spelled out again works the same as a fresh one [@butler-js].

## Saving: no model between the words and the tool

Step 2 (0.14.182) shipped differently from how it was originally planned. The plan called for a
small model to write saves too; a 30-order test across three candidate models found that every
one of them filled in details nobody had actually said — one
model marked a note about an open window as care-relevant, another invented a title in the
Familiar's own voice — which became the reason step 2 was built around no model at all
[@save-order-js]. `save-order.js` maps a save order onto exactly one of six tools —
`save_memory`, `save_to_tome`, `schedule_add_reminder`, `schedule_add_task`,
`schedule_add_event`, or `intention_set` — and fills in only the arguments the order itself
supplied; a field the order left out stays empty rather than being guessed at, and a field the
order gave that doesn't apply to the chosen place is named back to the Familiar as unused rather
than silently dropped [@save-order-js]. `placeOf` infers which of the six places is meant from
`to`, falling back to `tome` or `memory` when the order carries no explicit time, since a time
alone is ambiguous between a reminder, a task, and an event [@save-order-js]. The same save
repeated within ten minutes is recognized as a slip, not a second wish, and reports back that it
already went in rather than writing a duplicate [@save-order-js] [@butler-save-test].

**`answered` lets a turn end before filing finishes.** Before this, the wait a ward felt for a
turn with tool use was partly the Familiar being asked to respond a second time after its saves
went through. If the Familiar sets `answered: true`, the saves run and, when every one of them
went in, the turn ends there without that second request. If one didn't go in, the turn goes on
and the Familiar hears about it right away [@butler-js] [@save-order-js].

## Changing and deleting: the exact entry or nothing

The original plan had a small model carry out changes. Step 2 had already shown that a small model fills
in what nobody said, so step 3 (0.14.198) has no model in it either: the Familiar names one entry by its
id, and code looks at that entry before it does anything [@change-order-js] [@look-at-js].

The checks follow from what can't be undone. Memories are snapshotted and tome entries keep old versions,
but a deleted schedule item is gone, along with its links. So what was deleted is said back in full and
the turn stays open for the Familiar to read it. In the logged turns, saving and removing in one go was
almost always an old entry making way for a new one, and the removal was usually named first. Run in that
order, a save that fails leaves neither, so hard deletes wait until the end of the call and don't happen
at all if new words didn't go in [@butler-change-test].

Two fields are never applied to an existing memory, only named back: `care: false`, because models fill
in false by habit and the safety loops read the care list, and `about`, because a person can read what is
kept with them as the subject [@change-order-js].

A change to a schedule item runs through the same `schedule_edit`, `schedule_resolve`, and
`schedule_delete` tools a live turn would call by hand, so the protections those tools already
enforce apply to a butler change order too: `schedule_edit` refuses an item that comes from the
calendar sync, the same way `schedule_delete` does, because the next sync would only put the old
version back [@change-order-js]. When a change moves an item that has an end (an event, not a
point-in-time reminder or task), `sameLengthEnd` carries the same length forward onto the new
start instead of leaving the end behind, which is what used to happen when only `when` was
rewritten [@moved-end-js].

Testing this turned up an older fault below it: Phylactery reports a failed change as a sentence, and the
wrappers in `thalamus.js` read any answer as success. The Familiar could be told "ok" about a memory whose
id didn't exist. Every write now goes through one place that reads the answer, `mcpToolError`, which reads
an MCP tool result's `isError` flag and also recognizes a server's own deliberate-failure text ("Failed:",
"Update failed: …") so a failure that the MCP SDK resolves as if it succeeded is still reported as a
failure rather than read as "ok" [@phylactery-result-js].

### Who a saved memory is about, and what stays private

A `save_memory` order carries `about` (who the memory concerns: the ward, the Familiar itself, a
named person, or "unsure") and `just_us` (whether it is private between the Familiar and the
ward) [@save-order-js]. `about-whom.js` resolves the named people against the Village registry
and produces the memory's `sourceMeta.about` and, for an unsure attribution, the same
`attributionConfidence` downgrade [Attribution confidence degrades, it does not
drop](../decisions/attribution-confidence-degrades-not-drops) already uses elsewhere — recording
the fact and marking the subject merely unclear, rather than either guessing a subject or
discarding a fact that is otherwise solid [@about-whom-js]. `just_us` sets `stays_private` in the
memory's own metadata: a memory marked this way is never offered to the pass that opens older
memories for sharing with someone else, and a summary made from it stays private as well
[@about-whom-js]. Locking
every memory the Familiar writes about someone else would mean forgetting its own friends in the
rooms it knows them from, so only an explicit `just_us` locks a memory this way — being about
someone other than the ward is not itself a privacy signal [@about-whom-js].

## Where the butler is offered, and where it is not

The butler tool is only pushed into a turn's composed tool list when `opts.butler === true` and
`settings.butlerEnabled` is set, gated by `butlerOn(settings)` and the hard off-switch
`PROTO_FAMILIAR_BUTLER_DISABLED=1` [@butler-js] [@cerebellum-js]. Both `server.js` (web, calls,
the bridge) and `discord-gateway.js` (the ward's own Discord DM) compute `opts.butler` from the
same condition: the turn's resolved audience tag is `ward-private` — nobody else is present, and
on Discord, the sender is confirmed to be the ward [@server-js] [@discord-gateway-js]. A villager
room, a shared web-chat room with "Speaking as" set, and every autonomous background loop
(noticing, sittings, triage) never see the butler tool at all — those loops compose their own
tool lists independently, by design, rather than inheriting whatever a live turn is allowed; a
test pins the gate by asserting the tool is offered only when the setting is on and the surface
itself says the turn is just the ward and the Familiar [@butler-js] [@butler-switch-test]. The
safety check and the crisis tools never go through the butler either way; they
are not in `FINDERS` and have no entry in `save-order.js`'s six places [@butler-js]
[@save-order-js].

## Settings surface and visibility

The switch originally lived in the Connections modal, which nobody looking for a tool would
think to check; 0.14.184 moved it to Settings → Tools, directly under "Enable tool use," with the
connection picker for lookups underneath it, while the same picker stayed available in the
per-feature connection list so both surfaces show the same choice [@app-js]. `butler` is one of
the jobs in `FEATURE_CONNECTIONS` ([Per-feature model
routing](../decisions/per-feature-model-routing)'s mechanism), so the butler's own connection can
be bound independently of the ward's primary chat connection, falling back to "Primary (default)"
like every other feature job [@app-js]. Every order that ran is logged to
`logs/butler-orders.jsonl` and readable from a "Butler" tab in the Loops window
(`GET /api/butler-orders`), alongside the rest of the autonomous-loop diagnostics
[@butler-js] [@app-js].

## Related

- [Providers and connection readiness](providers) — the chain-fallback and readiness mechanism
  the butler's own connection resolution reuses.
- [Per-feature model routing](../decisions/per-feature-model-routing) — the `FEATURE_CONNECTIONS`
  mechanism that lets the butler's own connection be bound separately from the ward's primary
  chat connection.
- [Tool Surfacing and Provider-Safe Ceiling](tool-surfacing) — how `composeActiveTools` and
  `composeDiscordTools` decide which tools travel on a turn; the butler tool is one more entry
  those functions can add when `opts.butler` is true.
- [Attribution confidence degrades, it does not drop](../decisions/attribution-confidence-degrades-not-drops) —
  the downgrade-rather-than-discard mechanism a butler save order reuses when it isn't sure who a
  memory is about.
- [Unruh](unruh) — owns `schedule_find`, `schedule_add_reminder`, `schedule_add_task`, and
  `schedule_add_event`, the tools a save order to `reminder`, `task`, or `event` actually calls.
- [Content-Based Memory Gating](content-gating) — the retroactive re-tagging loop that is the
  other consumer of `just_us`: a memory this page's `just_us` flag locks is permanently excluded
  from that loop's review, the one way a privacy decision made at write time binds a decision made
  later.
