// butler.js — the Familiar's butler: it looks things up, puts things away, and changes
// or takes out what the Familiar points at.
//
// A lookup used to mean one more request with the whole conversation in it, for
// every step. Now the Familiar can say what it's after, once, and a small model on
// its own connection does the searching with none of that context, then brings back
// the originals word for word (results.js) and where it looked.
//
// Two kinds of order. One to FIND something goes to the small model. FINDERS is the
// whole list of what it may run, checked again when a call runs (run-order.js), so
// nothing written in a web page or a file can make it save, change or send anything.
// One to SAVE something goes to no model at all: code puts the Familiar's own words
// where the order says (save-order.js). The same goes for one about something that's
// already there, by its exact id: new words, ticking it off, taking it out
// (change-order.js). The Familiar keeps all its own tools either way.
//
// Where it's on (RULE C): the Familiar's live turns when it's just it and its human
// (web chat, calls, their Discord DM). Never a turn someone else can read, and not
// the background loops (noticing, sittings, triage): they compose their own tools.
//
// Off unless `butlerEnabled`; hard off-switch PROTO_FAMILIAR_BUTLER_DISABLED=1.

import path from 'node:path';
import { REPO_ROOT } from '../../repo-root.js';
import { slugifyLabel, shortSlug } from '../../slug-ids.js';
import { appendJsonl, readJsonlTail } from '../util/jsonl-log.js';
import { connectionLabel, failureReason, fullConnectionChain } from '../util/connection-chain.js';
import { createResults } from './results.js';
import { createKnownLinks } from './known-links.js';
import { createPace } from './pace.js';
import { butlerPrompt, runOrder, ORDER_TIMEOUT_MS, ORDER_TIMEOUT_VOICE_MS } from './run-order.js';
import { SAVE_PLACES, SAVES_AT_ONCE, carryOutSave, forgetSaves, isPutOrder, quoted as short, readPutOrder, saveReport } from './save-order.js';
import { DEEDS, carryOutChange, inTurn, isChangeOrder } from './change-order.js';

const LOG_FILE = path.join(REPO_ROOT, 'logs', 'butler-orders.jsonl');
export const BUTLER_TOOL_NAME = 'butler';
export const ORDERS_AT_ONCE = 5;
/** How long an order can still be answered or sent back for more. */
export const KEEP_MS = 60 * 60_000;
const KEEP_MAX = 60;

/** Everything an order to find something may run. All of it only reads. The identity files stay with the Familiar. */
export const FINDERS = new Set([
  'recall', 'recall_timeframe', 'read_memory_by_id', 'list_memories', 'read_memory',
  'search_conversation', 'search_sessions', 'list_tomes', 'read_tome',
  'schedule_find', 'schedule_availability', 'intention_list', 'read_pondering',
  'list_files', 'read_file', 'web_search', 'look_up', 'read_webpage',
  'village_lookup', 'tracker_list', 'tracker_read', 'find_graph_node', 'find_graph_edges',
]);

export function butlerOn(settings) {
  return settings?.butlerEnabled === true && process.env.PROTO_FAMILIAR_BUTLER_DISABLED !== '1';
}

export const BUTLER_TOOL = {
  type: 'function',
  function: {
    name: BUTLER_TOOL_NAME,
    description: "I've got a butler! It fetches things for me, puts things away and tidies up what I point at, while I stay right here with {{user}}. When I send it off: whenever I've got something to put away or change, and whenever I'd have to dig around for something. Each round of tools I do myself sends our whole chat again. My butler does the lot in one, and when I'm only putting away or changing things and set answered, there's no extra round at all. One quick look where I know the spot, I do that myself. Fetching: I tell it what I'm after, it digs through my memories, old chats, tomes, calendar, lists, files and the web, and it trots back with what fits, word for word, and where it looked. It can't hear our chat, so I put in everything it needs: names, roughly when, what I want it for. Putting away: I write my words in save and say where they go. They land exactly like I wrote them, and what I leave out stays empty. One order per thing, as many as I need in one go. Changing something that's already there: I give its exact id and where it is, and then the new words, or what should happen with it in do. Only that one gets touched, and with a wrong id nothing happens. Swapping something old for something new goes in one call: the old one only leaves once the new one is in. When that's all I've got to do, I write what I want to say to {{user}} in the same message and set answered, so they're not sitting there waiting on my filing.",
    parameters: {
      type: 'object',
      properties: {
        orders: {
          type: 'array',
          description: 'One order per thing. To find something: task (up to five at once). To put something away: save, and to. To change something that\'s there: id, to, and save or do.',
          items: {
            type: 'object',
            properties: {
              task: { type: 'string', description: "What to find, said the way I'd say it to a friend who wasn't here. With reply_to: my answer to what it asked, or what else I'd like." },
              reply_to: { type: 'string', description: 'Only to go on with an earlier order: its id, like tea-tin-x7. Otherwise I leave it out.' },
              save: { type: 'string', description: 'My words, just how I want to read them again.' },
              to: { type: 'string', enum: SAVE_PLACES, description: 'Where they go. memory: something I want to remember. tome: a note that pops up when its keywords come up. reminder: {{user}} gets my words at that time. task: something {{user}} has to do. event: something in the calendar. intention: something I want to do myself.' },
              id: { type: 'string', description: 'Only for something that\'s already there: its exact id, the way my lists and lookups show it. What I write in save takes the place of all its old words, and what I leave out stays like it was. A tome note also needs tome.' },
              do: { type: 'string', enum: DEEDS, description: 'With id, when it isn\'t about new words. done: it happened. cancel: it\'s off, or I let it go. carry_over: didn\'t happen, it moves on to another day. delete: gone for good. A reminder with a time only goes when {{user}} asked for that.' },
              day: { type: 'string', description: 'With do, for something that repeats: the one day I mean, YYYY-MM-DD.' },
              all: { type: 'boolean', description: 'With id, for something that repeats: true when I mean every single one of them, for good.' },
              ticks_off: { type: 'string', description: 'When this is what one of my [Deferred intents] was waiting for: its uid and index, like "tea-tin-x7 0". It gets ticked off once my words are in.' },
              about: { type: 'array', items: { type: 'string' }, description: 'For a memory: who it\'s about. "{{user}}", "me", a friend\'s name, or "unsure".' },
              just_us: { type: 'boolean', description: 'true when it stays between {{user}} and me. For a memory or a tome note.' },
              stays_true: { type: 'boolean', description: 'For a memory: true when it\'s simply true, like a habit or a favourite. Left out, it\'s something from today.' },
              care: { type: 'boolean', description: 'For a memory: true when I need it in front of me to look after {{user}}.' },
              title: { type: 'string', description: 'Only if I want one. For a memory, a tome note or a reminder.' },
              keywords: { type: 'array', items: { type: 'string' }, description: 'For a tome note: the words that bring it back.' },
              tome: { type: 'string', description: 'For a tome note: which tome, by its name.' },
              when: { type: 'string', description: 'For a reminder, task, event or intention: YYYY-MM-DDTHH:MM, on the clock in my [Now]. An intention can say "next talk" instead.' },
              until: { type: 'string', description: 'For an event: when it ends.' },
              repeats: { type: 'string', enum: ['daily', 'weekly', 'monthly', 'yearly'], description: 'For a reminder, task or event that comes round again.' },
            },
          },
        },
        answered: { type: 'boolean', description: 'true when what I wrote to {{user}} in this message is my whole answer, and I\'m finished once my things are done. If something doesn\'t work out, I still hear about it.' },
      },
      required: ['orders'],
    },
  },
};

/** The orders in whatever shape the call brought them. One that saves or changes has its fields in `put`. */
export function readOrders(args) {
  let raw = args?.orders ?? (args?.task || isPutOrder(args) ? [args] : []);
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = [raw]; } }
  return (Array.isArray(raw) ? raw : [raw]).map((o) => (typeof o === 'string' ? { task: o } : o ?? {})).map((o) => ({
    task: String(o.task ?? '').trim(),
    replyTo: String(o.reply_to ?? '').trim().replace(/^\[|\]$/g, '') || null,
    ...(isPutOrder(o) ? { put: readPutOrder(o) } : {}),
  }));
}

// ── Orders kept for a follow-up (memory only: a restart forgets them) ───────
const kept = new Map();   // id → { id, sessionId, task, results, links, seen, transcript, at, busy }

function forget(nowMs) {
  for (const [id, o] of kept) if (!o.busy && nowMs - o.at > KEEP_MS) kept.delete(id);
  for (const [id, o] of kept) { if (kept.size <= KEEP_MAX) break; if (!o.busy) kept.delete(id); }
}

function newOrder(task, sessionId, nowMs) {
  const base = slugifyLabel(task) || 'order';
  let id = `${base}-${shortSlug(2)}`;
  for (let n = 3; kept.has(id); n++) id = `${base}-${shortSlug(n)}`;
  const order = { id, sessionId, task, results: createResults(), links: createKnownLinks(), seen: new Set(), transcript: null, at: nowMs, busy: true };
  kept.set(id, order);
  return order;
}

export function __forgetOrdersForTest() { kept.clear(); }

// ── What the Familiar reads ─────────────────────────────────────────────────

const quoted = (s) => `"${s.replace(/\s+/g, ' ')}"`;
const things = (n) => `${n} thing${n === 1 ? '' : 's'}`;

/** Why no connection answered, each by name, then the last error as it came. */
function noAnswer(run) {
  const failed = run.tries.filter((t) => !t.ok);
  const who = [...new Map(failed.map((t) => [t.connection, `${t.connection} (${failureReason(t)})`])).values()];
  return `${who.length ? `No answer from ${who.join(', ')}. ` : ''}The error: ${run.error}`;
}

async function report({ order, task, run, from, complete }) {
  const picked = run.back?.picked ?? [];
  const looked = order.results.trace(picked, from);
  const { text: originals, count } = picked.length ? await order.results.originals(picked, complete) : { text: '', count: 0 };
  const behind = order.results.leftBehind(picked, from);
  const { note = '', question = '' } = run.back ?? {};
  const forWhat = `for ${quoted(task)} [${order.id}]`;
  const lead = question ? `It has a question first, ${forWhat}.`
    : run.end === 'handed back' ? `Found ${count ? things(count) : 'nothing that fits'} ${forWhat}.`
    : run.end === 'time' ? `Ran out of time ${forWhat}. It stopped after ${Math.round(run.ms / 1000)} seconds, before it was done.`
    : run.end === 'failed' ? `Didn't get done, ${forWhat}. ${noAnswer(run)}`
    : `Came back without picking anything ${forWhat}.${run.words ? ` It only said ${quoted(run.words.slice(0, 400))}, and that's not a quote from anywhere.` : ''}`;
  return [
    lead,
    question ? `It asks: ${quoted(question)}\nI answer with a new order that has reply_to "${order.id}".` : '',
    note ? `In its own words, not checked: ${quoted(note)}` : '',
    `Where it looked:${looked.length ? `\n${looked.map((l) => `- ${l}`).join('\n')}` : ' nowhere yet.'}`,
    originals ? `\n${originals}` : '',
    behind.heads.length ? `\nAlso came up, not brought along (a new order with reply_to "${order.id}" can still get them):\n${behind.heads.map((h) => `- ${h}`).join('\n')}${behind.more ? `\n(and ${behind.more} more)` : ''}` : '',
  ].filter(Boolean).join('\n');
}

const pace = createPace();

/**
 * Carry out the orders of one call, side by side. Resolves to the text the
 * Familiar gets back; never throws.
 *
 * deps: { runLoop, callRaw, execute(name, argsJson, items), tools (schemas of what
 * may run), butlerConn, nowLine(), nowIso(), tomeNames(), lookAt(kind, id, tome), pace?, log? }
 */
export async function runOrders(args, { deps, settings, sessionId = null, signal = null, voice = false, surface = null, now = Date.now }) {
  const all = readOrders(args);
  if (!all.length) return 'No order in there. It needs orders: [{ task: "what to find" }] or [{ save: "my words", to: "memory" }]. Nothing ran.';
  const orders = all.filter((o) => !o.put);
  const log = deps.log ?? ((e) => appendJsonl(LOG_FILE, e));
  // Both at the same time: saving asks no model, so it has nothing to wait for.
  const [saved, found] = await Promise.all([
    putAll(all.filter((o) => o.put).map((o) => o.put), { deps, settings, sessionId, surface, now, log }),
    orders.length ? findAll(orders, { deps, settings, sessionId, signal, voice, surface, now, log }) : '',
  ]);
  // What was found goes first: a "Saved." in front would read as if that was all.
  return [found, saved].filter(Boolean).join('\n\n---\n\n');
}

/** The orders that put something away or are about something that's there, one after the other. */
async function putAll(orders, { deps, settings, sessionId, surface, now, log }) {
  const names = { user: settings?.userName?.trim(), char: settings?.charName?.trim() };
  const results = [];
  let held = false;   // new words that didn't go in: then nothing is let go of (change-order.js)
  for (const [i, put] of inTurn(orders).entries()) {
    const t0 = now(), change = isChangeOrder(put);
    let r = i >= SAVES_AT_ONCE
      ? { in: false, look: true, change, to: put.to, line: `${short(put.save || put.id)} didn't ${change ? 'happen' : 'go in'}: it takes ${SAVES_AT_ONCE} at once, so this one goes in the next call.` }
      : change ? await carryOutChange(put, { deps, sessionId, now, held })
      : await carryOutSave(put, { deps: { ...deps, names }, sessionId, now });
    if (!r.in && put.save) held = true;
    if (r.in && change) forgetSaves(sessionId, put.id);
    if (r.in && put.ticks_off) r = await tickOff(r, put.ticks_off, deps);
    results.push(r);
    log({
      sessionId, surface, [change ? 'change' : 'save']: r.to, ...(put.do ? { did: put.do } : {}), task: (put.save || put.id).slice(0, 200),
      outcome: change ? (r.in ? 'changed' : 'not changed') : r.in ? 'saved' : 'not saved', steps: [r.line.slice(0, 400)], ms: now() - t0,
    });
  }
  const failed = results.filter((r) => !r.in).length;
  if (results.length) console.log(`[butler] ${results.length - failed} put away or changed${failed ? `, ${failed} not` : ''}`);
  return saveReport(results);
}

/** The thing itself is done, so the note that asked for it can go (never the other way round: CLAUDE.md, prompt error 2). */
async function tickOff(r, which, deps) {
  const m = /^(.+?)[\s#:,]+(\d+)$/.exec(which);
  const answer = m ? String(await deps.execute('acknowledge_deferred_intent', JSON.stringify({ uid: m[1], index: Number(m[2]) })) ?? '').trim()
    : `ticks_off says "${which}", and it needs the uid and the index, like "tea-tin-x7 0".`;
  return /^ok\b|already marked/i.test(answer) ? { ...r, line: `${r.line} Ticked off: ${m[1]} ${m[2]}.` }
    : { ...r, look: true, line: `${r.line} But the deferred intent isn't ticked off: ${answer || 'no answer came back.'}` };
}

/** The orders to find something, side by side, each with the small model. */
async function findAll(orders, { deps, settings, sessionId, signal, voice, surface, now, log }) {
  const chain = fullConnectionChain(settings, deps.butlerConn, { others: false });
  if (!chain.length) return "There's no connection it could look things up on right now. Nothing was looked up.";
  const tools = deps.tools.filter((t) => FINDERS.has(t.function?.name));
  const names = { char: settings?.charName?.trim() || undefined, user: settings?.userName?.trim() || undefined };
  const system = butlerPrompt(names);
  const giver = names.char ?? 'the one you work for';
  forget(now());

  const one = async ({ task, replyTo }, i) => {
    if (i >= ORDERS_AT_ONCE) return `Not started: ${quoted(task.slice(0, 80))}. It takes ${ORDERS_AT_ONCE} orders at once, so this one has to go in the next call.`;
    if (!task) return 'Not started: that order had nothing in it to find.';
    let order;
    if (replyTo) {
      order = kept.get(replyTo);
      if (!order || order.sessionId !== sessionId) return `Not started: there's no order "${replyTo}" to go on with. They're kept for an hour, and only until a restart. As a new order, with everything in it, it works.`;
      if (order.busy) return `Not started: "${replyTo}" is still being worked on.`;
      order.busy = true;
    } else order = newOrder(task, sessionId, now());
    const from = order.results.calls.length;
    order.links.learn(task);
    const say = replyTo ? `From ${giver}: ${task}` : `Now: ${deps.nowLine()}.\n\nOrder: ${task}`;
    try {
      const run = await runOrder({
        order, say, system, tools, chain, settings, sessionId, signal, now,
        deps: { ...deps, pace: deps.pace ?? pace },
        timeoutMs: voice ? ORDER_TIMEOUT_VOICE_MS : ORDER_TIMEOUT_MS,
      });
      const text = await report({ order, task, run, from, complete: (name, a) => deps.execute(name, JSON.stringify(a), null) });
      const answered = run.tries.filter((t) => t.ok).at(-1);
      const outcome = run.back?.question ? 'asked' : run.end !== 'handed back' ? run.end : run.back.picked.length ? 'found' : 'found nothing';
      log({
        id: order.id, sessionId, surface, task, ...(replyTo ? { replyTo } : {}), outcome,
        steps: order.results.trace(run.back?.picked, from), brought: run.back?.picked.length ?? 0,
        note: run.back?.note || null, question: run.back?.question || null,
        ms: run.ms, requests: run.requests, connection: answered?.connection ?? null, model: answered?.model ?? null,
        ...(answered && answered.connection !== connectionLabel(chain[0]).connection ? { insteadOf: connectionLabel(chain[0]).connection } : {}),
        tokensIn: run.usage?.prompt_tokens ?? null, tokensOut: run.usage?.completion_tokens ?? null,
        tries: run.tries.filter((t) => !t.ok).map((t) => ({ connection: t.connection, why: failureReason(t) })),
        ...(run.error ? { error: run.error } : {}),
      });
      console.log(`[butler] ${order.id}: ${outcome} in ${(run.ms / 1000).toFixed(1)}s (${run.requests} requests)`);
      return text;
    } catch (err) {
      console.warn(`[butler] ${order.id} failed:`, err?.message ?? err);
      return `Didn't get done, for ${quoted(task)} [${order.id}]. The error: ${err?.message ?? err}`;
    } finally {
      order.busy = false;
      order.at = now();
    }
  };
  return (await Promise.all(orders.map(one))).join('\n\n---\n\n');
}

export const readButlerOrders = ({ limit = 200 } = {}) => readJsonlTail(LOG_FILE, { limit });
