# Familiar avatar piping — build spec

> **Status: Pass 1 shipped (0.14.135), Pass 2 shipped (0.14.136).** Familiar gets the *piping* for a face: the Familiar
> can pick its own mood, and any avatar app can register with Familiar, follow that mood, and get a
> live feed of what the Familiar is doing (thinking, sleepy, a new message for my human). **Familiar
> itself ships no face, no art and no Live2D.** The first client is the maintainer's own desktop app,
> kept outside this repo (ward decision, 2026-12-05). A built-in face may come later (§10).
>
> The idea goes back to "Face" in `Research/ToDo.md`: a small screen showing the Familiar's face,
> changing with its mood.

---

## 0. Rules that shape this

From `CLAUDE.md`:

- **Entity-as-subject.** The mood is the Familiar's own. The app never picks one for it. Code only
  reports *states* that are plain facts (a turn is running, it's quiet hours).
- **Every capability reachable by the Familiar.** `set_mood` carries the current mood list in its own
  description, and the same description teaches the reply tag. No always-on prompt block.
- **The LLM is not a source of exact values.** Mood names are a closed list checked in code.
- **Stripping at every outgoing boundary.** The reply tag gets the same treatment as LLM timestamps:
  removed before anything reaches a person, a platform, a store or TTS. Stripping is never switched
  off, even when the avatar piping is.
- **RULE C.** Tag handling lives in the shared reply path; §6 is the surface matrix.
- **Graceful degradation.** No avatar path can touch the chat path. If no client is registered,
  everything is inert apart from stripping. A client that goes away changes nothing for the chat.
- **No ward-sign-off file changes.** Triage, threat, noticing and `[CARE CHECK]` logic are untouched.
  The feed *reports* outbox items (triage included), and a client can never acknowledge one (§4).

## 1. Avatar clients

An avatar client is any app that shows the Familiar's face: the maintainer's desktop buddy today,
possibly a built-in pane or a VTube Studio bridge later.

- `PUT /api/avatar/clients/:id`, where `:id` is a readable slug the client picks (`desk-buddy`):
  ```json
  { "name": "Desk buddy",
    "moods": [ { "name": "happy", "label": "happy" }, { "name": "sparkle", "label": "sparkly-eyed" } ],
    "resting": "neutral" }
  ```
  Code checks it:
  - mood names are slugs (`[a-z0-9-]{1,24}`), with at most 24 moods;
  - `resting` must be one of them;
  - labels are capped at 40 characters.

  Clients are stored in `tomes/.avatar-clients.json` with `registeredAt` and `lastSeenAt`.
- `DELETE /api/avatar/clients/:id` unregisters. `GET /api/avatar/clients` lists them.
- **Active client:** a client counts as active while its feed is connected or it was seen within the
  last 14 days. The mood vocabulary is the union of active clients' moods. If a client gets a mood it
  doesn't have, it shows its resting face.

## 2. Moods — the Familiar's own

Two ways in (ward's choice: both):

1. **A tag on a reply.** `[mood:sparkle]` at the start of a reply (or alone on its last line)
   changes the face as the reply goes out. It costs nothing extra.
2. **`set_mood`,** for outside a reply: a noticing turn, mid-tool-loop, or "I'll look sleepy for a
   while."

- `src/avatar/moods.js`: `resolveMood(name, vocabulary)` matches the name or label, case-insensitive.
  An unknown name changes nothing.
- `src/avatar/avatar-state.js` keeps `tomes/.avatar-state.json`:
  `{ mood, setAt, source: 'reply'|'tool', surface }`.
  - The mood holds until the Familiar changes it.
  - After `avatarMoodHoldHours` (default 4, clamped [0.5, 48]) with no new mood, it reads as resting.
  - A corrupt file reads as resting and logs.
- **`set_mood` description**, built by code from the vocabulary:
  > I use this to change my face on {{user}}'s screen. Faces I've got right now: sparkle, sad,
  > hearts, … I can also put `[mood:name]` at the very start of a reply and my face changes as I
  > say it — the tag never shows.

  Results are plain facts: "Face set to sparkle." / "There's no 'grumpy' face. The ones I've got: …"
- **Where `set_mood` is composed:** live ward turns (web, voice, ward Discord DM) and noticing turns,
  and only while the piping is on and at least one client is active. Villager and guild turns don't
  get it. A tag that turns up there anyway is stripped and still sets the mood: the mood is the
  Familiar's own whichever room it's in, and only the ward's own clients show it.
- **Stripping:** `message-sanitize.mjs` gets `takeMoodTag(text) → { text, mood }`.
  - It removes every well-formed `[mood:…]`, and the last one wins.
  - It leaves `[moody]`, `[mood: ]` and tags inside code alone.
  - It runs at the same places as `stripLlmTimestamps` (§6).
  - On the web stream, `createMoodStreamGuard` sits beside the DSML guard. It holds back a tail that
    could still become `[mood:`, drops a finished tag, and emits an SSE `{ type: 'mood', mood }`. It
    releases a false start (`[mon…`) at once.
- **Warm reach-outs can carry a mood:** a knock whose composed text starts with a tag stores
  `item.mood`, and clients show the knock with that face.

## 3. The live feed

`GET /api/avatar/events` (SSE). The first event is a snapshot; after that, changes as they happen:

| Event | Data | Source |
|---|---|---|
| `hello` | `{ mood, moodLabel, busy, sleepy, unread, vocabulary }` | current state |
| `mood` | `{ mood, label, source, at }` | tag or `set_mood` |
| `busy` | `{ surface, since }` | a ward-facing turn started (the turn recorder: my human's message saved) |
| `idle` | `{ at }` | that turn's reply or cut-off landed |
| `sleepy` | `{ sleepy: true\|false }` | ward-local quiet hours (`warmthQuietHoursStart/End`, `wardTimeZone`) with no turn in the last 30 min |
| `outbox` | `{ id, kind, title, body, mood?, ts }` | a new pending outbox item |
| `reply` | `{ turnId, text, surface, at }` | a reply to my human landed (0.14.137): the turn recorder's `finish`, or `deliverReply` in the ward's Discord DM. Mood tag already gone. Never for a room someone else is in, and never for a reply to someone else typing (a listed web speaker, the Claude Code bridge). Already in the chat, so nothing to mark seen. |
| `ping` | `{}` | every 25 s |

- Connecting also marks the client seen (`?client=<id>`).
- `GET /api/avatar/state` returns the same snapshot for clients that poll. If the feed drops,
  clients should poll every 10 s.
- `busy`/`idle` are set from the turn recorder (`src/sessions/turn-record.js` callers), the one seam
  every surface already goes through. That hook is wrapped so a failure only logs.
- Only ward-facing turns count as busy. A villager or guild turn shows nothing, so a client on my
  human's desk never says when someone else is talking to the Familiar.

## 4. Outbox delivery records

`POST /api/outbox/:id/seen { surface: "<client id>" }` adds `seenBy[surface] = ts` to the item.
**It never acknowledges the item.** The web chat stays where a message becomes part of the
conversation, and a triage item still settles only when my human replies. The record is there so
"did my human's desk show it?" is answerable.

## 5. Settings and off-switches

- `avatarEnabled` (default ON, inert until a client registers), with a Settings toggle *"Let avatar
  apps show my Familiar's face"* (console↔UI parity), and `avatarMoodHoldHours`. Both are written
  through `writeSettings` and in `SERVER_SYNCED_KEYS`.
- `PROTO_FAMILIAR_AVATAR_DISABLED=1` turns off the endpoints and the feed, and keeps `set_mood` out of
  every toolset. Tag stripping stays on.
- Everything sits behind the Tailscale gate like the rest of the API.

## 6. Surface matrix (RULE C — fill in the landing commit)

| | web live turn | web tool rounds | Discord ward DM | Discord villager / guild | voice call | background loops |
|---|---|---|---|---|---|---|
| tag stripped before display, store, TTS | stream guard + stored reply | closing-round text | `deliverReply` | `deliverReply` | reply stream before TTS | reach-out text; noticing reach-out |
| tag sets the mood | yes | yes | yes | yes | yes | reach-out → `item.mood` |
| `set_mood` composed | yes | yes | yes | no | yes | noticing only |
| `busy`/`idle` | turn recorder | — | turn recorder | no (not ward-facing) | turn recorder | no |
| `reply` | turn recorder `finish` | — (the reply lands once, at the end) | `deliverReply` | no (not ward-facing) | turn recorder `finish` | no (their messages already arrive as `outbox`) |

## 7. Tests

- `takeMoodTag`:
  - leading, trailing-line and middle tags;
  - several tags (the last wins);
  - unknown names (stripped, mood unchanged);
  - `[mood:]`, `[moody]`, code fences;
  - CRLF.
- Mood stream guard:
  - a tag split across deltas;
  - a false start released;
  - a lone `[` held to `end()`;
  - no tag ever forwarded.
- `resolveMood` and the vocabulary union; the hold and return to resting with an injected clock.
- Client registration validation: bad slugs, too many moods, `resting` not in the list, long labels.
- **Pipeline (watched failing first):** a streamed `/api/chat` turn with a stubbed provider replying
  `[mood:sparkle] hi there`:
  - the stream has no tag and has one `mood` event;
  - the stored reply is `hi there`;
  - `/api/avatar/state` says `sparkle`;
  - an open `/api/avatar/events` connection receives `busy`, `mood` and `idle` in that order.
- **Pipeline:** a Discord ward DM turn with a tag. The sent text is clean and the mood is set.
- `set_mood` through `executeToolCall`: composed only with an active client and the piping on; an
  unknown-name result lists the faces.
- `POST /api/outbox/:id/seen` records without acknowledging. A triage item stays unacknowledged.

## 8. Docs, manual tome, versioning

- `docs/architecture.md`: the avatar piping (clients, state, feed) and where the tag is stripped.
- **Manual tome:** a *My face* entry covering what an avatar app can show, what I can do (the tag,
  `set_mood`) and the Settings toggle. Bump `MANUAL_TOME_VERSION`.
- **Versioning:** patch bumps (0.14.x). This is groundwork. The minor is kept for a milestone that
  gives Familiar a face of its own.

## 9. Passes

1. **Moods.**
   - `takeMoodTag` and the stream guard at every §6 boundary;
   - the state with its hold;
   - client registration and `GET /api/avatar/state`;
   - `set_mood` and the reach-out mood;
   - the Settings toggle and the manual tome entry;
   - both pipeline tests.
2. **The live feed.**
   - `/api/avatar/events` with `busy`/`idle` from the turn recorder, plus `sleepy` and `outbox`;
   - `reply` (0.14.137): each reply to my human, so a desk app can say it in a bubble;
   - `POST /api/outbox/:id/seen`;
   - the feed pipeline test.

## 10. Later: a face of Familiar's own (not in this spec)

Explored 2026-12-05 and recorded so it isn't lost:
- A built-in face would use **layer kits**: flat transparent part pictures stacked like a paper doll,
  with per-layer colour tinting. That way the app never runs Live2D. That matters because Live2D's
  SDK licence would likely treat an app that loads people's own models as an "Expandable
  Application", which needs review even for small publishers.
- A kit drawn by an artist ships only with that artist's written permission. Its manifest always
  carries a `credit` block that the app shows wherever the face appears, and the app refuses a kit
  without one.
- An exporter spike proved parts can be rendered as separate aligned layers and recoloured. It lives
  outside the repo.

## 11. Open questions for the ward

1. **How long a mood lasts.** Recommended (and used unless changed): until the Familiar changes it,
   back to resting after 4 hours.
2. **Can the Familiar change its own look later?** That belongs to the client, not to this piping.
