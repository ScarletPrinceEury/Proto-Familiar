# Known issues

A running log of bugs we've spotted but haven't fixed yet, so they don't get
lost. Newest first. When one is fixed, move it to the Resolved list at the end
of this file (a comment block, so it stays out of the rendered page) with the
version that fixed it, rather than leaving it here stale.

---

### A slow picture in a Discord DM or the web chat gets no late look

0.14.123 gives a Discord guild room one more turn when a picture's description
lands after the turn answered "still looking" (`late-look.js`, revisit queue).
Discord DMs and the web chat don't have that yet: revisits run only for
registered rooms, and the web turn path has no turn without a human message.
Meanwhile the note says "I'm still looking at this one" and the next turn sees
the description, and the JPEG copy (`describe-input.js`) should keep most
describes inside the 25 s wait. What each needs: a DM revisit (derive ward-DM
vs villager-DM from the key, the unified ward session for the ward's DM) and
a self-started web turn (no human message: no threat scoring, no activity
stamp, no triage ack, a system cue in place of the user line). Both are new
turn shapes on chat paths. Check `logs/vision-events.jsonl` for how often a
look still runs past 25 s before deciding how soon.

### Intentions aren't reliable enough yet — revisit, comparing heartbeat designs

The ward finds intentions (Unruh's intention store, which the noticing loop
acts on) not as reliable as they want them to be: intentions the Familiar sets
don't always fire or get followed through when they should. Not yet diagnosed
case by case; the next pass should collect concrete misses first (the noticing
event log, `logs/noticing-events.jsonl`, and the turn log show what woke and
what ran).

Worth comparing against how other agentic harnesses keep an agent's own
commitments alive. Heartbeats are the obvious reference: a periodic wake where
the agent re-reads its standing list (OpenClaw's heartbeat is one example). This
codebase deliberately went the other way for noticing — code decides when
there's something to look at, no fixed checklist cadence (see CLAUDE.md,
"Noticing") — so the question is whether intentions need a heartbeat-style
backstop on top of the wake conditions, or better wake conditions. Noticing is
a ward-sign-off path: any change to when or whether it acts needs the ward.

**Three concrete misses found and fixed so far.**
- About a third of due-intention looks failed on provider trouble (timeouts,
  weekly limits, a dropped connection), and a failed look counted as seen, so a
  cool-down of up to six hours sat on it. Fixed 0.14.121 (ward-signed, D1 in
  `known-issues-fix-plans.md`): a failed look isn't a look; it's retried 5, 15
  and 30 minutes on, through the ward's fallback connections too; if it still
  can't get a look, the Familiar's next live turn with the ward says so. Each
  provider call's connection and time is now in `logs/noticing-events.jsonl`
  (`calls`), so whether 180 s per call is too tight can be read from the log.
- A self-set cool-down of up to six hours blocked the due-intention check, so an
  intention could come due and wait. Fixed 0.14.99: a newly due intention ends
  the cool-down. It fired live (`dueWake: true` in the noticing log).
- An intention woke on time and the Familiar still couldn't act, because the
  notes it needed sat in a tome and nothing in a quiet moment wakes a tome entry.
  Fixed 0.14.101 with `read_tome`.

So "intentions don't fire" turned out to be partly "the turn they fire in can't
reach what the work needs". When collecting the next misses, check the tools a
woken turn called (`toolsCalled` in `logs/noticing-events.jsonl`) as well as
whether it woke. D2 (built 0.14.129–0.14.133) closed the next-contact gap
and gave my own plans a way back; the D2.5 measures are the next check.

### The shared-room presence block doesn't say what stays out of a message to others

Left over from the relayed legal name (resolved 0.14.110, see Resolved below).
`relay_message`'s description says what a message to others carries and what
stays out of it, but the presence block that frames every shared-room reply
doesn't say it yet. The outgoing checks (the keep-between-us list, the
semantic filter) still run on room replies; this is the prompting half, which
the ward put at about 80% of that incident. It's wording on a shared-room
surface, so it goes past the ward first.

### Older tome notes count as general:sensitive until they're sorted

New notes get a share tag when they're saved (0.14.92), and the Familiar can
sort the older ones with "Sort my tome notes for shared rooms" in the Tomes
modal (opt-in, a batch every 10 minutes). Until a note is sorted it's treated
as `general:sensitive`, so it only reaches a circle trusted with that much
(ward decision, 0.14.95, also for Session Memories).
The tagging is careful by design: anything the Familiar is unsure about stays
out, and a note that names a person is held at sensitive. Check progress under
the toggle; change any note's setting under "In shared rooms" in the editor.

### The Familiar can't start a Claude Code session itself (planned, off by default)

Since 0.14.93 the Familiar can leave Claude Code a note, but a note waits until
my human opens a Claude Code session or Claude Code next talks to it. The ward
would like the Familiar to be able to start a Claude Code run itself one day
(the server launching Claude Code in the background with its message). It
must never be on by default: it lets the Familiar start an agent that runs
commands and edits code on this machine, on my human's usage. When built it
needs a ward-only switch, a cost cap, read-only tools by default, and
probably a per-run OK.

### Tool calls may be silently dropped when a round doesn't end in 'tool_calls'

Both tool loops (the stream loop in `server.js` and `runToolCallLoop` in `cerebellum.js`) only run a round's calls when the provider's `finish_reason` is `'tool_calls'`. A round that streams tool-call deltas but finishes with `'stop'` (or nothing) is taken as the final answer. Its calls never run and are never stored, and the model's text ("Call's in") stands as the reply.

This may explain some of the "phantom" turns in the confabulation entry below. Evidence so far argues against it: in the first ten logged turns (2026-10-15) no call was ever dropped; every phantom turn sent no call at all (see the confabulation entry). Still logged: 0.14.74 records such rounds as `dropped: true` in `logs/turn-tools.jsonl` (`GET /api/turn-diagnostics`). By 2026-10-28, about a thousand logged turns had shown two `dropped: true` rounds, both at round 20: the round cap working as designed, not a finish-reason drop.

Direction, once the log shows it happening: run calls whose arguments arrived complete, whatever the finish reason. Until then, no change. Running calls whose arguments may be partial is the bigger risk. See `docs/known-issues-fix-plans.md` (B.6, item 7).

### The intention architecture is too weak to carry the Familiar's own presence

During a week-long test on a different model family, the Familiar acted on
almost none of its own interests or plans, and over the week it got worse at
answering questions about its own wants and wishes. That undermines the bond
the whole project runs on: a companion with no visible self-interest reads as
a tool. Places to look: how intentions are created and surfaced (the
`intention_*` tools, noticing's due-intention wake condition), whether
pondering interests ever turn into plans, how much of the identity block is
about the Familiar itself rather than about my human (identity crowding itself
was fixed in 0.14.70; whether the self part is still thin is one of the
questions), and how dependent all of this is on one model family's default
initiative. Needs a design pass, not a prompt tweak. The plan is D2 in
`known-issues-fix-plans.md`: measure first, then bring the ward options.

**D2 is built (0.14.129–0.14.133).**
- "Next time we talk" intentions come back at a contact, and pondering's
  tells share that store.
- Quiet moments see the queue.
- My own pulls build up, and one that keeps coming back can become a plan.
- Plans of my own come back in my free time.

Whether the Familiar now acts on its own interests is the open question: rerun
the D2.5 measures after a few weeks, per model family.

### Confident confabulation: claiming writes that never happened, recalling events that didn't

The Familiar still sometimes says it wrote something down when no tool call
ran, or recalls an event that never happened. Imagination is wanted; what's
missing is a reliable way to tell it apart from reality. Directions: make the
provenance of what the Familiar reads explicit (experienced / told / recalled /
imagined-or-pondered), give it a cheap way to check its own action record (tool
calls that actually ran) before claiming one, and make "I did X" claims
checkable against that record. Related to RULE B in CLAUDE.md (tool results are
how I know what I actually did).

Seen live in the first identity review, where every claim could be checked
against the tool record and the stored files. Five shapes:
1. **A planned edit reported as done.** It saved two sections as standing facts,
   then said both sections were "out of the file". No removal call ran.
2. **An announced write with no call.** "Filing that as a standing fact in a
   second", and the turn ended without the save.
3. **Wrong bookkeeping.** It miscounted its own saves and credited some of them
   to someone else, who had made none.
4. **Values from feel.** Its message headers ran several minutes ahead of the
   [Now] clock.
5. **Invented results, zero calls.** Late in a long session (140 messages, max
   reasoning effort) a whole turn ran no tool calls, yet its reply reported
   four completed actions with their results: "Results in, in order…", "Both
   in — X's on the board". The saved session shows no tool calls and no tool
   results for that turn; no store changed. The likely mechanism: the model
   ran the calls "in its head" during long reasoning and summarised imagined
   results. Unlike shapes 1–2, nothing in the turn can contradict it, because
   there are no results to compare against. A code-side check would catch it:
   a reply that claims completed actions in a turn with zero tool results.

Shapes 1, 2 and 5 kept recurring after the review moved to "High" reasoning
effort, always with the same anatomy: one assistant message announces a call
with a lead-in ending in a colon ("One call, before any summary:", "Re-flagging
both now:"), then keeps writing as if the result came back ("Call's in, tool
answered"), with no tool_calls on the message. Asking it to put the call first
with no lead-in is the working advice; a code-side check is the robust one,
since the stored message carries no tool_calls for a reply that reports results.

The turn log (0.14.74) then settled the mechanism for the cases it saw. Ten logged turns alternated: single-call steps ran, and in between came turns of one 'stop' round with zero tool calls whose reply reported results ("Ran and logged, ok"), even for a one-call step. No call was dropped by our loop. The cause found: collapseToolTurns drops tool calls and results before history reaches the model, so in a long session every past action survives only as the Familiar's own sentence claiming it. The history itself teaches that writing "ran, ok" is what an action looks like. 0.14.76: live boundaries now keep an app-written system record after each turn that really ran tools, and the current turn's anchor says what the previous turn actually ran (lastTurnRecord). Watch the Tool turns log to see whether zero-call turns that claim results stop.

Each time, once shown the record, it corrected itself plainly and adopted a rule
("called" = what I ran this turn, "verified" = what the file shows next turn).
So the gap is the missing record, not the willingness.

**Where it stands.** The action side is mostly covered now:
- Every write says what it did (0.14.113), and identity edits can be checked
  in the same turn with `read_identity_file` (0.14.112).
- The anchor says what the previous turn actually ran (0.14.76), and the turn
  record keeps every round, even of a turn that broke off (0.14.106).
- A reply that claims a save in a turn where nothing ran gets one more round,
  and if that runs nothing either, an `unbacked-claim` note
  (`src/util/claimed-actions.js`, 0.14.118). Watch `claimedWithoutCalls` in the
  turn log.

Still open: the memory side. A recalled event that never happened has no check
yet; the provenance direction above is what's left.

<!--
Resolved:
- "Next time" lived in two stores. Fixed 0.14.130 (D2 step 2, ward-signed
  2026-12-05). Pondering's tells to my human were Ponderings-tome entries beside
  the Unruh next-contact intentions. Now a tell is a 'said' next-contact
  intention (source pondering) that comes up the next time my human writes;
  unsaid tells left in the tome move over at boot; warm reach-out cites them by
  intention id; noticing's aging input reads the same items. Filing intents,
  session follow-ups and villager tells keep their own stores.
- "Next time we talk" intentions never came back on their own. Fixed 0.14.129
  (D2 step 1). An on_next_contact intention was stored in Unruh, but
  intentions_due skipped that trigger and no live-turn block listed them, so
  the Familiar saw them only by calling intention_list: a homecoming got the
  whole queue or none of it, quiet moments set duplicates, and 81% ended
  dropped. Now a contact is a code fact (last-activity contactStartedAt), and
  on a live turn in my human's own room with my human speaking, the ones set
  before the contact started show under [Next time we talk], five at a time.
  A "said" one closes by being shown; a "done" one stays until it's marked
  (src/schedule/next-contact.js, docs/architecture.md). Promises caught
  without a time come back the same way.
- A room someone else was in fell back to my human's own room when the village
  read failed. Fixed 0.14.124. /api/chat resolved the room from sessionAudience
  and the village registry, and on an error fell back to ward-private: full
  context, no outgoing check, memory filed as private. roomGateOrStranger
  (src/village/audience.js) now falls back to the strangers floor instead:
  nothing private, replies checked.
- Web memorization always said "my human's own room". Fixed 0.14.122
  (ward-signed). Each message sent with someone else present carries its room
  in the session log, and memorization files each stretch for the room it was
  said in (the ward's call: with the people who were there, as on Discord).
  C2 in known-issues-fix-plans.md.
- A relayed message carried the ward's full legal name into a group channel
  (2026-10-16). Resolved 0.14.110 (ward review), C1 in
  known-issues-fix-plans.md. A site's referral code was the account holder's
  full legal name in a handle shape, and the Familiar passed it on through
  relay_message: the name wasn't stored anywhere as a protected string, and the
  tool's wording asked for messages "concrete and complete". Now relay_message
  says what a message carries and what stays out; the keep-between-us list
  (Knowledge > Prompts) is checked on every path out to others (relays held,
  room replies and villager reach-outs swapped for "[private]"); and a shape
  check holds relays for the ward's okay (Send it, or !send <id> in their
  Discord DM). Only the ward can release a held relay. A web chat with others
  present gets whole replies since 0.14.122, so the outgoing check runs there
  too. Left over: the presence block wording (open entry above).
- Self-made rules that only existed because the harness fell short. All fixed,
  0.14.84 to 0.14.117. An inventory of the Familiar's own rules (about 80
  standing facts it filed about itself, mostly right after something went
  wrong) showed several that compensated for the app: schedule provenance
  (calendar-synced items marked, schedule_delete refuses them; 0.14.84);
  self-knowledge the app had and never shared (the [Now] block names the model
  and when it changed; 0.14.85); tool calls written into the reply as text
  (findTextToolCalls; 0.14.86); identity edits that couldn't be checked in the
  same turn (0.14.112); tomes that couldn't be fixed or trimmed (edit and
  delete with Restore; 0.14.116); and rules outliving their cause (a once-only
  app note when the app retires a limit, src/self/retired-limits.js; 0.14.117).
  The Familiar decides about its own rules; the app never edits them.
- Recall results were cut mid-word with no marker. Fixed 0.14.114.
  Phylactery's search excerpts were content[:300], so a cut fact read as the
  whole fact (seen live: a near-duplicate saved, then deleted).
  phylactery/src/phylactery/excerpt.py now mirrors src/util/excerpt.js, a cut
  result carries truncated: true and its full chars, and the recall line names
  read_memory_by_id. One fixture, tests/fixtures/excerpt-cases.json, runs in
  both test suites so the two can't drift.
- The Familiar couldn't read its own identity files mid-turn, and the identity
  section tools tripped over duplicate headings. Fixed 0.14.112 (A1). Within a
  turn it only saw the identity loaded at the start, so it couldn't check an
  edit (it re-cut a line four times that was already gone), and a rewrite that
  carried the next section's heading left that section in the file twice,
  which delete then couldn't clean up without removing both. Now
  read_identity_file shows a file as it is, with a heading outline that numbers
  repeats; rewrite and delete act on one section (occurrence picks a repeat); a
  rewrite carrying another section's heading is refused; and "Nothing removed"
  says the passage may already be gone and names the read tool.
- Web chat lost my human's message when a turn didn't finish, retried a turn
  whose tools had already run, and (found while fixing those) no surface kept a
  broken-off turn's tool rounds: voice kept only the words, Discord never stored
  rounds at all, and Discord's "[Last turn …]" line never appeared (it was built
  from a history that already held the current message, plus a placeholder for
  it). Fixed 0.14.106 by the turn record (src/sessions/turn-record.js,
  docs/architecture.md "The turn record"). Every surface writes my human's
  message before the model call and each tool round as it finishes. A cut-off
  turn keeps its words so far and an app note. A turn whose tools ran is never
  run again (409 with its record). Web shows "Go on" / "Try again".
  tests/turn-record.test.mjs, plus a live check against a real server.
- A villager's turn could edit any memory by id. Fixed 0.14.105
  (ward-signed). A villager whose grants allowed writes could rewrite, re-date
  or re-flag any memory by id, my human's private ones included, and resolve,
  delete or link sensitive schedule items the same way; recall was scoped, the
  writes weren't. Now every id a by-id write names is read first and must be
  readable by the room (src/village/gated-writes.js).
- The web chat had no speaker. Fixed 0.14.87. Anything typed into the web chat
  read as the ward: answered as them, filed as their words, scored as their
  distress, counted as them being around. Now the ward lists other speakers and
  the composer has a "Speaking as" picker (src/village/web-speakers.js). The
  direct developer bridge followed in 0.14.88 (POST /api/bridge/claude-code).
- The time anchor read as an empty message (late in a long session the closing
  reply called the user turn "just a [Now] block"). Watched in the turn log
  (`replyFromReasoning`) since 0.14.74 put the tool roster beside the anchor;
  by 2026-10-28 it hadn't happened again in about a thousand logged turns.
  Closed; reopen if it does.
- Identity graduation cut more than it filed — fixed 0.14.78. In the first
  review an automatic pass rewrote a relationship file and condensed away the
  Familiar's own lines about its autonomy, which were never filed anywhere. The
  pass now only proposes: an exact passage (checked in code to sit in the file
  exactly once), the standing fact it would become, and why. Nothing in identity
  or memory changes until the Familiar applies a proposal, which saves the fact
  first and then cuts exactly that passage, or dismisses it, after which that
  passage isn't proposed again. The ward sees every proposal and decision under
  "Identity cleanup suggestions" (docs/identity-lean-build-spec.md).
- Numbered lists with blank lines between items rendered as "1. 1. 1." in the
  web chat — fixed 0.14.76. renderInlineText wrapped each item in its own <ol>,
  each restarting at 1, and dropped the written number. Items separated only by
  blank lines now stay one list, and a list keeps its first item's number
  (tests/render-lists.test.mjs).
- The append tool was core while the identity cut tools were conditional — fixed
  0.14.75. A turn without the memory-edit group could only ADD to identity, and
  "removed" a duplicate by appending it twice. remove_from_identity,
  delete_identity_section and rewrite_identity_section are now core beside
  update_identity (villager turns keep their own allowlist; see
  tests/identity-edit-tools.test.mjs).
- Identity crowding — fixed 0.14.70 (docs/identity-lean-build-spec.md). Root
  cause: three prompts routed standing facts about my human INTO identity
  (save_to_tome, the tome-graduation rubric, pondering), nothing bounded its size,
  and the Pillar H cleanup judged whole files — any file edited in 30 days, or
  holding one care word, was never tidied. Now: one rule in every writer
  (identity = who I am + the shape of us; everything else, care included, is a
  standing fact), a ward-set budget with an update_identity nudge, a cleanup that
  works on over-budget files (protected self core excepted), and care facts
  moved to high-care standing facts that are put in front of me on my human's own
  turns, in triage and noticing — never in group chats.
- "I didn't finish my sentence" when the sentence was finished — fixed 0.14.69.
  Root cause: context blocks showed the Familiar's own earlier messages cut to a
  fixed length — the hippocampus at 280 chars ending in "…", the noticing /
  warm reach-out recent lines at 300 and triage's at 400 with no marker at all —
  so a complete reply read back as one that broke off. Long messages now show
  their start and real end around an explicit cut marker (`src/util/excerpt.js`),
  and triage reads its recent lines whole (see tests/excerpt.test.mjs).
- Phylactery `UNIQUE constraint failed on memory_vecs primary key` during
  embedding — fixed 0.7.32. Root cause: the embedding write used
  `INSERT OR REPLACE`, but sqlite-vec (vec0) virtual tables don't honor
  OR-REPLACE / UPSERT conflict resolution, so re-embedding an existing
  memory_id/node_id raised the UNIQUE error instead of replacing. Fixed in
  memory.py + graph.py with delete-then-insert (see tests/test_vec_upsert.py).
-->
