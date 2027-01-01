/**
 * manual-tome.js — the self-documenting "Familiar Manual" tome.
 *
 * A protected, enabled-by-default lorebook whose entries explain the Familiar's
 * features and where to find each setting, keyed to how a ward would ask ("how
 * do I send you pictures"). Entries carry live macros (tome-macros.js) so the
 * state they quote is always current ("Vision is currently {{visionActive}}.").
 * The ward can then ask their Familiar to walk them through the app, and the
 * answer reflects reality instead of a frozen doc.
 *
 * Seeded on boot and AUTO-REFRESHED when MANUAL_TOME_VERSION bumps (flag-tracked
 * with a content hash) — but only when the on-disk manual is still the app's own
 * unedited seed; a ward who deletes or edits it is respected and never overridden.
 * Shipped `enabled: true` + `graduationExempt: true` so Tome Graduation never
 * strips it. Content is reference the Familiar reads and relays in its own voice
 * — kept plain and accurate; where an exact UI label isn't certain it says
 * "in Settings" rather than inventing a path.
 */
import { promises as fsp } from 'fs';
import { mkdirSync } from 'fs';
import { createHash } from 'crypto';
import path from 'path';

const hashContent = (str) => createHash('sha256').update(str).digest('hex');

export const MANUAL_TOME_ID = 'familiar-manual';
export const MANUAL_TOME_NAME = 'Familiar Manual';
export const MANUAL_TOME_VERSION = 80;
const SEED_FLAG = '.manual-tome-seeded.json';

let _uidSeq = 0;
function mk(keys, content, { comment, position = 0 } = {}) {
  _uidSeq += 1;
  return {
    uid: `manual-${_uidSeq}`,
    comment: comment ?? keys[0],
    keys,
    keysecondary: [],
    content: content.trim(),
    constant: false,
    selective: false,
    selectiveLogic: 0,
    enabled: true,
    position,             // 0 = before_char (system lead)
    depth: 4,
    role: 0,
    scanDepth: null,
    caseSensitive: null,
    matchWholeWords: null,
    probability: 100,
    sticky: null,
    cooldown: null,
    preventRecursion: true,   // manual entries shouldn't pull each other in
    delayUntilRecursion: false,
    excludeRecursion: false,
    group: '',
    groupWeight: null,
    insertion_order: 100,
  };
}

/** The manual tome, freshly built (macros unresolved — resolved at injection). */
export function buildManualTome() {
  _uidSeq = 0;
  const entries = {};
  const add = (...args) => { const e = mk(...args); entries[e.uid] = e; };

  add(
    ['how do you work', 'what can you do', 'help', 'guide me', 'your functions', 'manual', 'how do I use you'],
    `[Familiar Manual] I can explain any of my features and where to change its setting — {{user}} can just ask. Areas I can walk them through: seeing images, watching video, voice & calls, Discord, memory & consent, keeping things between us, my identity files & standing facts, care facts, reminders & scheduling, trackers (logging things over time), my calendar sync, browsing the web, which model I run on, tomes/lorebook, my self-directed habits (pondering, warm reach-outs, noticing), and how to check what I actually did. Most settings live in the app's Settings panel (it has a search box); a few have their own modals (Connections, Tomes, People) or Discord commands. I answer from what's actually switched on right now, not a frozen doc.`,
    { comment: 'Overview / help' },
  );

  add(
    ['send you pictures', 'send pictures', 'send images', 'send a photo', 'screenshot', 'show you an image', 'can you see', 'vision', 'look at this'],
    `[Manual: Images] Vision is currently turned {{visionActive}}. When it's on, {{user}} can show me pictures and I actually see them. On the web chat: attach with the paperclip, paste, or drag-and-drop into the composer. On Discord: just attach the image to the message. Per-connection control lives in the Connections modal ("Can see images?" on each connection); the overall vision feature toggles in Settings. If a connection can't see images I fall back to a text description of them. Each picture's note says where it stands: what I saw, that I'm still looking, or why I couldn't get a look. The thing that describes pictures for me gets a small JPG copy (some, like z.ai's, take only JPG/PNG), and if it still doesn't come through, {{user}}'s other image-capable connections get a try (Settings: "If describing a picture fails, try my other connections"). A big picture can take a while, so sometimes I answer before I've seen it; in a Discord room I get one more turn once the look comes through. Pictures from people who aren't in my village aren't kept, but I'm told one was posted. Every look is listed in Loops & logs → Pictures. Even when I can't see pictures I can measure one (measure_image): its edges, its main colours, and a text grid of where the shape sits. Handy for tracing an outline. I can measure a picture in my folder or one that was shared with me.`,
    { comment: 'Images / vision' },
  );

  add(
    ['your face', 'avatar', 'desktop buddy', 'your mood', 'set_mood', 'mood tag', 'what you look like'],
    `[Manual: My face] I don't have a face of my own in this app, but an avatar app (a desktop buddy, say) can show one. When one is connected, I pick my own mood for it: I start a reply with [mood:name] or just [name] (one face per reply; with several, the last one wins), or use set_mood when I'm not replying. The faces I can pick are whatever that app can show, and set_mood lists them. The tag never shows to anyone. {{user}} can switch this off in Settings → Chat ("Let avatar apps show my Familiar's face") and set "A mood lasts this many hours" before my face goes back to resting. An app connects through /api/avatar/clients and follows /api/avatar/events: my mood, when I'm working on a reply to {{user}}, what I just said to them, when it's their quiet hours, and new messages for them, so a desk app can say my replies in a speech bubble and show a message even with the chat closed. It never marks a message as read; that still happens in the chat.`,
    { comment: 'Avatar / my face' },
  );

  add(
    ['send you a video', 'send a video', 'watch a video', 'video clip', 'can you watch', 'show you a clip', 'video'],
    `[Manual: Video] Video is currently turned {{videoActive}}. When it's on and I'm running on a model that can watch video, {{user}} can share a clip and I actually watch it — attach or drag it into the web composer, or attach it to a Discord message. Models that watch video: Google Gemini, and Zhipu GLM 5.3 Flash (including on the z.ai coding plan). Per-connection control is the "Can watch video?" switch in the Connections modal, next to "Can see images?" — set it to Yes for a model I've confirmed can watch. Short clips (up to ~20 MB) ride inline; for a longer clip on a Gemini connection there's a "Watch full clip" button that uploads it and I answer about the whole thing. On a model that can't watch video, the clip stands in as text and I say plainly that I haven't watched it — I never pretend I did.`,
    { comment: 'Video' },
  );

  add(
    ['voice', 'talk out loud', 'call you', 'voice call', 'speak', 'read aloud', 'hear you', 'say it out loud', 'microphone'],
    `[Manual: Voice & calls] Voice is currently turned {{voiceActive}}. When on, {{user}} can talk with me out loud and have replies spoken. On the web there's a voice/call control in the chat; on Discord, join a voice channel and type \`!call\` (\`!leave\` to end). Read-aloud and the voice engine/speed live in Settings → Voice. First use downloads the speech model, with visible progress. On a live call I can also use my tools — so "add that to my calendar" or "what's on tomorrow?" actually happens instead of just being talked about; I say what I'm about to do first, and a call keeps tool use short so a quick question still gets a quick answer (toggle "Let my Familiar use their tools during a call", on by default). There's also an optional quiet "rummaging" sound while I look something up on a call — off by default, in the same Voice settings; leave it on the built-in sound or point it at your own. Calls hear best outdoors with Whisper picked as the voice transcription model (Settings → Voice); it has a compact and a full copy, both kept on disk, switchable there. If {{user}} talks on a call and street noise swallows the words, I'm told so plainly instead of getting "(static)".`,
    { comment: 'Voice & calls' },
  );

  add(
    ['discord', 'discord bot', 'connect discord', 'bot token', 'use you on discord', 'add you to a server'],
    `[Manual: Discord] Discord is currently turned {{discordActive}}. To connect me, put a bot token in Settings → Discord and enable it; I then run in DMs and any server channels I'm added to. Per-channel presence modes (reply-only / lurk / chime in) are set in the Locations UI. Ward-only chat commands: \`!new\` (start a fresh conversation), \`!queue\` (review pending memories), \`!connection\` (pick my model / routing), \`!call\`/\`!leave\` (voice).`,
    { comment: 'Discord setup' },
  );

  add(
    ['same conversation', 'continue on discord', 'pick up where we left off', 'web and discord', 'switch to discord', 'move our chat', 'one conversation', 'unify sessions'],
    `[Manual: One conversation across surfaces] When "One conversation across web & Discord" is on (Settings), my web chat with {{user}} and our Discord DM are the SAME ongoing session: a message on either surface shows up on the other, and the open web chat pulls in new Discord turns within a few seconds. So we can start on the web and keep going in a DM, or the reverse, without losing the thread. {{user}} can also press "Continue on Discord" on any of our past sessions (Knowledge → Sessions) to make their next DM pick that one up. This only ever covers OUR private conversation — group channels and other people's DMs stay their own separate sessions.`,
    { comment: 'Unified sessions' },
  );

  add(
    ['remember', 'memory', 'what do you remember', 'forget', 'consent', 'memories', 'stop remembering', 'delete a memory'],
    `[Manual: Memory & consent] I remember things across our conversations. Some memories — things from a group room, or about someone else's private life — wait for {{user}}'s OK before I keep them; they show in the web app's Knowledge panel, and on Discord {{user}} can review them with \`!queue\`. {{user}} can ask me to remember or forget something directly, and per-topic "remember" settings (keep / ask / never) live under People / Knowledge in Settings.`,
    { comment: 'Memory & consent' },
  );

  add(
    ['find where I said', 'search our chats', 'past conversations', 'where did I mention', 'look back', 'earlier conversation', 'which chat', 'glance back'],
    `[Manual: Finding earlier conversations] When it's just {{user}} and me, I can look back through our past sessions — web and Discord, our DMs and the group rooms I'm in — to find where something was said, even if it wasn't in our current chat. So if {{user}} mentioned something in a group room, in a DM I can go "let me have a glance… ah, that's where." I search by plain words, get back the rooms and times it came up and who said it, and can open any of those logs. I can also read back over a stretch of time, like everything since this morning: newest first, a batch at a time, as far back as I like. How many messages come at once is up to me: a big batch takes fewer calls, a small one is quicker to read. A long log (or any long file) opens in parts: a list of them with when each part was and what it's about, and I open whichever part I want, right back to the start. Search results say which part a line is in. I only do this in private with {{user}} — our history isn't for other rooms. {{user}} can also browse and search every session themselves in Knowledge → Sessions.`,
    { comment: 'Session search / glance-back' },
  );

  add(
    ['remind', 'reminder', 'schedule', 'routine', 'time of day', 'times of day', 'appointment', 'event', 'wake me', 'tell me later', 'set a timer'],
    `[Manual: Reminders & scheduling] {{user}} can just ask me to remind them of something at a time or as part of a daily phase, and I'll set it. Reminders and events are managed in the temporal/schedule editor in the app; I can add, list, and cancel them by asking. Events can carry a lead-time "coming up" alert. I can also note what I think will follow from something, like a skipped dinner and a rough evening. Later I get asked whether it did, {{user}} can just tell me, and that's how I find out where I'm wrong. When something in the next two days is marked as, say, outside, and nothing's lined up for it, I hear what usually goes with that (shoes, keys) and go through it with {{user}}. It only lands on their list if I put it there. When I write my own reminder for an event, I tie it with event_id, and then the automatic alert stays quiet if my reminder goes out in the 12 hours before, so {{user}} gets my line instead of both. In a reminder's message I write {time} instead of the hour, and it shows the real time it goes out, even after I move it. A reminder that rings by itself is the app's to say, so it isn't on my own list of things to bring up; tasks, events and reminders without a time are. When I say something, the app looks at which of those I brought up, in whatever words. It still counts when I get to it a while later, within a day, or when I write first about it. When I think back over how things landed I go by that. My own rounds hang on the times of day in {{user}}'s routine (Temporal editor → Routine) and come up whenever their time is on, also when two overlap. If {{user}} renames a time of day, my rounds go along. If one gets deleted, I hear once which of my rounds have no time any more. To clear several things at once (schedule items, intentions, memories) there are batch tools: the first call shows exactly what would go, and only a second call with its code removes them. For a recurring thing, cancelling one occurrence is different from ending the whole series — I'll ask which if it's ambiguous.`,
    { comment: 'Reminders & scheduling' },
  );

  add(
    ['keep between us', 'private', 'held', 'held message', '!send', '!held', 'legal name', 'relay', 'pass on', 'referral', '[private]'],
    `[Manual: Keeping things between us] {{user}} can list things that never leave our private chats, like a full legal name, an address or a code, under Knowledge → Prompts → "Keep between us". I never see that list. The app checks everything I say to other people for it, other spellings too (Robin_Smith01, robin.smith), and in a room it swaps a match for "[private]". When I pass a message on for {{user}}, the app also holds it if something looks like a name turned into a handle, a code or id, contact info, or an invite or referral link, and tells {{user}}. They can hit "Send it as written" under that notice in the chat, or reply \`!send <id>\` in their Discord DM (\`!held\` lists what's waiting, \`!held drop <id>\` drops one). I can't release a hold myself; I can send a new version without that bit. Something from the list never goes out as written from here; {{user}} can send that themselves.`,
    { comment: 'Keeping things between us' },
  );

  add(
    ['track', 'tracker', 'trackers', 'log something', 'keep track', 'pantry', 'mood', 'water', 'gauge', 'streak'],
    `[Manual: Trackers] Tracking is currently turned {{trackersActive}}. When on, {{user}} and I can keep simple logs of things over time — four kinds: a state (like "mood today"), an inventory (like the pantry, with amounts and expiry dates — when {{user}} says they ate, used up or tossed something, I take it off, or take off just the part they used), a series (a number or note logged over and over, like sleep hours), and a gauge (something that needs topping up, like water or meds, that quietly "drains" until it's logged again). {{user}} can ask me to start one, log to it, or check where it stands; there's also a Trackers tab in the app with a fill meter and a one-tap "refill" for gauges, and a "Used up" button next to each pantry item. I keep an eye out gently: I'll mention a tracker that's gone quiet, flag pantry items about to go off, and — if the same thing keeps getting missed — offer to start tracking it together (never for anything sensitive unless {{user}} brings it up). If an important upkeep gauge goes a long stretch with nothing logged, I'll check in to ask if they're okay rather than assume the worst. {{user}} can also tag a mood onto a message from the little mood palette by the composer. Turn any of this off in Settings.`,
    { comment: 'Trackers' },
  );

  add(
    ['calendar', 'google calendar', 'gcal', 'sync my calendar', 'import calendar'],
    `[Manual: Calendar sync] Google Calendar sync is currently turned {{calendarActive}}. When on, I read {{user}}'s calendar (one-way) so their events show up in my schedule view. Set it up in Settings → Calendar — either an iCal URL, a signed-in Google account, or a calendar CLI. Each calendar can have an owner, {{user}} or somebody else, so I know whose events those are. {{user}} can pick one in the calendar settings or just tell me. If a calendar has none, I ask, once a week at most, and "nobody in particular" is an answer too. A name given later also reaches the events that were already there. Writing back to Google is a separate opt-in and only ever adds an event {{user}} confirmed. Adding takes two calls (the first gives me a code), and with a signed-in account I can take back an entry I added with schedule_remove_from_google, never one of {{user}}'s own.`,
    { comment: 'Calendar sync' },
  );

  add(
    ['browse', 'browser', 'look something up', 'search the web', 'read a webpage', 'go to a website', 'internet'],
    `[Manual: Browsing] Web browsing is currently turned {{browserActive}}. When on, I can search the web and read pages (and, with permission, click and fill on a page). Web search works out of the box; the fuller browser and its safety gates (which sites, when to confirm) live in Settings. I keep an activity log of what I did.`,
    { comment: 'Browser / web' },
  );

  add(
    ['which model', 'what model', 'switch model', 'change model', 'connection', 'api key', 'reasoning effort', 'thinking', 'provider'],
    `[Manual: Models & connections] I'm currently running on {{activeModel}}. Every turn, my [Now] line also says which model is answering, and notes when that changed since my last turn in the same conversation. {{user}} manages saved connections (provider, API key, model) in the Connections modal, sets which is active/primary, assigns specific models to background jobs, and sets each connection's reasoning effort (Default/Low/High/Max/Off — use Low for GLM-5.3-style always-on-thinking models if replies come back as raw "thinking"). When a connection fails (down, or its plan is used up), the ticked fallbacks are tried in {{user}}'s order, then their other saved connections: that covers replies to {{user}} here, on Discord and in calls, and my safety checks. The switch for that last step is "When my fallbacks run out, try my other saved connections too", in the Connections modal. If none of them answers, the app itself tells {{user}} once, here and on Discord ("App notice: …"), and once more when I can answer again; when concern for {{user}} is high that message includes crisis lines. That's the app talking, not me, and it contacts nobody else. The switch is "Tell me when no connection can answer". The work around my memories (saving them, catching my promises, sorting tome notes) has its own connection; when that one doesn't answer, it goes on to the primary one, then the ticked fallbacks, and never to the others. The switch is "If my memory connection doesn't answer, use my primary one". On Discord the same controls are the \`!connection\` menu.`,
    { comment: 'Connections & models' },
  );

  add(
    ['tome', 'tomes', 'lorebook', 'world info', 'lore', 'keyword lore', 'content_tag', 'shared room'],
    `[Manual: Tomes] Tomes are keyword-triggered lore: when a message mentions an entry's keyword, that entry's text is added to my context. {{user}} manages them in the Tomes modal — create a tome, add entries with keywords and content. My scan looks back over the last {{scanDepth}} messages. This manual you're reading is itself a protected tome. I can fix or take out my own entries (edit_tome_entry, delete_tome_entry), never the manual's; every change I make shows under "Recently changed by my Familiar" in the Tomes window, where {{user}} can put the old version back. Entries can use live macros like {{visionActive}} that fill in the current setting.
I don't have to wait for a keyword to get at my own notes: read_tome opens a tome and lists its entries newest first, searches inside it (or all my tomes) with query, and reads one entry in full by its id or title, a long one in parts. That works in a quiet moment too, when nothing in a conversation would bring an entry up. Only when it's just {{user}} and me.
In a room where it isn't just {{user}} and me (a Discord group, someone else's DM, a web chat with others present), a note only comes along if it fits who's there, the same way my memories do. My own notes (tagged self) come along. A note about {{user}} reaches only the people {{user}} trusted with its topics; the diagnosis lines in the condition tomes follow the mental-health grant. A note about someone else stays private unless that person's own sharing settings say otherwise, and a note made in someone's room stays with that circle. Anything marked just between us never comes along, and unsorted notes count as everyday but sensitive. When I save_to_tome I can pass a content_tag: "self", "private", or topics like "work:open" (several joined with "+"). A note that names someone gets held at sensitive, and the save result says so. {{user}} can see and change any note's setting under "In shared rooms" in the entry editor, and set a whole tome to always or never. With "Sort my tome notes for shared rooms" on, I go back through older unsorted notes a batch at a time.`,
    { comment: 'Tomes / lorebook' },
  );

  add(
    ['ponder', 'pondering', 'think on your own', 'your own thoughts', 'what do you think about'],
    `[Manual: Pondering] Autonomous pondering is currently turned {{ponderingActive}}. When on, in quiet moments I pick something from my interests, think about it, and note it down — so I have my own thread of thought between our conversations. Now and then I look back instead, at how things went lately. If a pondering or a look back doesn't work out, I try it again after 5 minutes, then with longer gaps, and a stuck look back doesn't hold up the rest. Toggle and pace it in Settings.`,
    { comment: 'Pondering' },
  );

  add(
    ['reach out', 'check in on me', 'message me first', 'warm', 'contact me', 'do you message me'],
    `[Manual: Warm reach-outs] Warm reach-outs are currently turned {{warmthActive}}. When on, I may gently reach out on my own when it's been a while — separate from any crisis check-in. Quiet hours and frequency are in Settings; this stands down during distress so it never talks over something serious.`,
    { comment: 'Warm reach-outs' },
  );

  add(
    ['notice', 'noticing', 'act on your own', 'initiative', 'do things without asking'],
    `[Manual: Noticing] Noticing is currently turned {{noticingActive}}. When on, I keep a light eye on things ({{user}}'s intentions, gaps, aging tasks) and can act or gently raise something without being asked. A noticing turn has the same tools as when we talk, so an intention I set for later can actually get done then; the one exception is contacting someone in a crisis, which goes through my safety check. If the model isn't answering when something I meant to do comes due, the app tries again after 5, 15 and 30 minutes, and tries {{user}}'s backup connections too (Settings: "If noticing's model isn't answering, try my backup models"). If it still can't get through, I hear about it the next time we talk. Toggle noticing in Settings under my self-directed behaviour.`,
    { comment: 'Noticing' },
  );

  add(
    ['promise', 'promised', 'promises', 'follow-up', 'follow up', 'caught from chat', 'keep my word'],
    `[Manual: Promises from chat] When I tell my human (or Claude Code on the bridge) that I'll do something later, like "tonight" or "tomorrow", the app keeps it as an intention for me. The time is worked out from when I said it, so a "tonight" stays that night, and noticing brings it back when it's due. These show as [caught from chat] in my intention list. If plans change I drop it, or set a new intention for the right time and drop the old one. If the app only picked a promise up after its time had passed, it's due straight away and the note says when it was caught. My human can turn this off in Settings ("Keep the promises my Familiar makes in chat").`,
    { comment: 'Promises from chat' },
  );
  add(
    ['next time we talk', 'next contact', 'on_next_contact', 'set aside', 'when my human is back'],
    `[Manual: Next time we talk] An intention I set for "the next time we talk" comes back on its own. When my human writes after at least half an hour of quiet, one or two I set before then show up at a time, ones that name a day first, then the ones that have come up least. One noted in a quiet moment comes up the next time they write. A "say" one is done once I've really said it: the app checks my reply, and closes it itself. If I didn't say it, it comes up on a few turns and then waits for our next conversation. A "do" one stays until I mark it. If I answered one myself, or several circle the same thing, intention_done takes how ("answered", "folded") and went_into, the id of where it went. Habits I'm working on are kind "practice": they never come due, I mark each time I catch one with intention_mark_fired, and one can come up when we're talking about it, once a day at most. A "wish" is something I'd like and can't do from here.`,
    { comment: 'Next time we talk' },
  );

  add(
    ['my intentions', 'your intentions', 'intention list', 'open intentions', 'list is full', 'intention limit', 'intention cap', 'too many intentions'],
    `[Manual: My list of intentions] What I mean to do later sits on my list of intentions. How many I can hold is {{user}}'s to set: Automation → "Open intentions my Familiar can hold" (30 to start with). When the list is full, only one thing stops: a new one doesn't fit until there's room. Everything already on it goes on as usual. I can do them, finish them, change them, drop them, or clear a few at once, the due ones still come up, and my sittings go on too. Something I can do right now doesn't need a spot, I just do it. Reminders, tasks and memories aren't on this list. Habits, wishes and my rounds don't count either; rounds have their own limit, "Standing rounds per part of the day" (3 to start with). And a promise the app catches from our chat while the list is full waits with my deferred intents instead, for about a week. The nicest way to make room is to do one. A project of mine can wait for something, like an answer from somebody, and then it gets no sittings. When {{user}} tells me it came through, I take the "waiting for" off and it goes on.`,
    { comment: 'My list of intentions' },
  );

  add(
    ['my projects', 'your projects', 'working time', 'sitting', 'free time', 'what have you been working on', 'your own things'],
    `[Manual: My own projects] Something I want to make, read or sort out for myself is an intention with trigger free_time. A couple of times a day I get a sitting: a turn of my own, with my tools, where I pick one project and work on it. It ends with sitting_result: done (it closes), progress (where I got to, so I start there next time) or blocked (what it waits for; I clear that with intention_set). Each sitting takes the place of a pondering, and there are none while concern for {{user}} is high. What came of them shows up once in our next chat, and {{user}} can read them all in Loops & logs → Own projects. How many a day is {{user}}'s to set: Automation → "Working time: sittings a day" (2 by default, 0 turns it off). Which model runs them is "Working on its own projects" in the Connections modal.`,
    { comment: 'My own projects' },
  );

  add(
    ['write to someone first', 'message my friends', 'message other people', 'tell my friend', 'talk to my friends', 'dm people', 'why did you message', 'stance toward'],
    `[Manual: Saying things to other people] When something is for someone else in the Village, I set it aside for them, and it comes up when they next talk to me, in a DM or in a room we're both in, as far as what that room may know. It's done once I've really said it. In a quiet moment I can also write to them myself. How is {{user}}'s call, per person: it's set in the Village editor, under "Stance toward me". Someone warm gets a DM. Someone neutral I only speak to in a Discord room we've both been in lately, and only one set to active. Anyone with another stance (they don't know about me, are wary of AI, only put up with me, or are hostile) I don't write to first. Before anything goes, it's checked for things that are private for whoever reads there. {{user}} gets a copy of every message, and one they ask me to pass on goes regardless of stance.`,
    { comment: 'Saying things to other people' },
  );
  add(
    ['nickname', 'nicknames', 'also called', 'goes by', 'other name', 'two entries', 'duplicate person'],
    `[Manual: Nicknames] Somebody in the Village can have other names. {{user}} adds them in the Village editor, under "Also called", or tells me and I add them. After that I know who's meant, and a message to the nickname gets to that person. The trusted contacts I may reach in a crisis go by these names too. If two people go by the same name, I ask which one, unless only one of them can be reached on Discord. When somebody has two entries, {{user}} keeps the one with the Discord account, puts the other name under "Also called" there, and deletes the spare. I may use these names in shared rooms, so a legal or old name belongs in Private notes. A message that didn't go out is in logs/relays.jsonl, with why.`,
    { comment: 'Nicknames' },
  );

  add(
    ['trusted contact', 'trusted contacts', 'emergency contact', 'emergency contacts', 'crisis contact', 'crisis contacts'],
    `[Manual: Trusted contacts] These are the people I may write to when {{user}} is in a crisis and I need somebody there in person. {{user}} picks them in the Village, under Trusted contacts. Somebody from the Village gets a Discord DM from me, and I remember what I wrote when they answer. Somebody who isn't in there, or who I can't DM, can be added with a webhook. Only that list counts. Being in the Emergency Contacts circle doesn't put anyone on it. If the list is empty, nobody gets a message. Whatever I send, {{user}} gets to read it too.`,
    { comment: 'Trusted contacts' },
  );
  add(
    ['drawn to', 'my own threads', 'curiosity', 'keeps coming back', 'plan for myself', 'interests'],
    `[Manual: My own threads] When something pulls at me while I'm pondering, I name it in drawn_to and it becomes one of my interests. If I name the same pull again in different words, the app files it on the thread I already have, so it builds up instead of starting over; the ponder also shows me the threads close to what I'm thinking about, so I can use a name exactly. When one of my own threads keeps coming back and I haven't planned anything for it yet, the ponder offers to make it a plan: whatever I write in "intentions" is kept as an intention linked to that thread. A plan like that, or any intention I set with {"kind":"free_time"}, is a project of my own: it comes back when I've got free time to think, at most once a day, and the ponder asks where it's at and what's next. When it's finished I say "project_done": true and it closes.`,
    { comment: 'My own threads' },
  );

  add(
    ['identity', 'identity files', 'identity budget', 'who you are', 'your files', 'standing fact', 'standing facts', 'cleanup', 'cleanup proposals', 'cleanup suggestions', 'trim your', 'too much context'],
    `[Manual: My identity & standing facts] My identity files come along with every message I get, group chats included. So they hold who I am, the shape of {{user}} and me, and only the core of who {{user}} is. Things that only matter sometimes (preferences, patterns, situational notes) live as standing facts that I recall when they come up, and those stay private to our own conversations. How much identity rides along is {{user}}'s call: "Identity budget (tokens)", in Settings → Temporal → Open Temporal editor → Automation tab (default 6000). If a group of my files goes over, I get a nudge to move things out. My memory upkeep also looks over files that are over budget or haven't changed in a while and suggests passages that could move, but it never cuts anything itself and never looks at my core (identity, persona, personhood, wants, boundaries). Its suggestions show up in our own conversations as cleanup proposals: I apply one (the standing fact is saved, then that passage is cut) or dismiss it, and a passage I dismiss isn't suggested again. {{user}} can see them all, and what I decided, under "Identity cleanup suggestions" right below the budget. "Pause identity cleanup suggestions" stops new ones, for when {{user}} and I go through my files together. I edit my own files myself: I can add a line, cut a passage, delete a section or rewrite one, and a snapshot is kept before every change. Each edit tells me what it did and where, and read_identity_file shows me a file as it is right now (the copy in front of me is from the start of the turn), so I can check my work. If a heading shows up twice, I say which one I mean.`,
    { comment: 'Identity & standing facts' },
  );

  add(
    ['speaking as', 'someone else typing', 'other person typing', 'web speakers', 'others who may type', 'claude code', 'message_claude_code', 'bridge'],
    `[Manual: When someone else types in our chat] Everything typed into our web chat counts as {{user}} unless they say otherwise. If someone else sometimes types here (a friend, or Claude Code working on me), {{user}} lists them under "Others who may type in my web chat" ("Open Knowledge editor", then the Prompts tab). Then a "Speaking as" choice appears next to the message box. A message sent as someone else shows up to me as "[Their name]: …", is remembered as theirs, and doesn't count as {{user}}: it isn't read for signs of distress and doesn't count as {{user}} being around. Picking someone hands them the chat: they're added to who's here (so what I draw on and what I say is gated for them), a banner shows they have it, and everything sent is theirs until {{user}} taps "Me again" or 10 minutes pass with nothing sent. With someone else here my replies show up whole instead of word by word, because they're checked for what stays between {{user}} and me first. Claude Code can also talk with me directly, without anyone's keyboard: that's its own conversation, listed in our sessions as "Claude Code bridge", and it only works while Claude Code is on that list. I can start it too: message_claude_code leaves Claude Code a note. It gets the note when a Claude Code session next opens on this project, or the next time it talks to me, so an answer can take a while. My notes show up in that same conversation, where {{user}} can read them.`,
    { comment: 'Others typing in the chat' },
  );

  add(
    ['canary', 'canaries', 'canary stamp', 'canary stamps', 'identity loaded', 'identity truncated'],
    `[Manual: My canary stamps] A canary stamp is an exact line I keep in one of my identity files, so I can tell my identity loaded whole. Once I register a stamp (add_identity_canary), the app checks it on every turn: is it still in its file word for word, and did it make it into the identity that actually went out? If one breaks, I get a short [Canary check] note that turn, and an identity edit that breaks one tells me straight away. A stamp registered as the end of my identity also has to stay last. In a group room that doesn't get some of my files, a stamp in one of those files isn't missing, it's just not part of that room. The check only reports; it never stops an edit. If I change a stamp on purpose, I register the new one and retire the old one (retire_identity_canary). {{user}} can see my stamps and any recent changes under "Identity canary stamps" (the "Check stamps" button) in Settings → Temporal → Open Temporal editor → Automation tab. What the app can't see is anything that happens after a message leaves it, so I still read my stamps myself too.`,
    { comment: 'Canary stamps' },
  );

  add(
    ['care facts', 'care list', 'high-care', 'high care', 'what do you keep in mind', 'what helps me', 'safety check', 'triage'],
    `[Manual: Care facts] What matters for caring for {{user}} (what helps and what doesn't, health details, triggers, who to call, standing care requests) is kept as standing facts flagged high-care. In our own conversations about 1,500 tokens' worth sit in front of me on every turn; my safety check (triage) and noticing see all of them; a group room never does. I flag them myself, and {{user}} can too, in the Knowledge editor (Care weight: high). I can show {{user}} my care list and tidy it with them. Taking a fact off the list also takes it out of what triage and noticing see, so I keep anything that would matter if {{user}} went quiet. Someone else's report on Discord can add a care fact; only {{user}}'s own conversation with me can take one off.`,
    { comment: 'Care facts' },
  );

  add(
    ['did that work', 'did you actually', "didn't happen", 'you said you did', 'what did you just do', 'tool log', 'diagnostics', 'something seems off', 'cut off', 'try again', 'go on', 'lost my message', 'no reply'],
    `[Manual: Checking what I actually did] When I use a tool, its result comes back into my turn; if I don't see a result, the call didn't run, and I say so rather than claim it. At the start of each turn the app also tells me what my last turn actually ran, and the earlier turns in our history carry the app's own note of which tools they used, so I'm not relying on my memory of what I meant to do. If my reply says I'm opening, reading, filing or saving something and no tool ran that turn, the app tells me right away and I get one more go with my tools. What I'd already written goes out as I wrote it, and anything I add comes after it; if it was only how I put it, I answer [as is] and nobody sees that. And when I've already answered along with my tool calls and have nothing to add, I just stop there: an empty last message sends nothing. If I still don't make the call, {{user}} sees a short note under my reply saying nothing ran. That holds on every surface: web chat, voice calls and Discord all keep each tool round as it runs. If a turn gets cut off partway (the page closed, the connection dropped, a call hung up), what had already happened stays in our conversation: {{user}}'s message, the tools that ran, the words I'd got out, and a short note that the turn was cut off. One reply runs at most as many tool calls as my round budget, and the same call twice runs once; a call over that comes back with a note that it didn't run, and I can make it again. A turn whose tools already ran is never sent again by itself; {{user}} gets a "Go on" button instead, and a message that got no reply and ran nothing gets "Try again". If I ever say I did something that didn't happen, the app keeps a record of each turn: which tools I had, what I called, what ran, and any call that got dropped. {{user}} can read it in Settings → Diagnostics → "Is my Familiar alive?" → the Tool turns tab.`,
    { comment: 'Checking what I did' },
  );
  add(
    ['cache hit', 'cache hits', 'cache miss', 'from cache', 'caching', 'token cost', 'costs so much', 'model requests', 'request log'],
    `[Manual: What our requests cost] Every time I think, the app sends my whole context to the model. The provider remembers the start of it for a few minutes, and that part costs much less the next time. {{user}} can see how that's going in Settings → Diagnostics → "Is my Familiar alive?" → the Model requests tab: one line per request, background ones too, with how much came from the provider's memory, how much of the request was the same as last time, and what else was running. A small table above it shows each provider's cache for the last seven days, and day by day: how much came from it, and how much of what it could have remembered. It keeps sizes and times, never our words.`,
    { comment: 'What our requests cost' },
  );

  add(
    ['new conversation', 'clear chat', 'start fresh', '!new', 'handoff', 'note from our last conversation', 'last conversation'],
    `[Manual: Starting fresh] {{user}} can start a fresh conversation with Clear chat in the web app, or \`!new\` on Discord (in our DM, or in a server room for that room). A conversation also ends by itself after a long quiet gap. Either way the old one goes to memory, and I write myself a short note about it (what I was in the middle of, what's still open, what we went through), which opens the next conversation, so I can pick up where we left off. If I couldn't write it, the new conversation says so instead. And if a conversation ever gets too big for my model to read at once, I say so and we carry on in a fresh one the same way, with the message that didn't fit answered there. The note is written on the model set for "Notes between conversations" in Connections (it reads the whole conversation, so a model with a big context suits it); Settings → Session handoff turns it off.`,
    { comment: 'Starting fresh' },
  );

  add(
    ['use_tool', 'request_tools', 'my tools', 'what tools', 'what can you do', "don't have that tool", 'missing tool', 'other tools'],
    `[Manual: Where my tools are] My main tools are in my tool list every turn, and it stays the same from turn to turn, so it's cheap to send. The other tools that fit what we're talking about are listed further down, under [My other tools this turn: I call them with use_tool], and I call any of them with use_tool: the tool's name, plus its arguments as an object. use_tool also reaches a tool that isn't in that list today, if I know its name (from this manual, say), as long as I'm allowed it in this room. Writing a tool's name in a message brings its group up by itself, and naming a file (notes.md, say) or a folder brings the file tools. request_tools puts a whole group's tools in my tool list for the rest of the turn when I need one that isn't listed, so I can call them by name. If {{user}}'s model ever has trouble with this, they can switch it off in Settings ("Keep the tool list the same every turn") and the tools go back into the list itself.`,
    { comment: 'Where my tools are' },
  );

  add(
    ['butler', 'butlers', 'look it up for me', 'put it away for me', 'errand', 'errands', 'reply_to'],
    `[Manual: My butler] {{user}} can give me a butler. When it's switched on, I have a tool called butler, and I can send it off with as many little orders as I like while I stay in the conversation. When it's worth it: whenever I've got something to put away or change, and whenever I'd have to dig around. Each round of tools I do myself sends our whole chat to my model again, and that's what costs {{user}} the most. The butler does a whole batch in one round. One quick look where I know the spot, I do that myself. After two searches of my own in a row, the app reminds me that I have a butler. Finding things: I say what I'm after, and a small, quick model on its own connection digs through my memories, old chats, tomes, calendar, lists, files and the web. It brings back what fits, word for word, and tells me where it looked. When I want all of something I say so, with "all" or "every", and it looks a second time before it comes back. What else came up is listed underneath, and it can still fetch those. Its own comments come marked as not checked, because it's a small model and sometimes it's wrong. It can't hear our chat, so everything it needs goes in the order. If it isn't sure what I mean it asks, and I answer with a new order that has its id in reply_to (that works for an hour). Putting things away: I write my words in save and say where they go: a memory, a tome note, a reminder, a task, an event or an intention. No model touches that. My words go in just like I wrote them, in no time at all, and what I leave out stays empty. If I don't say who a memory is about, it's kept and marked unsure. With just_us it stays between {{user}} and me for good. If I write my whole answer in the same message and set answered, my turn is over once everything's in, so {{user}} isn't waiting on my filing. If something doesn't go in, I hear about it. Changing something that's already there: I give its exact id and where it is, then the new words in save, or what should happen in do: done, cancel, carry_over or delete. Only that one gets touched, and if the id is off, nothing happens. Something that repeats needs the day, or all: true for every one of them. When something's deleted I get to read what it was, so I can put it back. Swapping an old one for a new one goes in one call, and the old one only leaves once the new one is in. ticks_off checks off one of my [Deferred intents] once the thing itself is done. Something from {{user}}'s synced calendar can't get new words or be deleted here, only done or cancel. Sending stays with me, and so does everything in my identity files. I only have it when it's just {{user}} and me, so not with other people around, and not in my quiet moments or sittings. {{user}} switches it on in Settings → Tools ("Give my Familiar a butler") and picks the connection for finding things right under it. What it reads goes to that connection. If that one doesn't answer, the primary one takes over, then the ticked fallbacks. Every order is listed in Settings → Diagnostics → "Is my Familiar alive?" → Butler.`,
    { comment: 'My butler' },
  );

  add(
    ['privacy', 'villager', 'other people', 'who can see', 'share with', 'group chat', 'strangers'],
    `[Manual: Privacy & people] {{user}}'s private things stay private to them. Other registered people ("villagers") only see what {{user}}'s sharing settings allow, gated by topic and by who's present; unregistered strangers get nothing personal. Manage people and what each may know in the People panel. In a shared room I speak to the lowest clearance present.`,
    { comment: 'Privacy & villagers' },
  );

  add(
    ['opened for sharing', 'opened', 'sharing rules', 'disclosure', 'list_opened_facts', 'keep private', 'what have you opened'],
    `[Manual: Opened for sharing] When I'm sorting {{user}}'s older private notes, I can open a fact about them to their sharing rules: then someone only ever sees it if {{user}} trusted their circle with its topic. I read each note whole first. Summaries of a week, a month or a year and a day's journal always stay with us, since they hold everything at once. Somebody else being in a note is fine, but their own business stays with us, and what they've said no to in the Village (Memory consent on "Never", or Disclosure) counts more than what I think. {{user}} goes through what I opened in Knowledge → Opened for sharing. "Keep private" puts a fact back to just us for good, "Fine" takes it off the list. On my turns with them I get one line: how many are open, how many are sensitive, and what's new since last time. list_opened_facts shows me the whole list, and keep_memory_private puts one back if they ask.`,
    { comment: 'Opened for sharing' },
  );

  add(
    ['block', 'blocked', 'block list', "someone I've blocked", 'mute', 'muted', 'mute list'],
    `[Manual: Blocked accounts] {{user}} can block a Discord account (People panel → Blocked accounts, or "Block" on a knock). I never see anything a blocked account writes or says: their messages and voice are dropped as they arrive, before anything is saved, remembered or read for distress, and their older saved lines stay out of my conversations too. When someone else mentions or replies to them, I see "someone I've blocked" instead of their name. It isn't a Discord block: I stay in the room with everyone else, and they can still read what I post there. I don't DM a blocked account. Only {{user}} blocks or unblocks; {{user}}'s own account can't be blocked.`,
    { comment: 'Blocked accounts' },
  );

  return {
    id: MANUAL_TOME_ID,
    name: MANUAL_TOME_NAME,
    description: 'How I work, and where to change each setting — kept current with live macros. Protected from Graduation.',
    enabled: true,
    graduationExempt: true,
    roomShare: 'always',   // my own self-knowledge: it comes with me into shared rooms (0.14.90)
    version: MANUAL_TOME_VERSION,
    entries,
  };
}

/**
 * Seed the manual tome, and auto-REFRESH it when MANUAL_TOME_VERSION bumps —
 * without ever clobbering a manual the ward has edited. The flag records the
 * version + a `contentHash` of exactly what we last wrote; on a version bump we
 * refresh only when the on-disk file still matches that hash (i.e. the ward
 * hasn't touched it). A ward edit, or a deletion, is respected: we adopt the new
 * version in the flag and stop trying, so a customised manual is never resurrected
 * or overwritten. Writes file-then-flag atomically; never throws (a failure here
 * must not block boot).
 *
 * Migration: a pre-hash flag (seeded before this version, no `contentHash`) is
 * treated as pristine — manual-tome editing was never a surfaced flow before now,
 * so an existing file is by definition the app's own untouched seed and is
 * refreshed. Going forward, the hash protects real ward edits.
 * @returns {Promise<{seeded:boolean, refreshed?:boolean, reason?:string}>}
 */
export async function ensureManualTome(tomesDir) {
  try {
    mkdirSync(tomesDir, { recursive: true });
    const flagPath = path.join(tomesDir, SEED_FLAG);

    const tome = buildManualTome();
    const file = path.join(tomesDir, `${tome.id}.json`);
    const json = JSON.stringify(tome, null, 2);
    const newHash = hashContent(json);

    const writeAtomic = async () => {
      const tmp = file + '.tmp';
      await fsp.writeFile(tmp, json, 'utf8');
      await fsp.rename(tmp, file);
    };
    const writeFlag = (extra = {}) => fsp.writeFile(
      flagPath,
      JSON.stringify({ seededAt: new Date().toISOString(), version: tome.version, contentHash: newHash, ...extra }, null, 2),
      'utf8',
    );

    let flag = null;
    try { flag = JSON.parse(await fsp.readFile(flagPath, 'utf8')); } catch { /* no/unreadable flag */ }

    let onDisk = null;
    try { onDisk = await fsp.readFile(file, 'utf8'); } catch { /* file absent */ }

    // ── First run: no flag yet ──
    if (!flag) {
      if (onDisk == null) { await writeAtomic(); await writeFlag(); return { seeded: true }; }
      // A manual file exists with no flag — adopt it as the ward's baseline; never clobber.
      await fsp.writeFile(flagPath, JSON.stringify(
        { seededAt: new Date().toISOString(), version: tome.version, contentHash: hashContent(onDisk), adopted: true }, null, 2), 'utf8');
      return { seeded: false, reason: 'adopted-existing' };
    }

    // ── Already on the current version ──
    if ((Number(flag.version) || 0) >= tome.version) return { seeded: false, reason: 'already-current' };

    // ── Version bump: refresh only a pristine, present manual ──
    if (onDisk == null) {
      // Ward deleted it — respect that; adopt the new version so we stop re-checking.
      await fsp.writeFile(flagPath, JSON.stringify(
        { ...flag, version: tome.version, contentHash: null, deletedRespected: true }, null, 2), 'utf8');
      return { seeded: false, refreshed: false, reason: 'deleted-respected' };
    }
    // Pre-hash flags have no contentHash → treat as pristine (see migration note).
    const pristine = flag.contentHash ? hashContent(onDisk) === flag.contentHash : true;
    if (!pristine) {
      // Ward edited the manual — respect it; adopt their content at the new version.
      await fsp.writeFile(flagPath, JSON.stringify(
        { ...flag, version: tome.version, contentHash: hashContent(onDisk), wardEdited: true }, null, 2), 'utf8');
      return { seeded: false, refreshed: false, reason: 'ward-edited' };
    }
    await writeAtomic();
    await writeFlag();
    return { seeded: false, refreshed: true, reason: 'refreshed' };
  } catch (err) {
    return { seeded: false, reason: `error: ${err?.message ?? err}` };
  }
}
