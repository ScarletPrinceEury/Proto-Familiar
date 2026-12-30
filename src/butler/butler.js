// butler.js — the Familiar's butler: a small model that looks things up for it.
//
// A lookup used to mean one more request with the whole conversation in it, for
// every step. Now the Familiar can say what it's after, once, and a small model on
// its own connection does the searching with none of that context, then brings back
// the originals word for word (results.js) and where it looked.
//
// Step 1: looking only. FINDERS is the whole list of what an order may run, checked
// again when a call runs (run-order.js), so nothing written in a web page or a file
// can make it save, change or send anything. The Familiar keeps all its own tools.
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

const LOG_FILE = path.join(REPO_ROOT, 'logs', 'butler-orders.jsonl');
export const BUTLER_TOOL_NAME = 'butler';
export const ORDERS_AT_ONCE = 5;
/** How long an order can still be answered or sent back for more. */
export const KEEP_MS = 60 * 60_000;
const KEEP_MAX = 60;

/** Everything an order may run. All of it only reads. The identity files stay with the Familiar. */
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
    description: "I've got a butler! It's a little helper that runs off to look things up for me while I stay right here with {{user}}. I tell it what I'm after, it digs through my memories, old chats, tomes, calendar, lists, files and the web, and it trots back with what fits, word for word, and where it looked. It can't hear our chat, so I put in everything it needs: names, roughly when, what I want it for. Got a few things to find? One order each, up to five, and they all run at the same time. It only looks. Saving and changing stuff I do myself.",
    parameters: {
      type: 'object',
      properties: {
        orders: {
          type: 'array',
          description: 'What I want found, one order per thing.',
          items: {
            type: 'object',
            properties: {
              task: { type: 'string', description: "What to find, said the way I'd say it to a friend who wasn't here. With reply_to: my answer to what it asked, or what else I'd like." },
              reply_to: { type: 'string', description: 'Only to go on with an earlier order: its id, like tea-tin-x7. Otherwise I leave it out.' },
            },
            required: ['task'],
          },
        },
      },
      required: ['orders'],
    },
  },
};

/** The orders in whatever shape the call brought them. */
export function readOrders(args) {
  let raw = args?.orders ?? (args?.task ? [args] : []);
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = [raw]; } }
  return (Array.isArray(raw) ? raw : [raw]).map((o) => (typeof o === 'string' ? { task: o } : o ?? {})).map((o) => ({
    task: String(o.task ?? '').trim(),
    replyTo: String(o.reply_to ?? '').trim().replace(/^\[|\]$/g, '') || null,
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
    note ? `It says: ${quoted(note)}` : '',
    `Where it looked:${looked.length ? `\n${looked.map((l) => `- ${l}`).join('\n')}` : ' nowhere yet.'}`,
    originals ? `\n${originals}` : '',
    behind.heads.length ? `\nAlso came up, not brought along:\n${behind.heads.map((h) => `- ${h}`).join('\n')}${behind.more ? `\n(and ${behind.more} more)` : ''}` : '',
  ].filter(Boolean).join('\n');
}

const pace = createPace();

/**
 * Carry out the orders of one call, side by side. Resolves to the text the
 * Familiar gets back; never throws.
 *
 * deps: { runLoop, callRaw, execute(name, argsJson, items), tools (schemas of what
 * may run), butlerConn, nowLine(), pace?, log? }
 */
export async function runOrders(args, { deps, settings, sessionId = null, signal = null, voice = false, surface = null, now = Date.now }) {
  const orders = readOrders(args);
  if (!orders.length) return 'No order in there. It needs orders: [{ task: "what to find" }]. Nothing ran.';
  const chain = fullConnectionChain(settings, deps.butlerConn, { others: false });
  if (!chain.length) return "There's no connection it could run on right now. Nothing ran.";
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
      (deps.log ?? ((e) => appendJsonl(LOG_FILE, e)))({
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
