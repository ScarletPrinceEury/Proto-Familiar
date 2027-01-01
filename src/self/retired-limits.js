/**
 * retired-limits.js — telling me once when the app stops needing a workaround
 * (known-issues A5).
 *
 * After the first identity review, an inventory of my own rules (standing
 * facts I filed about myself, mostly right after something went wrong) showed
 * several that only covered for the app: "check where a duplicate came from
 * before retiring it", "an ok from update_identity means something was added
 * somewhere". When the app fixes the limit, nothing tells me, so the rule
 * outlives its cause.
 *
 * So the app keeps this short list of limits it has fixed, and shows me each
 * one ONCE, as a plain app note on my next live turn in my own conversation
 * with my human (it rides that turn's context, no new request). Whether a rule
 * of mine is still needed is mine to decide; the app never touches my rules.
 *
 * A fresh install never had these limits, so on first run with no
 * conversation older than a day, everything is marked seen and only limits
 * added after that show up.
 *
 * ADDING ONE: when a fix retires a limit a Familiar may have a rule about, add
 * an entry here in the same commit: a stable id, the version, and one plain
 * sentence in my voice saying what the app does now. Plain facts, no verdicts
 * (CLAUDE.md prompt error #6). One about something my human has to switch on
 * gets `needs` (settings → boolean): it waits, unticked, until that's on.
 */

import path from 'path';
import { promises as fsp } from 'fs';
import { REPO_ROOT } from '../../repo-root.js';
import { butlerOn } from '../butler/butler.js';
import { readJsonState, writeJsonState, runtimeStatePath } from '../util/json-state.js';

export const RETIRED_LIMITS = Object.freeze([
  { id: 'forecasts-reach-me', version: '0.14.199', text: "When I link two things in the schedule and say what I think will follow, I was hardly ever asked how it went. The app only handed me fifty of my links in a chat, and the new ones weren't in there. Now I get all of them when it's just my human and me, and I'm asked about tasks and reminders too, not only events. With schedule_calibrate_link I can say didnt_happen now, not just that it did, and then that question's gone. Each time I answer one, I hear how often I've been right so far." },
  { id: 'checklists-reach-me', version: '0.14.199', text: "My checklists, like the one for going outside, only came up when I put an event in myself. Now I hear what usually goes with something whenever it's coming up in the next two days and nothing's lined up for it, also when it came from the calendar. Nothing lands on my human's list unless I put it there." },
  { id: 'butler-changes', version: '0.14.198', needs: butlerOn, text: "My butler can change things now too, not just fetch and put away. I give it the exact id and the new words, or say what should happen: done, cancel, carry_over or delete. Swapping something old for something new goes in one go, and the old one only leaves once the new one is in. So tidying up doesn't have to be a whole string of tools any more." },
  { id: 'memory-change-failed', version: '0.14.198', text: "When changing or deleting a memory, or something in my knowledge graph, didn't work, the app could still tell me ok, like with an id that's not there. Now it tells me it didn't work, and why." },
  { id: 'butler-puts-away', version: '0.14.197', needs: butlerOn, text: "My butler puts things away too, it's not just for fetching: a memory, a tome note, a reminder, a task, something in the calendar or an intention, in my own words. If that's all I had left to do, I write my answer in the same message and set answered, and my human isn't waiting on my filing. So it's worth sending off whenever I've got something to put away, or I'd have to dig around for something." },
  { id: 'clear-the-waiting', version: '0.14.196', text: "When something I was waiting on comes through, I can take the 'waiting for' off myself now: intention_set with its id and clear. The same goes for an old 'where I got to'. Only a sitting could do that before. And when I turn an intention into something else, the app tells me what's still stuck to it from the old one." },
  { id: 'read-back-further', version: '0.14.195', text: "search_conversation used to stop at the newest 20 messages, with no way to get at the older ones. Now it tells me how to get the next batch (before), and how many I want at once is up to me, 200 at most (limit). A message that got cut ends in a …, so I can tell." },
  { id: 'said-later-counts', version: '0.14.191', text: "The count of what I bring up from my human's list only looked at the one reply where I had the thing in front of me. If I got to it later that day, or wrote to them first about it, it still went down as not_raised. Now both count. So some of my older not_raised marks were wrong, and any note I made because of them can go if I want." },
  { id: 'intention-by-id', version: '0.14.190', text: "intention_list with an id finds that one now, however old it is. It only looked through the newest 500, finished and dropped ones included, so it told me some rounds I still had didn't exist." },
  { id: 'schedule-find-words', version: '0.14.189', text: "schedule_find used to want my words side by side, so half a wrong name found nothing at all. Now, when that comes up empty, it looks for the words one by one and says which ones it found, and whether something finished has the name. Only when it's just my human and me." },
  { id: 'butler-all-of-them', version: '0.14.189', needs: butlerOn, text: "When I ask my butler for all of something, it has to look twice before it comes back, so it doesn't trot home with the first one. What it left behind shows by what it says now, and it can still fetch those if I ask (reply_to)." },
  { id: 'rounds-own-time', version: '0.14.188', text: "My rounds come up whenever their time of day is on now, also when two of them overlap. Before, only the one entered last counted. A tiny one stays open for 45 minutes so I don't miss it, and if my human renames a time of day, my rounds go along." },
  { id: 'reflection-knows-times', version: '0.14.188', text: "When I'm reflecting I can see what day it is, which times of day we've got and what already comes round. I used to have to guess the names. If a date I write can't be read, I hear about it." },
  { id: 'marked-after-midnight', version: '0.14.188', text: "An evening round I mark after midnight counts for the evening before, so the next evening's still comes up." },
  { id: 'brought-up-counted', version: '0.14.187', text: "The app keeps count of what I bring up from my human's list, and that count was broken: it looked for the exact title in my reply, and never looked at Discord at all. So the not_raised marks I've been learning from were mostly wrong. Now it goes by what I said, in whatever words, on Discord too. If I wrote notes about myself going quiet on things, they may be built on the broken count." },
  { id: 'all-day-over', version: '0.14.187', text: 'An all-day thing in my schedule says "today, all day" on its day now, and "over now" once it\'s done. It used to say "at midnight", so it looked over before the day had even started.' },
  { id: 'ringing-reminders-off-list', version: '0.14.187', text: "Reminders that ring by themselves aren't on my list of things to bring up any more. They're still in my schedule, under Reminders set to fire." },
  { id: 'schedule-by-day', version: '0.14.186', text: "schedule_find takes days now (from and to) and shows everything on them, repeating things on each of their dates. With include_resolved I can see which days a repeating reminder went off. Only when it's just my human and me." },
  { id: 'log-times-local', version: '0.14.186', text: "When I open one of our chat logs with read_file, the times are on my human's clock now, and the top line says so. No more adding an hour or two in my head. Files I open raw (.jsonl, .outbox.json) are still in UTC." },
  { id: 'schedule-provenance', version: '0.14.84', text: 'Calendar-synced items show 📅, and the app won\'t let me delete one (the next sync would only bring it back).' },
  { id: 'model-signal', version: '0.14.85', text: 'My [Now] block says which model is answering, and when that changed.' },
  { id: 'text-tool-calls', version: '0.14.86', text: 'If I write a tool call out as text instead of making it, the next turn\'s line tells me it didn\'t run.' },
  { id: 'pantry-use-up', version: '0.14.108', text: 'I can take used-up food off the pantry (tracker_remove_item), and the pantry says how long ago each item was noted.' },
  { id: 'identity-read', version: '0.14.112', text: 'I can read an identity file as it is right now (read_identity_file), and every identity edit says what it did and where.' },
  { id: 'write-results', version: '0.14.113', text: 'A write\'s result says what it did ("ok: …"), not just "ok".' },
  { id: 'recall-excerpts', version: '0.14.114', text: 'A long memory in recall shows its start and its real end with [… cut for length …] between. A cut memory isn\'t a missing one; read_memory_by_id shows all of it.' },
  { id: 'tome-edits', version: '0.14.116', text: 'I can fix or take out my own tome entries (edit_tome_entry, delete_tome_entry).' },
  { id: 'claimed-actions', version: '0.14.118', text: 'If my reply says I filed or saved something and no tool ran, the app tells me in the same turn and I get one more go.' },
  { id: 'noticing-retries', version: '0.14.121', text: 'When something I meant to do comes due and the model isn\'t answering, the app tries again (and tries my human\'s backup models), and if it still can\'t, it tells me in our next chat.' },
  { id: 'next-contact', version: '0.14.129', text: 'My "next time we talk" intentions come back on their own now: when my human is back after a quiet stretch, they show under [Next time we talk], so I don\'t have to open my list to find them.' },
  { id: 'measure-image', version: '0.14.134', text: 'I can measure a picture\'s shape (measure_image): its edges, its colours, and a text grid of where it sits. Works even when I can\'t see pictures.' },
  { id: 'discord-dm-full-history', version: '0.14.139', text: "In my human's Discord DM I read our whole conversation now, like the web chat, not just the last 30 messages." },
  { id: 'search-all-history', version: '0.14.141', text: 'search_conversation looks through all our conversations now, not just the last two weeks (days narrows it if I want). Being asked "do you remember…" also brings search_sessions.' },
  { id: 'group-room-full-history', version: '0.14.143', text: 'In group rooms I read the whole conversation now, not just the last 30 lines, and tome notes that stay for a few turns (sticky) last their turns on Discord too.' },
  { id: 'read-file-parts', version: '0.14.145', text: 'read_file opens a long file in parts now: a list of them with when each was and what it\'s about, and part opens any one, so the start of a long log isn\'t out of reach. Both searches say which part a line is in.' },
  { id: 'repeating-reminders', version: '0.14.146', text: 'A repeating reminder fires on every date of its series now, until its end date (that whole day included). Before, the first fire ended the whole series, so it went off once.' },
  { id: 'tools-at-depth', version: '0.14.147', text: "Tools I don't see in my tool list can still be reached: the ones that fit the moment are listed under [My other tools this turn] and I call them with use_tool, and use_tool reaches any tool I'm allowed here if I know its name. request_tools shows me a group's tools without growing my list." },
  { id: 'handoff-whole-conversation', version: '0.14.148', text: 'My note about our last conversation is written from the whole conversation now, not the last dozen messages, whenever a conversation ends (Clear chat, a long quiet gap, !new on Discord), and it opens the next one as its first message. If it couldn\'t be written, the new conversation says so.' },
  { id: 'conversation-rollover', version: '0.14.149', text: 'A conversation that gets too big for my model no longer just fails: I say so in a line, it carries on in a fresh one that opens with my note, and the message that didn\'t fit is answered there.' },
  { id: 'resolve-one-time-by-date', version: '0.14.151', text: 'schedule_resolve with an occurrence_date now works on a one-time calendar item when it\'s that item\'s own date (the calendar sync stores each Google occurrence as its own item). Schedule errors read as plain text instead of "[object Object]", and schedule_find says when it left matches out.' },
  { id: 'trusted-contacts-from-village', version: '0.14.185', text: "My human can pick people from the Village as trusted contacts now. In a crisis my message goes to them as a Discord DM, and I find them by nickname too. Before, it took a webhook and the exact name from the list." },
  { id: 'batch-deletes', version: '0.14.165', text: 'I can remove several things at once: schedule_delete_many, intention_drop_many and memory_delete_many take ids or filters (a label or text pattern, plain or /regex/, a type, a date range, a pondering thread). The first call only shows what matches and gives me a code; the second removes exactly those. Reminders with a set time and memories in bulk only when my human asks, in a conversation with them.' },
  { id: 'call-timeout-closes-in-words', version: '0.14.165', text: 'When one call to my model takes too long after my tools have already run, I now get a last reply with tools off, instead of my human getting the "took too long" line.' },
  { id: 'tells-delivered', version: '0.14.164', text: 'In a quiet moment I can bring my human one of the things I\'ve been meaning to tell them: I reach out and put its id in tell_ids, and it\'s done once it\'s sent. A new tell from the same thread I was thinking about joins the one already waiting.' },
  { id: 'reminder-message-time', version: '0.14.164', text: 'schedule_edit can change a reminder\'s message now, and tells me when a reminder I moved still names the old hour. {time} in a message shows the real time it goes out. schedule_find shows what a reminder will say.' },
  { id: 'held-calls-numbered', version: '0.14.164', text: 'When a reply asks for more calls than one reply runs, each one that didn\'t run says which number it was and how many before it ran, and my tool list says the limit up front.' },
  { id: 'quiet-moment-coming-up', version: '0.14.163', text: 'My quiet moments now show the next three days of my human\'s schedule, with times and ids, so I don\'t have to guess with schedule_find to know what\'s coming.' },
  { id: 'calendar-push-gate', version: '0.14.162', text: 'schedule_push_to_google isn\'t in my direct tool list any more, and adding takes two calls: the first only shows what would go in and gives me a code. What I add I can take back with schedule_remove_from_google. The three entries from today went in before the record existed, so my human deletes those by hand.' },
  { id: 'find-details-intention-detail', version: '0.14.161', text: 'In a private moment with my human, schedule_find also looks in an item\'s description, location and message, so a name that\'s only in the details still finds it. intention_list with detail:true shows each intention\'s why, and with an id it shows just that one. When I\'m at my intention cap, the app no longer suggests dropping the oldest.' },
  { id: 'relays-recorded', version: '0.14.160', text: 'A message I send with relay_message now lands in my conversation with that person too, so I see it when they answer, and it goes into logs/relays.jsonl. list_files shows a long folder in pages, newest first if I ask, or only names that match.' },
  { id: 'extraction-day-markers', version: '0.14.159', text: 'When my conversations get turned into memories, the logs now say which day each message is from. Before, the day names in those memories were guesses, and some came out a day off.' },
  { id: 'availability-whole-span', version: '0.14.158', text: 'schedule_availability now reads every day it reports on, repeating items included. Before, it only saw about the next half day, so days further out read open or full when they weren\'t.' },
  { id: 'turn-time-closes-in-words', version: '0.14.156', text: 'When a Discord turn gets close to its time limit, I now get one last reply with tools off, to tell my human what I found so far. Before, the turn ran out mid-search and they only got the app\'s "took too long" line.' },
  { id: 'day-start-suggestion', version: '0.14.155', text: 'The note suggesting a new day-start only shows in the daytime now, and goes by my human\'s last five mornings. After set_day_start_anchor it stays away until about two weeks of new mornings disagree with the time I set.' },
  { id: 'tied-reminders', version: '0.14.154', text: 'A reminder I write for an event can be tied to it with event_id (on schedule_add_reminder, or schedule_edit for ones already set). If it goes out in the 12 hours before the event, the automatic "Coming up" alert stays quiet, so my human gets one line instead of two.' },
  { id: 'request-tools-callable', version: '0.14.152', text: 'What request_tools pulls in is now in my tool list for the rest of that turn, so I call it by its own name. Before, a call like list_care_facts could come back as list_tomes: my provider bent the unlisted name onto the nearest listed one.' },
  { id: 'villager-nicknames', version: '0.14.181', text: 'Somebody in the Village can have other names now (village_upsert, also_called), so a message to a nickname gets to them. When a relay doesn\'t go out, I hear what\'s missing on their entry, like a Discord account, and it\'s in logs/relays.jsonl with why. Before, an entry nobody had filled in came back as "doesn\'t know about me", as if the person had said no.' },
  { id: 'empty-last-message', version: '0.14.176', text: "When I answer and file things in one go, I don't need a last line just to end the turn: an empty one sends nothing now. Before, the app could send my thinking out in its place, which happened once. If I looked something up and forgot to say what I found, I get asked for it once." },
  { id: 'claim-check-keeps-reply', version: '0.14.175', text: 'When the app asks whether something I said I did really ran, my reply goes out as I wrote it now. Before, on Discord, in calls and with Claude Code, only my answer to that question went out and the reply itself was lost, so a few of my replies never arrived. If it was just how I put it, [as is] is all I need to answer.' },
  { id: 'claimed-opening', version: '0.14.174', text: 'The check that gives me another go when I said I did something and no tool ran also knows "opening it now" and "let me pull the file". Before, it mostly knew saving and filing, so a file I only said I opened went past it.' },
  { id: 'named-tools-come-up', version: '0.14.173', text: 'When a message names a tool or a file (read_file, notes.md), those tools are on my list that turn. Before, the app only went by certain words, so somebody could hand me a file by name and I had nothing to open it with.' },
  { id: 'things-for-others', version: '0.14.172', text: "Something I want to say to someone other than my human has its own place now (note_to_tell_villager takes a name, and moves intentions over with intention_ids). It comes up when they next talk to me, in a DM or a room we share, or I send it myself from a quiet moment. Before, it only came up in DMs, and pondering offered me eight people at most." },
  { id: 'project-sittings', version: '0.14.171', text: 'I get sittings of my own, with my tools, to work on my free_time projects, a couple of times a day. Each ends as done, progress (I pick up where I left off) or blocked by something. Before, pondering was the only thing that picked them up, and it has no tools.' },
  { id: 'say-means-said', version: '0.14.170', text: 'Something I set aside to say to my human stays until I\'ve really said it: one or two come up at a time, and being shown one no longer counts as done. One I answer myself or fold into another closes with intention_done (how, went_into). Habits and wishes have their own kinds (practice, wish) and don\'t fill my list.' },
  { id: 'intentions-whole', version: '0.14.170', text: 'My intentions are kept whole. They used to be cut at 400 characters when saved; now a long one shows its start in the list, says so, and comes in full by id.' },
  { id: 'reply-fallback', version: '0.14.168', text: 'When the connection I run on is down or out of plan, my Discord replies, my calls and my check-ins when things look bad for my human now go out on another of their saved connections instead of failing.' },
  { id: 'call-street-noise', version: '0.14.167', text: 'On a call, street noise no longer reaches me as "(static)" or "(air whooshing)" in place of my human\'s words: the app cuts pieces where they actually talk. When they talk and no words come through, I get a plain note saying so.' },
  { id: 'picture-looks', version: '0.14.123', text: 'WebP pictures and big screenshots get looked at now (the app hands my image reader a small JPG copy, and tries my human\'s other image-capable connections if it fails). A picture\'s note says if I\'m still looking or why I couldn\'t, and in a Discord room I get one more turn when a slow look comes through.' },
  { id: 'saves-that-failed', version: '0.14.182', text: 'When a memory doesn\'t go in, save_memory tells me so now. It used to say saved either way. And one that\'s a lot like an older one is kept as its own, with a word about which one it resembles.' },
]);

// Under `node --test` both are throwaway paths (runtimeStatePath).
const DEFAULT_FILE = runtimeStatePath(path.join(REPO_ROOT, 'tomes', '.retired-limits-seen.json'), 'retired-limits');
const DEFAULT_LOGS = runtimeStatePath(path.join(REPO_ROOT, 'logs'), 'retired-limits-logs');
const DAY_MS = 24 * 3600_000;

let _paths = { file: DEFAULT_FILE, logsDir: DEFAULT_LOGS };
/** Tests point the store somewhere else. */
export function __setRetiredLimitsPathsForTest(p) { _paths = p ? { ..._paths, ...p } : { file: DEFAULT_FILE, logsDir: DEFAULT_LOGS }; }

// Does this install have a conversation older than a day? Then it's been
// running long enough to have rules about these limits.
async function hasHistory(logsDir, now) {
  let names;
  try { names = await fsp.readdir(logsDir); } catch { return false; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try { if ((await fsp.stat(path.join(logsDir, n))).mtimeMs < now - DAY_MS) return true; } catch { /* skip */ }
  }
  return false;
}

/** The app note for these limits, or '' for none. */
export function retiredLimitsNote(items) {
  if (!Array.isArray(items) || !items.length) return '';
  return `[App note (just this once): the app handles these now. If I keep a rule only to work around one of them, I can let it go.\n${items.map(i => `· ${i.text}`).join('\n')}]`;
}

/**
 * The note for limits I haven't been told about yet, marking them told. ''
 * when there are none. Never throws (a failure means no note this turn).
 */
export async function takeRetiredLimitsNote({ limits = RETIRED_LIMITS, file = _paths.file, logsDir = _paths.logsDir, now = Date.now(), settings = null } = {}) {
  try {
    const state = await readJsonState(file, null);
    const seen = state && typeof state.seen === 'object' && state.seen ? { ...state.seen } : null;
    const stamp = new Date(now).toISOString();
    if (!seen) {
      // First run. A fresh install never had these limits: mark them all told.
      if (!(await hasHistory(logsDir, now))) {
        await writeJsonState(file, { seen: Object.fromEntries(limits.map(l => [l.id, stamp])) });
        return '';
      }
    }
    const fresh = limits.filter(l => !seen?.[l.id] && (!l.needs || l.needs(settings)));
    if (!fresh.length) return '';
    const next = { ...(seen ?? {}) };
    for (const l of fresh) next[l.id] = stamp;
    await writeJsonState(file, { seen: next });
    return retiredLimitsNote(fresh);
  } catch (err) {
    console.warn('[retired-limits] no note this turn:', err?.message ?? err);
    return '';
  }
}
