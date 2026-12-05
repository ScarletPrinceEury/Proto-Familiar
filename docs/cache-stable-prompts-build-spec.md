# Build spec: cache-stable prompts

> **Status:** draft, 2026-12-05. Waiting on my human's go and on the sign-off
> points in §10. The rule this implements is `CLAUDE.md` → "Cache-stable
> prompts"; the layout and the known gaps are in `docs/architecture.md` →
> "The request layout, front to back".

Read `CLAUDE.md` in full first, especially the cache rule, RULE A/B/C, the
proactivity and safety sections, and "Every capability I give the Familiar
must be reachable BY the Familiar".

## 0. Why

Providers cache the longest identical start of a request. On 2026-12-05,
consecutive ward DM turns shared 1–36% of the request
(`/api/last-prompt`), because three things changed near the front every
turn:

1. Keyword-activated lore sits inside the system message, about 600
   characters in on Discord.
2. Shared rooms keep a 30-line sliding window, so the start of the history
   moves every turn. The ward's room lost its window in 0.14.139.
3. Tool surfacing sends a different `tools` list per turn, and the tool list
   comes before everything else in the request.

On Discord the presence and availability blocks also sit in the system
message and change per turn.

Done means: everything down to the per-turn section is byte-identical from
one turn to the next, on every surface. A test proves it, and the turn log
shows it as a cache hit rate.

## 1. Already decided (ward, 2026-12-05)

- **The per-turn section is the one place for anything that changes.** That
  covers lore, presence and conditional tools. It sits at
  `thalamusDynamicDepth` (Settings, default 4) on every surface. Discord
  already uses that setting for the thalamus block.
- **Tool surfacing stays.** The full registry is too long for some models.
  What moves is where the conditional tools appear.
- **Conditional tools are called through one fixed tool, `use_tool`.** The
  live test on 2026-12-05 sent four request shapes to GLM-5.4, Qwen 3.6,
  DeepSeek V4 and Muse Spark:
  - (A) tool in `tools`: worked everywhere;
  - (B) tool described at depth in the model's native format, not in `tools`:
    every provider bent the call onto the one listed tool with its arguments
    dropped, and GLM once did it 990 times;
  - (C) `use_tool` plus a plain JSON list at depth: worked on every run, every
    model;
  - (D) native-format text plus `use_tool`: GLM and DeepSeek still went wrong.

  So the depth list is plain JSON and never uses native call wording.
- **No sliding windows.** A conversation shrinks in one step: a new
  conversation. On Discord that's the new `!new` command.
- **Calls per reply are already limited** (0.14.142, `round-calls.js`).
  `use_tool` calls count like any other call.

## 2. The target layout

Exactly as in `architecture.md`:
1. a fixed tool list;
2. the system message (identity, core prompts, constant lore);
3. append-only history;
4. the per-turn section at `thalamusDynamicDepth`;
5. the tail (last messages, post-history prompt, the end-of-context tool
   roster and time anchor).

## 3. Part A: tools, a fixed list and the rest at depth

### A.1 The fixed list, per surface

| Surface | Fixed `tools` list | At depth |
|---|---|---|
| Web live turn, voice, ward Discord DM | core tools + my human's custom tools + `use_tool` (`request_tools` is already core) + the settings-gated tools that don't change per turn (web search, weather, gcal write, `view_image` when vision is on, `set_mood` when an avatar app is active) | the modules surfaced this turn (text triggers, blocks, sticky, `request_tools`) |
| Villager / guild Discord turn | unchanged: the clearance allowlist (`composeDiscordTools`), fixed per room | nothing: villager turns have no surfacing |
| Noticing (background) | core + `NOTICING_ALWAYS_TOOLS` + `reach_out_to_ward` + `set_next_check` + `use_tool` | the modules its turn text surfaces |

- The crisis tools (`flag_distress`, `show_crisis_resources`,
  `contact_trusted_person`) are core and stay directly callable, never
  depth-only.
- The list is built in one deterministic order (registry order). The same
  settings always produce the same bytes.
- If my human's custom tools would push the fixed list past `toolCeiling`
  (64), the overflow goes to depth rather than trimming core.

### A.2 The depth list

The last block of the per-turn section, so it sits next to the other
per-turn content:

```
[My other tools this turn: I call them with use_tool]
{"name":"schedule_add","description":"…","parameters":{…}}
{"name":"schedule_find","description":"…","parameters":{…}}
```

- One JSON object per line: name, description (macros resolved, as for
  native tools), parameters.
- Modules in a fixed order, tools in registry order.
- No native call-format wording (test B/D), no `<tools>` tags, no "you may
  call".
- Empty when nothing is surfaced.

### A.3 `use_tool`

- **Definition:** first person, plain. "I use this to call any of my tools
  that isn't in my direct list: the ones in [My other tools this turn], or
  one I know from my manual. name is the tool's name; arguments is an object
  with its arguments."
- **The executor:**
  1. **What may run:** anything this surface and room may use, meaning the
     full composition without surfacing (`composeActiveTools` without
     `modules`, or the room's allowlist on a gated turn, which a gated turn
     never extends). The depth list is a reminder of what's handy, not a
     gate, so a tool he knows from his manual works in any turn it's
     allowed.
  2. **Unknown or not-allowed name:** a plain note with up to five of the
     closest allowed names. No existence oracle on a gated turn: an unknown
     name and a disallowed name get the same answer.
  3. **Required arguments:** checked against the real schema, with a plain
     note for any that are missing.
  4. **Then `executeToolCall(name, JSON.stringify(arguments), ctx)`,** so
     every existing gate applies unchanged: gated writes, `wardPrivate`
     checks, capability gates, macro substitution and the result boundary.
     A `use_tool` call naming `use_tool` is refused.
- Text-recovered calls (DSML) naming `use_tool` work like any other call.

### A.4 Bookkeeping names the real tool

Anything that reads which tool ran sees the inner name. A shared helper,
`effectiveCall(tc)` → `{ name, args }`, is used by:
- the `[App record of that turn: …]` lines (`collapseToolTurns` with
  records);
- `lastTurnRecord`;
- `unbackedClaims` (a `use_tool` call is a tool that ran);
- the turn log (`describeRound`, `offered`, plus a new `depth` list);
- `surfacing.used` and sticky modules;
- `TOOL_MODULES` lookups;
- the Discord write audit log;
- the call-limit signature (two `use_tool` calls to the same tool and
  arguments are repeats).

### A.5 `request_tools`

- **It returns the requested modules' schemas as its result,** in the A.2
  format, and adds them to the turn's sticky set, so the next turn's depth
  list carries them.
- **It no longer grows the fixed list mid-turn.** The `getTools` regrow hook
  and `recomposeTools` in `/api/chat` retire for tools; the result is at the
  end of the conversation, which the cache doesn't mind.

### A.6 The end-of-context roster

`toolRosterLine` moves to the new shape. It already sits in the tail. It
names:
- the direct tools by module;
- this turn's depth tools ("through use_tool");
- what `request_tools` can add.

It keeps the 0.14.83 honest-gap sentence.

### A.7 Escape hatch

A setting, `toolsAtDepth` (default on, synced, in Settings next to tool
surfacing), plus `PROTO_FAMILIAR_TOOLS_AT_DEPTH_DISABLED=1`. Off means the
pre-spec behaviour: surfaced modules in `tools`. It's for a provider that
turns out not to handle `use_tool` well. The turn log records which mode
ran.

## 4. Part B: everything per-turn goes to the depth

### B.1 Keyword lore

- **Constant entries keep their slot** (`sys_top`, `before_char`,
  `after_char`, `sys_bottom`). They don't change, so they belong in the
  fixed prefix.
- **Every keyword-activated entry goes to the per-turn section,** whatever
  its slot.
- **Every `at_depth` entry goes there too, constant or not.** An entry
  injected N messages from the bottom moves through the history as the
  conversation grows, so it breaks the prefix at a different place every
  turn.
- **One lore assembly for every surface:** the web sends `serverLore: true`
  on every turn, not only in shared rooms, and the server's `loreForTurn` /
  `placeRoomLore` builds it, as it already does for shared rooms and
  Discord. The browser's `activateTomeEntries` stays only for the prompt
  inspector's annotation. This removes a duplicated assembly (the "no
  copy-paste of logic" rule) and the browser/server macro-parity risk.
- **Order inside the per-turn section:** thalamus blocks as today, then the
  lore, then the depth tool list.

### B.2 Discord presence and availability

`presenceBlock(...)` and `availabilityBlockFor(...)` describe this turn
(speaker, who's present, who a message was aimed at, the wait streak), so
they move from `systemContent` into the per-turn section, on both the live
and revisit paths. `systemContent` becomes `[constant lore lead, static,
coreSeg, constant lore tail]`.

### B.3 Shared-room history

- **`buildHistoryForPrompt` stops sliding in shared rooms too:** the whole
  session, as in the ward's room since 0.14.139.
- **A busy room is bounded by** the existing 6-hour-quiet rotation, `!new`
  (Part C) and the overflow note (Part D).
- Measured on 2026-12-05: the largest guild sessions were 1,982 messages
  (about 226k tokens), 724 and 596. So this needs the ward's explicit OK
  (§10).

### B.4 The live image budget

`visionMaxLiveImages` keeps the newest images live. An older picture becomes
a stand-in when a new one arrives, which rewrites an old message. It's rare
(only when a picture beyond the budget is shared), so the recommendation is
to leave it as is and note it. The ward decides (§10).

### B.5 Determinism checks

- History lines render from stored fields only: the machine `[HH:MM]`,
  speaker labels, records.
- The `static` block and core prompts contain no clock values.
- `[Now]`, the last-turn line and the time anchor stay in the per-turn
  section or the tail.

## 5. Part C: `!new` and one "new conversation" for every surface

- **C.1 One server function.** `startNewConversation({ scope })` lives in a
  focused module, `src/sessions/new-conversation.js`. For my human's own
  conversation (the shared web + DM pointer, `session-bindings.js`) it does
  what the web's "Clear chat" does today, server-side:
  - stamp `endedAt` on the current session;
  - enqueue it for memorization (the same queue the 6-hour rotation uses);
  - write the handoff note (reuse the server half of
    `generateAndStoreHandoff`);
  - point the binding at a fresh `s-YYYYMMDD-xxxx` session.
- **C.2 Web.** "Clear chat" calls `POST /api/session/new`, then does its
  local reset with the returned id. An open page notices that the binding
  moved, through `GET /api/session/active` in its live-sync poll, and
  switches. That way a `!new` typed on Discord doesn't get undone by the
  web's next send, which would claim the old session.
- **C.3 Discord.**
  - **Ward DM:** `!new` (ward-only, ward-DM, with the other console commands)
    calls the same function and replies plainly: "Started a fresh
    conversation. The last one is going to memory."
  - **Guild room:** `!new` from my human rotates that room's session (the
    per-location map) and replies in the room. A villager typing `!new` is
    just chat.
- **C.4 Discoverability.**
  - A manual tome entry, for the Familiar and for my human.
  - The `!` help listings name it.
  - Console↔UI parity holds: the web button is the twin.

## 6. Part D: when a conversation outgrows the model (RULE B)

A provider rejection for context length (a 400 or 413 whose body mentions
context length, maximum context, too many tokens or the prompt being too
long) is never silent:
- **(a) What my human sees, on the web and in the DM:** "This conversation
  has grown past what {model} can take in at once. Start a fresh one with
  New conversation (or `!new` on Discord); this one goes to memory."
- **(b) What the Familiar is told:** an app note recorded on the turn
  (`turn-record.js`), so he knows the turn didn't run.
- **(c) The log:** one log line.

Nothing is trimmed automatically.

## 7. Part E: proving it

- **E.1 The two-turn test (pipeline, per surface).** Build turn N and N+1
  through the real assembly with a stubbed provider that captures the
  payload:
  - web `/api/chat`, streaming and non-streaming;
  - Discord `handleTurn` (ward DM, and a guild room);
  - the revisit path.

  Between the turns, change everything that is allowed to change: a
  different keyword hit, a different surfaced module, a new speaker in the
  room, the clock. Assert that the `tools` arrays are identical and that
  the messages are identical up to the per-turn section. This test fails
  on main today; watch it fail before building.
- **E.2 The tool path.**
  - A pipeline test through each tool loop: a stub provider calls
    `use_tool` for a depth tool. Check that the real executor runs, the
    record names the inner tool, a gated turn can't reach beyond its
    allowlist, and an unknown name gets the closest-names note.
  - Then a behavioural check on my human's live model (GLM-5.4): a few
    real turns where a depth tool is needed (lesson #2: action loops need
    behavioural testing).
- **E.3 The hit rate, where my human can see it.** The turn log already
  records `prompt_tokens` and `cached_tokens`. The Tool turns tab shows the
  cached share per turn and a running average, measured before and after.

## 8. Surface matrix (RULE C)

| | Web live turn | Web tool rounds | Discord ward DM | Discord villager / guild | Voice | Background loops |
|---|---|---|---|---|---|---|
| Fixed tool list | A.1 | same list every round | A.1 | unchanged allowlist | via `/api/chat` | noticing A.1; the others have no tools |
| Depth tool list + `use_tool` | A.2–A.4 | `request_tools` result, A.5 | A.2–A.4 | N/A (no surfacing) | via `/api/chat` | noticing |
| Keyword lore at depth | B.1 (server lore) | N/A | B.1 | B.1 | B.1 | N/A (no lore) |
| Presence / availability at depth | N/A | N/A | B.2 | B.2 | voice roster: check `voice-chat-turn.js` | N/A |
| Append-only history | already | already | since 0.14.139 | B.3 | already | N/A |
| `!new` / new conversation | C.2 | N/A | C.3 | C.3 (ward only) | follows the pointer | N/A |
| Overflow note | D | D | D | D | D (spoken) | logged only |
| Two-turn test | E.1 | E.1 | E.1 | E.1 | covered by `/api/chat` | N/A |

## 9. Passes

- **Pass 1: Part B + E.1 + E.3.** Lore, presence and history, plus the test
  and the hit-rate view. The tool behaviour doesn't change.
- **Pass 2: Part A + E.2.** Tools at depth, with the behavioural check.
- **Pass 3: Parts C and D.**

Each pass is a patch bump within 0.14 and updates `architecture.md` (the
layout table's gap list shrinks), the manual tome where the Familiar's
surface changes, and `RETIRED_LIMITS` where a limit he may have a rule about
goes (pass 2: "tools I don't see listed can still be reached").

## 10. Needs my human's sign-off before building

1. **Group rooms with no window (B.3).** Every reply in a busy room carries
   the whole session until 6 hours of quiet or `!new`. Some rooms reach
   hundreds of thousands of tokens.
2. **Lore placement (B.1).** A tome entry's slot setting now only applies
   to constant entries; keyword entries always land in the per-turn
   section. That changes how tomes behave, and the Tomes editor's slot
   picker should say so.
3. **Noticing's toolset (A.1).** It's ward-signed (0.14.82). These are the
   same tools, but half arrive at depth through `use_tool`.
4. **The image budget (B.4).** Leave as is (recommended), or change.

The care check stays exactly where it is, inside the thalamus block in the
per-turn section, untouched.

## 11. Not in this spec

- Trimming tool descriptions. That matters much less once the list is
  cached.
- Summarising compaction beyond the existing handoff note.
- A provider-specific native tool format. Test B ruled that out.
