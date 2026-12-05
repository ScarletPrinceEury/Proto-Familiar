# Fix plans for the open known issues

These plans cover the open entries in `docs/known-issues.md`. Each plan went
through the same loop:

1. Evaluate the problem, with evidence from the code and the logs.
2. Draft a fix.
3. Check what the fix touches and how it changes it. Look for ways it could
   break the architecture, break immersion, or make Familiar harder to use.
4. Adjust the plan for what the check found. Changes to other parts of the
   system get the same check.

Steps 3 and 4 repeat until the plan holds up. Each section shows its passes,
because several findings changed the plan. Sometimes the cause turned out to be
somewhere other than where the issue entry put it.

**Status:** everything here is built except D2, plus B's item 7 (dropped
calls), which stays a watch item because there's still no evidence of it. D2's
measuring pass is done and its build plan (D2.1–D2.5) is built, 0.14.129 to
0.14.133; what's left is measuring again after some weeks of use. Plans marked **ward sign-off** touch a path
CLAUDE.md reserves for the ward.

| # | Cluster | Known-issue entries | Sign-off | Status |
|---|---------|---------------------|----------|--------|
| B | A turn's record survives whatever happens to the turn | web loses the human's message; web retries a turn whose tools ran; tool calls dropped on other finish reasons; the time anchor read as an empty message | no (shared turn machinery) | built 0.14.106; item 7 watched |
| C | Privacy of what leaves a private room | the relayed legal name; web memorization always "my human's own room" | **ward review** (C1); **ward sign-off** (C2) | C1 built 0.14.110; C2 built 0.14.122 |
| A | The Familiar can check its own work | can't read identity files mid-turn; duplicate headings; quiet "ok" results; recall cut mid-word; no tome edit/delete; rules outlive their cause; confabulation | no | A1–A4 built 0.14.112–0.14.116; A5 built 0.14.117–0.14.118 |
| D | Intentions fire and get followed through | intentions not reliable; intention architecture too weak; next-contact intentions never come back | **ward sign-off** (noticing) | D1 built 0.14.121; D2 built 0.14.129–0.14.133 (measuring next) |

They were built in the suggested order: B, C1, A, D1, C2. B came first because
pass 1 found a bug that affected every Discord turn that used tools (see B.1).

Two entries need no plan. "Older tome notes count as general:sensitive" is
working as designed. "The Familiar can't start a Claude Code session" is a
planned feature, not a defect.

---

## B. A turn's record survives whatever happens to the turn

### B.1 The problem, as the evidence shows it

The entries describe two web symptoms: a lost human message, and a retry that
re-runs tools. Reading the code and the turn log (`logs/turn-tools.jsonl`)
showed one gap underneath both, and it covers every surface: **a tool round is
recorded only if the turn finishes.**

- **Web** (`public/app.js` `doStreamingRequest`). The human's message, the tool
  rounds and the reply are all pushed into `state.messages` together, at commit.
  A turn that never commits loses all three. On the server, if the browser goes
  away, the stream loop returns right after executing a round's tools
  (`server.js`, `if (clientGone()) return;`). The tools ran, and nothing ever
  records them.
- **Voice** (`src/voice/voice-call-server.js`). The voice server stores only
  `turnMessages(transcript, reply)`. The `_toolRounds` that `/api/chat` returns
  are thrown away, even on a turn that finishes. The turn log has a voice turn
  where the caller left after three `relay_message` calls had gone out. No
  record of those sends survives in the session.
- **Claude Code bridge** (`src/bridge/claude-code-bridge.js`). It does store
  rounds, through its own copy of the message shape (`bridgeTurnMessages`),
  but only after the reply arrives. A failed bridge turn loses them too.
- **Discord** (`src/discord/discord-gateway.js`). `deliverReply` appends only
  the reply. A Discord turn's tool rounds are never stored, finished or not.
  This is the bigger bug:
  - `collapseToolTurns(…, { records: true })` has nothing to build "[App
    record of that turn …]" from.
  - The "[Last turn …]" anchor line never appears on Discord. It's built from
    `session.messages` plus a placeholder for the current message, but the
    current message was already saved into `session.messages` before the
    model call. So it finds no previous turn and returns nothing.
    *(The first draft of this plan said the line reported "no tools used".
    Building the fix showed it is missing entirely.)*

  The 0.14.76 fix for confabulation (plain records of what actually ran) has
  never worked on Discord, and most turns in the log are Discord turns. A
  deadline-abandoned Discord turn after `save_memory` and three
  acknowledgements is in the log too; its tool record is lost the same way.

Retry evidence: since 0.14.74 started logging client attempts, no retry has
happened. The damage the entry describes (an identity section appended to two
files) came from before that. The retry policy is still unsafe, and it fires
whenever the connection drops after tools ran.

Dropped calls: the two rounds logged `dropped: true` are both at round 20 —
the round cap working as designed. No call has been dropped because the finish
reason was something other than `'tool_calls'`.

Time anchor: `replyFromReasoning` hasn't recurred since it started being logged.

### B.2 Plan, first draft

The server journals each turn into the session log as it goes, using
`writeSessionLog(…, { merge: true })`, which already unions messages by id:

1. The human's message is written before the model call.
2. Each tool round is written as soon as its results are back.
3. The reply is written when it lands.
4. If the turn ends after tools ran and no reply was written, an app note is
   written instead.

On the web, the client keeps writing too. A retry after tools ran is refused
by the server.

### B.3 Pass 1: what it touches, and what could break

- **Two writers, one turn.** Web, voice and the bridge all write their own
  session logs. If the server journals the same turn, union-by-id only stays
  clean if both writers use the **same ids**. Today the client gives tool-round
  messages fresh ids (`generateId()` in `attemptStreamingOnce`). That would
  produce two copies of every round.
- **Order.** `mergeMessages` splices extras in by timestamp. Voice stamps the
  user message and the reply with the same end-of-turn time
  (`turnMessages(…, { at })`). Journaled rounds have earlier times, so they
  would land *before* the user message. `lastTurnRecord` would then credit the
  tools to the previous turn.
- **The poller.** `pollSessionDelta` holds off only while the typing
  indicator shows, and the indicator hides as soon as the reply starts
  streaming. Mid-turn, the poller would fetch the server's journaled rounds,
  push them into `state.messages` and re-render. At commit, the client would
  push its own copies. That's a double render, and a double entry, because
  `push` doesn't dedupe.
- **Utility calls.** Not every `/api/chat` call is a turn: the handoff
  summary, guide chat and others aren't. Journaling them would put fake turns
  in the conversation.
- **No session id without tools.** The client sends `sessionInfo` only when
  tools are enabled (`toolLoopPayload`), so a tools-off chat would never
  journal.
- **Privacy of stored rounds.** Discord rooms would now store tool results.
  Records carry up to 60 characters of a result (`resultLabel`). In a shared
  room, a later turn would re-read part of a result the Familiar never said
  aloud, and the room's audience may have changed since. That would be a new
  way content reaches a room.
- **What the app note says.** It's text the Familiar reads, so CLAUDE.md
  recorded error #6 applies: plain facts, the app owns app problems, no
  verdict.

### B.4 Adjustments after pass 1

- **One shared builder.** A new module, `src/sessions/turn-record.js`, mints
  every id and builds every message for a turn:
  - `userTurnMessage`, `toolRoundMessages`, `replyMessage` and `cutOffNote`.
  - Each message carries the turn's `turnId`, so a turn's messages are findable
    in any log, even after a restart.
  - `createTurnRecorder({ write })`. Each surface supplies its own `write`, so
    there is one writer per session per surface, never two writers racing.
- **An explicit turn envelope.** A caller opts in by sending
  `turn: { sessionId, turnId, userMessageId, userTimestamp, replyMessageId }`.
  - The web client generates all of these at send time and always sends the
    envelope, tools or not.
  - The server builds the tool-round messages, ids included, and sends the
    stored objects themselves in `_toolRound.messages`. The client stores them
    verbatim and keeps no builder of its own, so the shape lives only in
    `turn-record.js`.
  - Every party then shares every id, so the union never duplicates. Ordering
    uses the client's real user timestamp.
  - Utility calls send no envelope, so they never journal.
- **The server's record is canonical for `/api/chat` callers.** The
  non-streaming response returns `_turnRecord`, the messages the server wrote.
  Voice and the bridge push exactly those instead of building `turnMessages`.
  That fixes both the voice ordering and the voice "rounds thrown away" bug.
  After a failed turn, voice re-reads the log tail so its in-memory history
  includes what the server recorded.
- **Discord is its own single writer.**
  - `runToolCallLoop` gets an awaited `onToolRound(round)` hook. It runs after
    the results come back and before the next round.
  - Discord's recorder appends to `session.messages` and calls its existing
    merge writer, the same pattern it already uses for persisting the human's
    message first.
  - `deliverReply` appends the reply as today.
  - The deadline, abandoned-turn and error paths after a round call
    `recorder.cutOff()`.
- **The poller.** It skips while an explicit `_turnInFlight` flag is set
  (cleared in `sendMessage`'s `finally`). The commit pushes only ids it doesn't
  already have.
- **Records in shared rooms name the calls only.**
  `collapseToolTurns(messages, { records: true, recordResults })`:
  - `recordResults` is true only for ward-private history.
  - Shared rooms get "I called recall (ok), relay_message (failed)" with no
    returned text.
  - The same applies to web sessions with others present (`sessionAudience`).
    Nothing new reaches a room.
- **The app note, plainly.**
  - Stored as `{ role: 'system', kind: 'app-note', id: 'cutoff:<turnId>' }`.
  - The text: "[App note: that turn ended before my reply reached my human.
    The tools above had already run.]"
  - It's neutral by design: the server can't tell a closed tab from a dropped
    connection, and it doesn't need to.
  - The deterministic id means a note the server and the client both write
    merges into one.

### B.5 Pass 2: checking the adjustments

- **A retry when no tools ran** (empty reply, failure before any round) stays
  safe and keeps working as today. The server knows whether tools ran; the
  client only knows what reached it. So the retry check lives on the server:
  - A request whose `turnId` already has journaled rounds is answered with
    `_turnAlreadyRan: { messages }` instead of running again.
  - A fallback connection gets the same answer.
  - The client then reconciles and shows the app note and the "Go on" offer.
- **The human sends a second message mid-turn.** `sendMessage` aborts the
  in-flight request. Today that drops the first message entirely; now it
  stays. The aborted turn's rounds are journaled, but the new turn's history,
  built from `state.messages`, doesn't have them yet. So the server unions in
  journaled turn messages from the session log's tail when they're missing from
  the incoming history.
  - Only messages carrying a `turnId` are unioned, and only from the last 50
    messages.
  - A plain message the human deleted in the UI can never come back this way.
- **A partial reply** the human already read is recorded as an assistant
  message with `cutOff: true`, followed by the note. The Familiar's history
  then shows what it actually said, cut where it stopped.
- **The web UI.**
  - The human's message appears and stays, even if the turn fails.
  - An app note renders as a muted one-line divider. It has no copy or speak
    buttons, and memorize and export skip it the way they skip tool plumbing.
  - The "Go on" offer reuses the round-cap pattern (`offerContinueRounds`). It
    sends a visible, honest user message as a fresh turn.
  - An unanswered message with no tools behind it gets a "Try again" button.
    It re-sends with the **same** envelope, so the server dedupes the message
    and refuses if tools ran after all.
  - Automatic retry after tools ran is gone, which costs one click in a rare
    case. That's the right trade: the old behaviour repeated memory writes and
    identity edits.
- **Reload.** `loadPersisted` reads localStorage, which now has the human's
  message from the moment it was sent. If the last message is unanswered, one
  fetch of the log tail picks up whatever the server recorded. The poller
  converges anyway, because it dedupes by id.
- **The ward's unified session.** Discord DM turns now carry tool rounds, so
  the web view shows tool blocks for things the Familiar did on Discord. That's
  a visible change, and it's in line with "no hidden conversations".
- **Memorization.** Memorization and the deliberation readers already skip
  `role: 'tool'` and carriers. They also need to skip `kind: 'app-note'`. That
  is a one-line filter, and it gets a test.
- **Session size.** Discord logs will grow by their tool results, as web logs
  already do. Record it as a watch item rather than capping now: a cap would
  have to be applied identically on the web, which keeps the full results.
- **Threat scoring and the safety paths** are untouched: scoring order doesn't
  change, and the human's message now persists earlier, which only helps the
  readers.

### B.6 Final plan

1. **`src/sessions/turn-record.js`** (new), with the pieces from B.4 and pure
   tests.
2. **`/api/chat`**, in both the stream and non-stream loops:
   - accept the envelope;
   - persist the user message before the model call;
   - journal each round **before** the `clientGone()` check;
   - write the reply on success;
   - `try/finally`: write the cut-off record and note if the turn began, tools
     ran and no reply was written;
   - answer a repeat request whose turn already ran tools with `_turnAlreadyRan`;
   - union journaled turn messages from the log tail into the incoming history;
   - send the stored messages in `_toolRound.messages` and `_turnRecord`.
3. **The web client**, as in B.4 and B.5:
   - persist-first;
   - the envelope;
   - store the server's round messages verbatim;
   - no retry or fallback after tools ran;
   - the in-flight flag for the poller;
   - reconcile on failure and on load;
   - the app-note renderer;
   - "Go on" and "Try again".
4. **Voice and the bridge** send the envelope, adopt `_turnRecord`, and re-read
   the tail after a failure. `bridgeTurnMessages` goes away. The web client,
   the bridge and the new module each built the same message shape; after
   this, only `turn-record.js` does (CLAUDE.md, "no copy-paste of substantial
   logic").
5. **Discord**:
   - the `onToolRound` hook in `runToolCallLoop`;
   - a recorder in `handleTurn`;
   - `cutOff` on the deadline, abandoned-turn and error paths.

   This fixes the false "no tools used" line.
6. **`collapseToolTurns`** gets the `recordResults` option, set per room at
   every live boundary.
7. **Dropped calls.** No change to the `'tool_calls'` gate, because there's no
   evidence and running partial arguments is a real risk. *(Built as: no
   change. The draft also stored such calls as not-run, so the next turn would
   say "my reply asked for X but it didn't run". Building it showed a stored
   round counts as "tools ran", which would block a safe retry of a turn where
   nothing ran. It stays a watch item with the evidence in known-issues.md.)*
8. **Known issues.** Close the time-anchor entry, since it didn't recur after
   logging began.
9. **Tests**, each one watched failing first:
   - A pipeline test per surface: web stream, web non-stream (voice/bridge
     shape) and Discord. Each runs a two-round turn through the real loop with
     a stubbed provider, kills it after round 1, and asserts that the human's
     message, round 1 and the note are in the log.
   - The next Discord turn's anchor says round 1's tool ran.
   - A retry of the same `turnId` gets `_turnAlreadyRan` and never calls a tool.
   - The poller doesn't double a round.
   - A shared-room record carries no result text.
10. **Docs.** `docs/architecture.md` (the turn record, the data flow), the
    Manual tome (what the human sees on a cut-off turn), and moving the
    known-issue entries out.

**Surface matrix (RULE C):**

| Surface | Status |
|---------|--------|
| Web live turn | wired |
| Web tool rounds | wired |
| Voice (web call and Discord voice) | wired, via the envelope |
| Claude Code bridge | wired, via the envelope |
| Discord ward | wired |
| Discord villager / ambient | wired, records name calls only |
| Background loops | N/A: no session log; noticing keeps `toolsCalled` in its event log |

**Confidence:** high. The design leans on two things that already exist and
are tested: union-by-id merges, and the Discord persist-first pattern. The
risky parts (two writers, ordering, the poller) each have a specific test.

---

## C. Privacy of what leaves a private room

### C1. The relayed legal name

#### C1.1 The problem

A referral code that was the ward's full legal name in handle form went to a
group channel through `relay_message`. The issue entry's causes are confirmed
in the code:

- `relay_message` checks only `searchRestricted`, which looks for stored
  restricted memories in the draft. The name was stored nowhere, so nothing
  could match it.
- The `message` parameter's description asks for "Concrete and complete".

Pass 1 also found that **the relay skips the semantic outgoing filter**
(`filterOutgoingReply`) that every non-ward Discord reply goes through. It
wouldn't have caught this name either, since it checks the draft against
stored content, but the gap is real.

#### C1.2 Plan, first draft

1. Prompt wording.
2. A heuristic tripwire for name-shaped and code-shaped tokens on every
   message going out to others.
3. A ward list of protected strings.

#### C1.3 Pass 1

- **The heuristic in live room replies would misfire.** People share game
  handles, room codes and booking numbers on purpose. Holding a live reply on
  a heuristic hit leaves a room unanswered, which reads as the Familiar
  ignoring people. Redacting mid-reply ("[held back]") breaks the flow too.
- **Overriding.** If the ward explicitly asks for a detail to be passed on,
  the heuristic needs a way through that the Familiar can reach. The protected
  list must not have one: it's the ward's hard line.
- **Where the list lives.** It holds things like the legal name, so it must
  never be injected into a prompt. The model doesn't need it to avoid sharing
  in the common case, and putting it in context is itself exposure. It lives
  in `settings.json`, which is git-ignored, and only code reads it.
- **Name variants.** "First Last" leaks as `First_Last01`, `First.Last`,
  `FirstLast` or `first-last`, so the matcher must expand those shapes.
- **The example in `relay_message`'s `to` parameter** uses a real-looking
  personal name. It should be a neutral placeholder.

#### C1.4 Adjustments, and pass 2

- **Two strengths of check.**
  - The protected strings, with their variants, are checked on **every** path
    going out to others: `relay_message`, Discord `deliverReply` for non-ward
    rooms, warm reach-outs to villagers, and voice replies in shared rooms.
    They're exact and listed by the ward, so false positives are near zero.
  - On a hit, a relay is held. A live reply gets the string replaced with
    "[a private detail I keep between us]", and the next turn's record says
    so. The ward's own room is never checked.
  - The **heuristic** (name-weld shapes matched against the ward's and the
    villagers' known names, long letter-digit codes, referral and invite URLs)
    runs **only on `relay_message`**. Relaying is the deliberate act of
    carrying the ward's material to someone, and there a confirm step is cheap.
- **On a heuristic hit,** the relay is held and the Familiar gets a plain
  result: "Held: the message has `X`, which looks like a name built into a
  handle. I can send it without that, send it to my human's DM instead, or
  send it as written if my human asked for that exact detail
  (`confirm_detail: true`)."
  - The ward gets a mirror of every hold.
  - The Familiar can obtain `confirm_detail`, because it's an argument on the
    same tool, so this meets the reachability rule.
  - Protected strings can't be confirmed past: "My human listed that as never
    leaving our private conversations — they can send it themselves."
- **The relay also runs `filterOutgoingReply`.** That's one extra LLM call on
  a rare action, and it gives parity with every other non-ward message.
- **Prompt wording** for `relay_message`'s `message` description and
  `buildVillagePresenceBlock`, positive first, per the research notes in
  CLAUDE.md: "A message to others carries what they need in order to answer,
  in my own voice. Codes, ids, links, contact details, and anything shaped
  like a person's full name stay out unless my human asked me to pass on that
  exact detail." "Concrete and complete" stays, scoped to the ask itself.
- **UI.** A "Never leaves our private conversations" list in the Knowledge
  editor. It's ward-only, shows the variants it will match, and follows the
  ⓘ-hint pattern. It needs no console twin: no console command exists for it.
- **Pass 2 check.** The tripwire only tightens, so no villager sees more than
  before. Immersion holds: a live reply in a room still goes out with one
  phrase swapped, and the Familiar is told plainly. A relay hold costs one
  extra round only when there was a hit. The graceful-degradation rule holds
  too: the tripwire never throws into the turn, and if it fails, a relay
  fails closed (held) while a live reply passes through. A failed check
  holding a live reply would silence a room, which is the worse failure.

#### C1.5 Final plan

1. **`src/village/outgoing-tripwire.js`** (new, pure):
   - `protectedHits(text, list)` with variant expansion;
   - `relayShapeHits(text, { knownNames })`.

   Tests cover the variants, plus true negatives such as ordinary handles and
   times.
2. **Wiring:** `relay_message` (heuristic, protected, `filterOutgoingReply`,
   `confirm_detail`), `deliverReply`, the reach-out relay and the voice
   shared-room reply (protected only).
3. **The `privateIdentifiers` setting** (server-side, never synced into any
   prompt) and its Knowledge-editor UI.
4. **Prompt wording** for `relay_message`, plus a neutral example name for
   `to`.
5. **The Manual tome:** what a hold looks like, and where the ward's list is.

**Ward review:** the prompt wording and what the live-reply swap says. This
isn't one of CLAUDE.md's ward sign-off paths, but it governs what reaches
other people.

#### C1.6 What the ward changed, and what was built (0.14.110)

- **No `confirm_detail`.** The ward pointed out that an override the
  Familiar can reach is one a prompt injection can reach too. A held relay
  now waits for the ward alone: the chat notice's **Send it as written**
  button, or `!send <id>` / `!held` in their Discord DM (console↔UI parity).
  The Familiar can only send a new version without the flagged bit. No
  decision model is needed: code finds the shapes, the ward decides.
- **"[private]"** is the live-reply stand-in, chosen over holding the reply
  (a silent room) or dropping the match unmarked (a broken sentence).
- **The "extra filter call" on relays was already there.** Pass 1 said the
  relay skipped `filterOutgoingReply`; on a closer read it runs the same
  restricted search at the same threshold, and lacks only the rewrite loop,
  which for a relay is worse than holding and telling. So no extra call.
- **Two gaps found while wiring:** the raw non-stream `/api/chat` path had no
  outgoing filter, and warm reach-outs to villagers had no outgoing check.
  Both go through the gates now (`gateRoomReply`, and the restricted search +
  list swap in `deliverVillagerReach`). The filter's rewrite caller moved to
  `callProviderChat` (RULE A).
- **Wording** (ward-approved, casual): the `message` parameter, the hold
  result the Familiar gets, and the ward's notice.
- **Not done:** the presence block's "what stays out" line, and the web chat
  with others present (it streams, so neither gate runs there).

### C2. Web memorization tags every web session as "my human's own room"

#### C2.1 The problem

`buildMemorizePayload` always sends `audienceTag: 'ward-private'`. Confirmed:
the web session log stores no room at all, and `/api/logs` treats a missing
tag as ward-private. So a fact about the ward from a shared web chat is tagged
`ward-content-gated`, which every room whose grants cover its topic can see.
The entry's alternative was "within that room's circle".

#### C2.2 Plan, and pass 1

The first draft: the server derives the tag with `audienceTagFor(sessionAudience)`.

Pass 1 found that the room can change mid-session, as people join and leave.
One tag per session would either loosen facts said while the ward was alone
(tagging them for the circle) or keep today's behaviour.

#### C2.3 Adjustment

- The B journal stamps each user message with `audienceTag`, the room at the
  time it was sent. It derives this on the server with `audienceTagFor`, the
  same way `/api/chat` does.
- The memorize enqueue splits a session slice into runs of the same tag, and
  each run is extracted with its own tag. This is a pure split function with
  tests.
- Legacy messages with no tag stay ward-private, which is today's behaviour.

Pass 2: this depends on B (the per-message stamp), so it comes after B. The
memory sweep reads the same logs, so it gets the same split.

**Ward sign-off:** this decides which circles can see what the ward said in a
shared web chat. It's the same class as content gating (CLAUDE.md), so it
needs the ward's decision: the room's circle, or keep content-gated.

**Shipped 0.14.122 (ward decision 2026-11-01: the room's circle, as on
Discord), together with the rest of the shared web chat:**
- The stamp is written by the turn record (`begin()`, from `rec.meta.audienceTag`)
  and is server-owned: the page's saves can't wipe it (`keepServerOwned` in
  `mergeMessages` and `appendSessionMessages`), and `collapseToolTurns` strips it
  before any provider.
- Pass 1 had the split at enqueue; that would have broken the per-day coverage
  ledger (one job per date). The split runs in the worker instead
  (`processJobByRoom`: one `processJob` per room run, each starting where the
  last ended, so coverage still adds up to the day).
- `/api/memorize` gets the page's copy, which has no stamps; `withStoredRooms`
  puts them back from the log.
- **C1's streaming gap, closed:** a room with someone else in it never streams;
  the page asks for a whole reply, and a stream request there gets 409
  `_streamRefused`.
- **Hand-over** (ward decision): "Speaking as" stays on the other person until
  "Me again" or 10 quiet minutes, with a banner, and adds them to "who's here".
  Found on the way: picking someone used to leave "who's here" alone, so the
  reply drew on the ward's whole private context while they read it.
- **Still open:** the presence block's "what stays out" line; a walk-in
  "discreet mode" (blur or decoy chat; decisions in progress); a failed village
  read falling back to ward-private (logged in known-issues for the ward).

---

## A. The Familiar can check its own work

### A1. Identity: reading a file, and edits that can't duplicate

#### A1.1 The problem

There's no tool that reads an identity file. Within a turn, the Familiar sees
only the identity loaded when the turn started. `rewrite_identity_section`
duplicated a section when the new body included the section after it. And
`delete_identity_section` removes every section with a matching heading.

The code confirms all of it (`phylactery/src/phylactery/identity.py`):

- `_rewrite_section` and `_delete_section` both use `subn`, so they act on
  **every** heading that matches.
- A section ends at the next line starting with `#`, of any level, whether or
  not a space follows.

#### A1.2 Plan, first draft

- Treat sections by heading level, so a section includes its subsections.
- Refuse duplicates.
- Add a read tool.

#### A1.3 Pass 1, checked against the real files

Counting heading levels in the live identity store (read-only, no content
read): every file has **one level-1 title** and level-2 sections, and none has
level-3 subsections.

Level-aware sections would make the `#` title a section that *contains the
whole file*. Rewriting "My Identity" would then replace everything. The first
draft would have caused exactly the data loss it was meant to prevent, and it
helps nothing here, because no subsections exist.

**Adjustment:** keep "a section runs to the next heading", and tighten the
stop to real headings only (`^#{1,6}\s`).

#### A1.4 Plan after pass 1, and pass 2

- **`read_identity_file(category, filename)`**, a new Phylactery tool
  (`identity.read_file`). It returns:
  - the current content;
  - its size against the file's budget share (reusing `identityBudgetNote`);
  - an outline of its headings, numbering any duplicates, e.g. "Tone (1 of 2)".

  It goes in the core set beside the edit tools, which have been core since
  0.14.75. It runs only in ward-private conversations, like `list_care_facts`:
  ward files are private, and on a shared turn it refuses plainly.
- **Rewrite** refuses when:
  - the new body contains a heading the file already has outside the section
    being replaced ("…it already has '## B' below. I can rewrite B on its own,
    or leave it out of this one."); or
  - the heading appears more than once and no `occurrence` was given.
- **Delete** refuses on duplicates without `occurrence` and names the count.
- **The Familiar can supply `occurrence`**, because the read tool's outline
  numbers duplicates. The argument is reachable.
- **Results say what happened** instead of a quiet "ok".
  - Rewrite: "Rewrote 'Tone' in self/my_persona.md (now 8.4k chars, 92% of
    its share)."
  - `update_identity`: "Added 312 chars at the end of self/my_wants.md, under
    '## Things I'm curious about'." This is where a misplaced append shows.
  - Every edit result ends: "read_identity_file shows it now."
- **`remove_from_identity`'s not-found message** becomes: "That passage isn't
  in self/X as quoted. It may already be gone (read_identity_file shows the
  file now), or the quote differs from the file." Plain facts, per CLAUDE.md
  #6.

**Pass 2:**

- The tools are core, so this adds about one tool schema per turn, which is
  acceptable.
- Python owns the heading parser, so rewrite, delete and the outline can't
  drift.
- The auto-snapshot stays before every edit.
- On immersion: the read tool lets the Familiar check its own work, which
  ends the "re-cut it four times with different quotes" loop the issue
  describes.

#### A1.5 Final plan

- Phylactery:
  - `identity.read_file`;
  - an `occurrence` argument on rewrite and delete;
  - the duplicate and included-heading refusals;
  - the tightened heading stop;
  - pytest coverage, including the H1 file shape that pass 1 found.
- Thalamus wrapper, then the executor and tool definition in first person.
- Result texts as above.
- The Manual tome entry, and the "self-made rules" known issue updated.

**Built (0.14.112).** Also found on the way: `appendIdentity` called the MCP
tool raw and ignored its answer, so a failed append (Phylactery returned a
"Failed: …" string) came back as ok. `identity_append` now returns a dict,
and the wrapper reads it. The read tool is refused in any room that isn't
the ward's own (`ctx.wardPrivate === false`, so the web chat with others
present too, not only Discord rooms). Edit results report the file's size;
the category-against-budget line lives in the read, where it's useful,
rather than on every edit.

### A2. Write results say what happened

#### A2.1 The problem

`quietOk` collapses every write's success text to "ok". Its comment gives the
reason: the text "recurs every turn the transcript survives". That stopped
being true in 0.12.4, when `collapseToolTurns` began dropping tool results
from history. Only the current turn's rounds see a result now, and later
turns see a 60-character record. So the reason no longer holds — a harness
version of "rules outlive their cause".

#### A2.2 Plan, and pass 1

- **Plan:** render a quiet result as `ok: <full text>`, plus the id when there
  is one.
- **Pass 1:**
  - The record line built from it still says "ok", because `resultLabel`
    matches `^ok`. The next turn's record stays short while this turn sees the
    fact. That's the right split.
  - Cost: about 20–40 tokens per write, within one turn only.
  - Tests that assert a bare "ok" need updating. Failures stay loud, so the
    contract that quietOk is used for success only holds.

#### A2.3 Final plan

- Change `renderToolResult` and update its doc comment.
- Retire the `PROTO_FAMILIAR_QUIET_TOOLS_DISABLED` escape hatch, since the
  full text is now always there.
- Tests.

**Built (0.14.113).** `quietOk` was renamed `okResult`, since it isn't quiet any more and the old name would mislead the next reader. Rendering: `ok: <text>`, the id added only when the text doesn't already carry it, a bare `ok` for an empty success.

### A3. Recall results cut mid-word

#### A3.1 The problem, and pass 1

The issue names the `recall` tool. Pass 1 found **five consumers** of the same
`excerpt: content[:300]`:

- the `recall` tool (two sites);
- the **always-injected memory block** in `thalamus.js`;
- pondering's grounding;
- server endpoints;
- tome-graduation dedup.

So the automatic memory block on every turn shows cut-off facts too. Fixing
it at the recall tool would leave the most-read surface broken. That is the
root-cause class CLAUDE.md warns about: a fix applied to one surface.

#### A3.2 Plan

- Build the excerpt **at the source**. A Python `excerpt()` in Phylactery
  mirrors `src/util/excerpt.js`: start and end, cut at word boundaries, with
  the same marker.
- One shared fixture file of input/output pairs is run by both the Node and
  the Python tests, so the two can't drift. This is the same pattern as
  `content_gate.py`.
- Results gain `truncated: true` and `chars`.
- The `recall` tool appends "(read_memory_by_id <id> shows all of it)" to a
  cut result.

**Pass 2:** the marker already reads as "cut for length", not as an
unfinished fact. Consumers that slice again (tome-graduation's `.slice(0,160)`)
switch to `excerpt()`.

**Built (0.14.114).** The fixture was generated from the Node excerpt and
caught a real drift at once: Python's `$` also matches before a trailing
newline, so a cut ending on a newline picked a different word. The Python side
anchors on `\Z`. Lengths are characters in both; the fixture stays in the
basic plane, where JavaScript's UTF-16 length and Python's agree. The
consolidate report's 120-char sample moved to `excerpt()` too.

### A4. Tome entries can be edited and deleted

#### A4.1 Plan

`edit_tome_entry({ tome, entry, content?, title?, keywords? })` and
`delete_tome_entry({ tome, entry })`. `entry` accepts whatever `read_tome`
shows (alias, uid or title), resolved by the same lookup that `read_tome`
uses. That covers reachability.

#### A4.2 Pass 1

- **Deleting is permanent.** Tomes have no snapshot the way identity and
  memory do.
- **The ward's own material sits in tomes too.** That includes the condition
  tomes and their shipped entries. They're the install's live copies, which
  the app already writes at runtime (`tome-migrations.js`), so a runtime edit
  doesn't touch git.
- **Share tags.** An edited note could newly name a person.
- **Loops.** The tome-tagging and graduation loops mark entries reviewed. An
  edited entry has new content.

#### A4.3 Adjustments, and the final plan

- **Every edit and delete first appends the old entry** to
  `tomes/.tome-edits.jsonl`.
- **The Tomes modal shows "Recently changed by my Familiar"** with Restore.
  Nothing changes covertly, and the ward can undo. This isn't a permanent
  delete, so it doesn't fall into the prohibited class.
- **`protected` tomes (the Manual) refuse:** "That's the app's own manual — it
  rewrites itself; I can't edit it."
- **Ward-private turns only**, like `read_tome`.
- **Edited content re-runs `tomeShareForSave`,** so a note that names a person
  is held at sensitive by code, whoever tagged it.
- **An auto-sorted tag is cleared** for re-sorting, and the graduation
  reviewed-mark is cleared.
- **Updates:** the Manual tome, `list_tomes` / `read_tome` texts that name the
  new tools, and tests (including a restore round-trip).

**Built (0.14.116).** One case the plan didn't name: a share tag `checkTomeTag`
can't read (an old or misspelled topic) is left as it was, rather than cleared
on a guess. Restoring an edit that was edited again since still puts the
logged version back, and says the later change is undone too. The tag rule
that a note naming someone is held at sensitive needs the person's name in
the people list (my human, villagers), the same list `save_to_tome` uses.

### A5. Rules outlive their cause, and confabulation

- **Confabulation.** Most of what's left is covered by B (true records on
  Discord, cut-off turns recorded) and A1–A2 (results that say what happened,
  edits that can be checked).
  - **Don't build** a prose detector for "claims done": three over-broad
    sweeps last milestone were all noise (verification lesson #8).
  - Instead, after B ships, compare zero-call turns whose next-turn record
    disagrees with the reply, using the turn log.

  **Built (0.14.118),** after live cases showed the shape (a whole turn of one
  round with no calls, tools offered, a reply saying "Re-filed"). It isn't the
  broad detector warned against above: `src/util/claimed-actions.js` is a
  narrow first-person matcher that only runs when no tool ran this turn, the
  round has no calls, tools were offered, and it isn't the closing round. A
  match gets one more round with tools still on and a plain app note. If that
  round runs nothing either, an `unbacked-claim` note is stored under the reply
  and the turn log records `claimedWithoutCalls`.
- **Rules outlive their cause.** `src/self/retired-limits.js` would be a short
  app-maintained list of limits the app has fixed. Each entry carries:
  - an id;
  - the version it was fixed in;
  - one plain sentence ("The app now marks calendar-synced items with 📅 and
    won't delete them").

  Each entry is shown once in the next ward-private live turn as an app note.
  That rides an existing request: no new call.

  The Familiar decides whether a rule of its own is still needed; the app
  never edits its rules. This is the groundwork the "rules I keep" surface
  was waiting for. Low priority: it goes after A1–A4, which retire the rules
  themselves.

  **Built (0.14.117).** All notes not yet told go out together in one app note
  (rather than one per turn), in the dynamic block on a live turn in the ward's
  own room only. A fresh install (no conversation older than a day) marks them
  all told on first run. Under `node --test` the store is a temp file, since
  tests run `enrich()` as a live turn and a test run on a live install would
  otherwise use the notes up. Found on the way: `.gitignore` listed `tomes/`
  runtime files one by one and missed the new ones (`.held-relays.json`,
  `.tome-edits.jsonl`), which hold private text; a `tomes/.*` catch-all fixes
  that.

---

## D. Intentions fire and get followed through

### D1.1 The problem, as the noticing log shows it

The entry asks for concrete misses first. The noticing event log
(`logs/noticing-events.jsonl`) for the last two weeks has them:

- **About one in five noticing deliberations failed:** 55 of 260.
- **About a third of due-intention looks failed:** 22 of 72.
- The failures, by kind:
  - a provider call gave no answer within 180 s: 39;
  - the provider's weekly limit was reached: 12;
  - the deliberation passed its deadline: 7;
  - the fetch failed: 4.
- The failures cluster on bad days (16 of 26 on one day, 14 of 25 on another),
  which fits provider trouble, not the prompt.

And the loop has a bug that turns a failed look into a long miss
(`src/safety/noticing-loop.js`):

- After a tick, every due intention in the tick's conditions is added to
  `_seenDue`, **including when the deliberation failed**.
- A failed tick sets no new cool-down.
- So a due intention that woke the loop during a cool-down, and whose look
  failed, now counts as seen. The next chance to act on it comes when the
  cool-down ends, which can be up to six hours away. This is the same shape as
  the 0.14.99 miss, through a different door.

### D1.2 Plan, first draft

- A failed look doesn't count as a look.
- Retry with backoff.

### D1.3 Pass 1

- **A retry against the same failing provider** (weekly limit, an overloaded
  model) just fails again.
- **Retries cost tokens** from a fixed weekly budget, and the weekly-limit
  failures are that budget running out.
- **An intention that can't get a look at all** still needs a way to reach
  the Familiar.

### D1.4 Adjustments, and the final plan (ward sign-off)

1. **`_seenDue` only takes ids from a look that ran.** Any `deliberation_failed`
   or `tick_released` leaves them unseen. The fix is one line, with a test that
   fails first on today's code.
2. **Backoff for a failed look with a due intention:** 5, then 15, then 30
   minutes, three tries at most. It applies to the due intention only, not the
   loop's general cadence. A weekly-limit error skips straight to step 3,
   since retrying the same connection can't work.
3. **Fallback connections** for the noticing deliberation:
   - It uses the ward's existing fallback list, the same one the web chat uses.
   - Only on quota, server or timeout errors, and logged with the connection
     used.
   - It's a ward toggle: the ward decides whether a different model may act
     in noticing.
4. **If it still can't get a look,** the due intention reaches the Familiar in
   the next live ward turn as a plain fact: "[Came due while I couldn't think
   it through: <intention> (due 14:00).]" That rides a request that already
   happens.
5. **Instrumentation:** per-call latency in the noticing log, to decide later
   whether 180 s is too tight for thinking models or whether those calls
   should stream. That decision is deferred until the data exists.

**Pass 2:**

- Every step only makes acting more reliable, and none softens it. This is
  still the noticing loop, so it needs the ward's sign-off (CLAUDE.md).
- Token cost is bounded at three retries per due intention, and quota errors
  skip them.
- The live-turn line uses the `[Deferred intents]` voice that's already
  there. Immersion holds: the Familiar learns of the intention plainly, as an
  app fact.

**Shipped 0.14.121 (ward sign-off 2026-11-01: plan as above, fallbacks ON by
default, note wording below).**
- The note: "[Came due while the model wasn't answering, so I haven't acted on
  it yet: <intention> (due 15:00, id <id>).]" The id rides along so the
  Familiar can mark it without looking it up.
- Retries are per due intention, timed from its first failure, and an owed
  retry runs through a cool-down. A weekly or 5-hour limit holds at once only
  when every connection in the chain reported one; a connection that merely
  timed out may answer in five minutes.
- An intention an earlier look already had in front of it (the Familiar chose
  to wait) gets no tries and no note when a later look fails: it isn't news.
- A phase round whose window passes during its retries is held: it never got
  its look.
- Fallbacks are tried per provider call, sticky for the rest of the turn, so
  tool rounds that already ran are never re-run.
- Found on the way: noticing's closing round (round cap reached) dropped
  `forceText` and sent the tools again; it now asks for words only, as RULE B
  says. Discord's usage note also missed "Limit Exhausted" / "limit exceeded";
  both now share `isUsageLimitError`.
- Still deferred, as planned: whether 180 s per call is too tight. The log's
  `calls` now has the numbers.

### D2. Presence: the Familiar's own interests and plans

The entry asks for a design pass, not a fix, and D1 is part of the answer: a
third of due-intention looks failing reads, from the outside, exactly like "a
Familiar that doesn't follow through". The plan was:

1. Ship D1 and measure again.
2. Then use the logs to answer the entry's four questions:
   - Do pondering interests ever become intentions?
   - How much of the identity block is about the Familiar itself?
   - How do the intention tools get offered?
   - How much depends on the model family?
3. Bring the findings and options to the ward before designing anything.

Steps 1–3 are done (2026-12-05). What follows is the build plan the ward asked
for after seeing the findings.

**The rule the ward set for it.** Thinking in a quiet moment only counts if it
ends in something code stores and later puts back in front of the Familiar. It
can ponder all day about what to tell my human; without a code-built reminder
at the next contact, none of it survives.

#### D2.1 The problem, as the logs show it

From one install's logs, July to December 2026.

- **D1, measured again.** Due-intention looks failed 31 of 72 times in the
  three weeks before D1, and 5 of 68 since. The model mix changed over the same
  stretch, so not all of that is D1.
- **"Next time we talk" intentions never come back on their own.** They're
  the biggest group (382 of 781). Unruh's `intentions_due` skips
  `on_next_contact` by design ("surfaced elsewhere"), and nothing on the Node
  side lists them on a live turn. The Familiar sees one only by calling
  `intention_list`, so a homecoming gets the whole queue at once or none of
  it, and quiet moments set duplicates of items they can't see. 81% end
  dropped, mostly through noticing's five-day aging check, three at a time.
  A promise caught with no time is filed the same way, so it doesn't come back
  either.
- **There's a second "next time" store.** Pondering's "tell my human"
  thoughts are deferred tells in the Ponderings tome, and those do come back:
  one live turn, then code marks them said. Two stores do one job, and one of
  them is silent.
- **Interests never turn into plans.** Until 0.11.72, each curiosity pondering
  named became an intention: 199 in July and August, 89% dropped within about a
  day. Since then they're recorded as interest nodes (465 from September to
  November), and none of the 781 intentions refers to one.
- **Interests don't build up.** 460 of 503 curiosity nodes were named exactly
  once: the same theme comes back in new words, so its weight never reaches
  the upper tiers. Today none is at active pursuit and two are live interests.
- **Identity is about the Familiar, but thin on wanting.** 83% of identity text
  sits in its own files (identity crowding was fixed in 0.14.70, after the test
  week). A rough count finds about 6% of the self-file sentences say what it
  wants, likes or is curious about. That's a crude count, a hint only.
- **How the tools are offered.** The intention tools are core on every chat
  turn (ward directive 2026-09), yet chat called them about 30 times in three
  months, 26 of them in one week. `intention_set`'s description pitches
  intentions as rounds and follow-throughs for my human. Noticing does most of
  the intention work, but it wakes only for due and aging items.
- **Model family matters a lot.** Per noticing look, since 2026-11-01:

  | Model | Looks | Intentions set | Done | Stood down |
  |---|---|---|---|---|
  | glm-5.4 | 27 | 0.33 | 0.56 | 26% |
  | glm-5.3 | 34 | 0.21 | 0.15 | 24% |
  | deepseek-v4-pro | 34 | 0.15 | 0.15 | 47% |
  | muse-spark-1.3 | 243 | 0.05 | 0.06 | 42% |

  The small samples are noisy. One week in October showed no tool calls in
  chat at all, on a model whose written-out calls weren't parsed until 0.14.98:
  the harness, not the model.

#### D2.2 Plan, first draft

- **C.** Show the "next time we talk" queue in noticing's quiet moments, so the
  Familiar can sort it before my human is back.
- **A.** When an interest keeps coming back, pondering offers "anything I want
  to do about this?", and the intention refers to the interest.
- **B.** Reword `intention_set` so the Familiar's own projects count, not only
  care rounds.

#### D2.3 Pass 1: what it touches, and what could break

- **C fixes the wrong half.** A quiet moment would see the queue, but the
  conversation still wouldn't. Sorting in a quiet moment survives only as
  writes (a drop, a done, a new intention); "I'll open with this one" has
  nowhere to live. And the items would still never reach the contact. Bringing
  them back at contact is the actual fix. Quiet-moment visibility is the minor
  half, and it's a noticing change.
- **Bringing them back naively has three failure modes.**
  - Showing every open item on every live turn dumps fifteen at once and nags
    every turn.
  - A say-only item ("ask how the appointment went") would repeat until the
    Familiar remembers to mark it: the 0.9.32 bug (CLAUDE.md prompt lesson 5).
  - Closing everything in code once shown would mark do-work items done
    without the work (lesson 2).
- **The two stores collide.** A new block for Unruh items beside the
  `[Deferred intents]` block gives the Familiar two "next time" lists with
  different closing rules. Warm reach-out reads only the tome tells, and
  noticing's aging check reads each store separately.
- **A can't fire as drafted.** With 91% of interests named once, "keeps coming
  back" never happens. An intention made from an interest also needs a trigger
  that comes back, and today's choices for that are next-contact (silent) and
  none (five-day aging only).
- **B alone files more intentions with no way back:** the July–August pattern
  again. An own project isn't due at a time or at a contact; it wants free
  time. Pondering runs in free time, already picks a topic, and already carries
  "where I got to last time" for each topic.
- **Privacy.** Next-contact items are often about my human. `visibility` on an
  intention decides whether my human sees the round; it says nothing about
  rooms. The items must only ever show in my human's own room.
- **Exact values.** When a contact starts has to come from code, never from the
  model.

#### D2.4 Adjustments, and pass 2

1. **A contact is a code fact.** `last-activity.js` gains `contactStartedAt`,
   stamped when my human's message arrives after at least 30 minutes of quiet
   (`IDLE_THRESHOLD_MS`, the line the chat path already uses for idle mode).
   Only my human's own messages move it: listed web speakers, the bridge and
   villagers never call `recordUserActivity`. `lastUserMessageAt` is
   unchanged, so silence triage reads exactly what it reads today.
2. **Unruh brings them back.** `intentions_due` takes `contact_since`: an
   `on_next_contact` intention set before the current contact started, and
   never fired, is due. It rides the `temporal_context` call every turn already
   makes, renders in `[Intentions coming due]`, oldest first, capped at five
   with "+N more (intention_list)", in my human's own room only.
3. **Each intention says how it closes:** `closes: 'said' | 'done'`.
   - `said`: the whole action is saying it. It shows on one live turn, and code
     consumes it on the next live turn in my human's room (the tell pattern).
   - `done`: it needs a tool or a real act, so it shows until it's marked
     fired, done or dropped.
   - Existing rows default to `done`, so nothing is consumed that wasn't before.
     The Familiar picks the rule when it sets an intention; pondering's tells
     become `said`.
4. **One store for "next time".** Pondering's tells to my human are written as
   Unruh `on_next_contact` intentions with `closes: 'said'` (source
   `pondering`), and existing unacted tells migrate once at boot (idempotent).
   - Reach-out's candidate scan and `list_deferred_intents` read the same
     items. A warm knock that voices a `said` item marks it fired, as it marks
     a tell today.
   - Filing intents (tome, memory, identity) and session follow-ups stay in the
     tome: they close with a write plus an acknowledge, and they already come
     back. Folding them in is a separate decision.
   - Villager tells stay in their own store, since they belong to another room.
   - Pass 2: noticing's aging check reads tells today. It reads the same items
     from Unruh afterwards, with the same meaning, but that's still an input
     change to noticing.
5. **Quiet moments see the queue** (the original C, now the minor half). The
   noticing brief gains "N things for next time we talk" and the oldest few, so
   a quiet moment can merge duplicates and drop stale items, both of which
   persist.
6. **A, after interests can build up.**
   - Before a `drawn_to` label is recorded, code matches it against existing
     interest labels: conservative, normalized content-word overlap. A match
     bumps the existing node instead of making a near-duplicate.
   - Pondering's prompt shows the few closest labels so the Familiar can name
     one exactly.
   - "Keeps coming back" is then an own interest (source `pondering` or
     `familiar_tool`) at the live-interest tier or above. The tiers already
     exist in code; the exact line gets picked from the data once reuse has
     run for a while.
   - Pondering on such an interest offers "anything I want to do about this?"
     through its existing `intentions` output, with refs carrying the interest
     node's id. That rides the pondering call, with the existing cap of three
     per tick.
7. **B gets a way back: a `free_time` trigger.** It's neither time-due nor
   contact-due.
   - Pondering's topic pick weighs active `free_time` intentions alongside
     interests, at most once a day each (`mark_fired`). Its "where I got to
     last time" carries the progress.
   - `intention_set`'s description names the Familiar's own projects as
     intention material, in its plain voice, worded with the ward.
   - Pass 2: noticing counts untriggered intentions as aging after five days.
     A `free_time` intention pondered in the last five days shouldn't count, and
     that's a noticing input.
8. **A retired limit.** The Familiar may keep a rule like "check my intention
   list when my human comes back". Step 1 adds a `RETIRED_LIMITS` entry so it's
   told once that the app does this now.

#### D2.5 Final plan

Five steps, one PR each, in this order. Each ships a pipeline test watched
failing first, the docs (`architecture.md`, and the manual tome for anything
the ward can see) and a version bump.

1. **Next-contact items come back (adjustments 1–3, 8).**
   - Unruh: a `closes` column (migration, default `done`), `contact_since` on
     `intentions_due`, and validation in `intention_set`.
   - Node: `contactStartedAt`; thalamus passes `contact_since` on my human's
     own-room turns only; `temporal-format` renders the capped list; the
     `said` consumption seam; `closes` on the tool.
   - Plus the `RETIRED_LIMITS` entry.
   - No sign-off needed: this is display plus closing rules in chat, not when
     the Familiar acts on safety.
   - **Built (0.14.129),** with the proposed defaults (a 30-minute contact
     line, a cap of five, existing rows `done`).
     - The next-contact query is its own Unruh function (`next_contact_due`),
       not part of `intentions_due`, so noticing, which reads `intentions_due`,
       is untouched.
     - `enrich()` gained `wardSpeaking`, off by default, so the bridge and
       listed web speakers never surface or close anything.
     - Off-switch: `PROTO_FAMILIAR_NEXT_CONTACT_DISABLED=1`.
     - Tests: `tests/next-contact.test.mjs` (a pipeline test through the real
       `enrich()`) and `unruh/tests/test_intention_next_contact.py`, each
       watched failing with its guard removed.
2. **One store for next-time tells (adjustment 4).** **Ward sign-off**, for
   noticing's aging input.
   - **Built (0.14.130, ward sign-off 2026-12-05: "work through all the
     remaining steps").**
     - Pass 2 found one more timing gap. A tell used to show on the very next
       live turn; as a plain next-contact intention it would have waited for
       the next contact, a softening. So an intention from a quiet moment
       (pondering, reflection, noticing) is due on the next live turn, and one
       set in chat still waits for the next contact.
     - Noticing keeps counting every unsaid tell whatever its age, as before.
     - Reach-out cites tells by intention id and ignores an id it didn't offer.
     - `ponderOnce` only uses the Unruh store when the server passes it, so
       scripts and tests never spawn Unruh.
     - Tests: `tests/one-next-time-store.test.mjs` plus the Unruh timing tests,
       each watched failing.
3. **Quiet moments see the queue (adjustment 5).** **Ward sign-off**
   (noticing brief).
   - **Built (0.14.131, ward sign-off 2026-12-05).**
     - `noticingDeliberate` passes the open next-contact intentions
       (`nextContactQueueFrom`: oldest five plus the total) to
       `buildNoticingPrompt`, which shows them as "Waiting for the next time we
       talk", tagged say/do.
     - Before setting a new one, the brief has me check it isn't already there;
       two that say the same thing become one, and a stale one is let go.
     - Context only: no new wake condition, and "nothing specific is flagged"
       still shows when nothing else is.
     - Tests: `tests/noticing-next-contact-queue.test.mjs`, watched failing with
       the section removed.
4. **Interests build up, and can become plans (adjustment 6).** Pondering
   only; no sign-off needed.
   - **Built (0.14.132).**
     - `src/pondering/interest-plans.js`: label reuse (`matchInterestLabel`),
       close threads in the ponder (`closestPulls`), and the plan offer for my
       own pull that keeps coming back (effective weight ≥ 1.5, no plan linked
       yet), stored with the interest's id in its refs.
     - The match line (0.6 of all content words, at least two shared) came
       from replaying all 503 real labels: at 0.5 two different ideas merged;
       at 0.6 the 18 merges are all the same thread reworded.
     - Found on the way: `ponderOnce` never returned its parsed intentions, so
       no reflection commitment was stored since 0.8.65. Fixed.
     - Tests: `tests/interest-plans.test.mjs`, three guards watched failing.
     - The default trigger for such a plan is `none` until step 5 adds
       `free_time`.
5. **Own projects get free time (adjustment 7).** The description wording goes
   to the ward under the voice rules, and the aging rule needs **ward
   sign-off**.
   - **Built (0.14.133, ward sign-off 2026-12-05).**
     - A `free_time` trigger (never time-due or contact-due). Pondering's pick
       weighs active projects not yet pondered today at
       `FREE_TIME_PROJECT_WEIGHT` (1.5), at most once a day each.
     - A project sitting can say `"project_done": true`, which closes it.
     - Step 4's plans default to `free_time`.
     - `intention_set` names my own projects ("something I want to make, try
       or look into, just for me"), for the ward to adjust.
     - Noticing's `agingUntriggered` counts a project as aging only when
       pondering hasn't picked it up in five days; `none` and next-contact
       intentions age as before.
     - Tests: `tests/free-time-projects.test.mjs` and the Unruh trigger test,
       four guards watched failing.
   - **D2 is built.** Next: rerun the D2.5 measures after a few weeks of
     use.

**Where step 1 runs (RULE C):**

| Surface | Step 1 |
|---|---|
| Web live turn | wired: the temporal block, own room only |
| Web tool rounds | rides the same dynamic block |
| Discord, my human's DM | wired, through the same `enrich` |
| Discord villager or ambient room | N/A: never rendered in a shared room |
| Voice, my human | wired, through `/api/chat` |
| Claude Code bridge | N/A: not my human, so it never starts a contact |
| Noticing | step 3 |
| Pondering | N/A |

**Decisions for the ward:**
- Is the contact line 30 minutes (the existing idle line)?
- Is the cap five?
- Do existing intentions default to `done`?
- Do filing intents and follow-ups join the single store later?
- B's wording.
- The three noticing changes, in steps 2, 3 and 5.

**How we'll know it worked.** Rerun the same counts after each step:

| Measure | Baseline |
|---|---|
| Next-contact intentions, done vs dropped | 59 vs 311 |
| Duplicates set while an overlapping one is open | — |
| Interest nodes named more than once | 9% |
| Intentions that refer to an interest | 0 |
| `free_time` intentions pondered, and done | — |
| The per-model noticing table | above |
