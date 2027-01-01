// change-order.js — an order about something that's already there: new words for it,
// ticking it off, or taking it out (butler step 3, 0.14.198).
//
// Like saving, no model works on it. The Familiar names the one entry by its exact id
// and says where it is; code looks at it first and then does that one thing. A near
// miss is never taken for the entry that was meant: a tome entry by half its title, or
// an event where the order says reminder, and nothing happens.
//
// What can't be got back decides the rest:
//   - Something that gives something up waits while new words from the same call
//     didn't go in (`givesUp`, and the order they run in: inTurn). So swapping an old
//     entry for a new one never ends with neither.
//   - What was taken out, or lost most of its words, is said back whole enough to put
//     it in again. That also keeps the turn open, so it gets read.
//   - Something that repeats needs the day, or `all`. Nothing ends a series by leaving
//     a field out.
//   - Filled-in "no"s change nothing: models write false into fields they don't use,
//     and care:false would take a memory out of what the safety loops see.

import { expandOccurrences } from '../schedule/recurrence.js';
import {
  NEXT_TALK, SAVE_PLACES, exactTome, given, isOver, quoted, readTime, reminderText, saverOf, timeProblem, wordsAreIn, isPutOrder, readPutOrder,
} from './save-order.js';

export const DEEDS = ['done', 'cancel', 'carry_over', 'delete'];
const ON_SCHEDULE = new Set(['reminder', 'task', 'event']);
const RESOLUTION = { done: 'done', cancel: 'cancelled', carry_over: 'carried_forward' };
const TOOLS = {
  memory: { words: 'update_memory_by_id', delete: 'delete_memory_by_id' },
  tome: { words: 'edit_tome_entry', delete: 'delete_tome_entry' },
  schedule: { words: 'schedule_edit', done: 'schedule_resolve', cancel: 'schedule_resolve', carry_over: 'schedule_resolve', delete: 'schedule_delete' },
  intention: { words: 'intention_set', done: 'intention_done', cancel: 'intention_drop', delete: 'intention_drop' },
};
/** Every tool an order about something that's there can run. */
export const CHANGERS = new Set([...Object.values(TOOLS).flatMap((t) => Object.values(t)), 'intention_mark_fired', 'keep_memory_private']);

/** The fields new words can come with. `tome` only says where the entry is. */
const TAKES = {
  memory: ['save', 'care', 'just_us'], tome: ['save', 'title', 'keywords', 'tome'],
  reminder: ['save', 'title', 'when', 'all'], task: ['save', 'when', 'all'], event: ['save', 'when', 'until', 'all'], intention: ['save', 'when'],
};
const FIELDS = ['save', 'title', 'about', 'just_us', 'stays_true', 'care', 'keywords', 'tome', 'when', 'until', 'repeats'];

const kindOf = (to) => (ON_SCHEDULE.has(to) ? 'schedule' : to);
const doesOf = (o) => o.do || 'words';
const an = (to) => (to === 'event' || to === 'intention' ? `an ${to}` : to === 'tome' ? 'a tome note' : `a ${to}`);

/** An order about something that's already there. */
export const isChangeOrder = (o) => !!o && (!!o.id || !!o.do);
/** It lets go of something: taking it out, or closing an intention. */
export const givesUp = (o) => isChangeOrder(o) && (o.do === 'delete' || (o.to === 'intention' && !!o.do));

/** Whatever takes something out for good runs last. Everything else keeps its place. */
export function inTurn(orders) {
  const last = (o) => isChangeOrder(o) && o.do === 'delete' && o.to !== 'intention';
  return [...orders.filter((o) => !last(o)), ...orders.filter(last)];
}

/** The tools a butler call puts away, changes or takes out with (turn-end.js, promise-catch.js). */
export function toolsIn(args) {
  let raw = args?.orders ?? args;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = []; } }
  return (Array.isArray(raw) ? raw : [raw]).filter(isPutOrder).map(readPutOrder)
    .map((o) => (isChangeOrder(o) ? TOOLS[kindOf(o.to)]?.[doesOf(o)] : saverOf(o))).filter(Boolean);
}

const SHOWN = 4000;
const whole = (s) => (s.length > SHOWN ? `${s.slice(0, SHOWN)}… (${s.length - SHOWN} more characters)` : s);
const count = (n) => n.toLocaleString('en-US');
/** New words that are a lot less than the old ones: what it said, so it can go back. */
function muchLess(old, next) {
  return old.length - next.length > 150 && next.length < old.length * 0.6
    ? `That put ${count(next.length)} characters in place of ${count(old.length)}. It said: "${whole(old)}"` : '';
}

/** Whether something that repeats comes round on that day. */
function comesUp(item, day) {
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(String(item.payload?.recurrence?.freq ?? '').toLowerCase())) return true;
  return expandOccurrences(item, new Date(`${day}T00:00:00`).getTime(), new Date(`${day}T23:59:59`).getTime(), { includeResolved: true }).length > 0;
}

// ── What one order comes to: { tool, args, first?, look?, was? } or { error } ─

const HOW = {
  memory: {
    words: (o, item) => {
      const keepsCare = o.care === false && item.care === 'high';
      const args = { id: o.id, ...(o.save ? { content: o.save } : {}), ...(o.care ? { high_care: true } : {}) };
      const only = Object.keys(args).length === 1;
      if (only && !o.just_us) return { error: keepsCare ? "it's marked as care, and that only comes off with update_memory_by_id." : '' };
      return {
        ...(only ? { tool: 'keep_memory_private', args: { id: o.id } } : { args }),
        // Private first: new words never stand open, not even for a moment.
        ...(o.just_us && !only ? { first: { tool: 'keep_memory_private', args: { id: o.id } } } : {}),
        look: [muchLess(item.text, o.save || item.text), keepsCare ? "It's still marked as care. update_memory_by_id takes that off." : ''].filter(Boolean).join(' '),
      };
    },
    delete: (o, item) => ({ args: { id: o.id }, was: `It said: "${whole(item.text)}"` }),
  },
  tome: {
    words: (o, item) => (o.save || o.title || o.keywords.length ? {
      args: { tome: item.tome, entry: item.id, ...(o.save ? { content: o.save } : {}), ...(o.title ? { title: o.title } : {}), ...(o.keywords.length ? { keywords: o.keywords } : {}) },
      look: o.save ? muchLess(item.text, o.save) : '',
    } : { error: '' }),
    delete: (o, item) => ({ args: { tome: item.tome, entry: item.id }, was: `It said: "${whole(item.text)}"` }),
  },
  schedule: {
    words: (o, item, { nowIso }) => {
      const args = { id: o.id };
      for (const [field, name] of [['when', 'when'], ['until', 'end']]) {
        if (!o[field]) continue;
        const t = readTime(o[field]);
        if (!t) return { error: timeProblem(field, o[field]) };
        args[name] = t;
      }
      if (o.to !== 'reminder') { if (o.save) args.label = o.save; } else Object.assign(args, newReminderText(o, item));
      if (Object.keys(args).length === 1) return { error: '' };
      if (item.payload?.recurrence && !o.all) return { error: 'it repeats, so this would change every one of them. all: true says that\'s what I want. One day alone can\'t be changed, only done, cancel or carry_over with its day.' };
      if (o.to === 'reminder' && !item.payload?.recurrence && args.when && isOver(args.when, nowIso)) return { error: `${args.when} is already over; it's ${nowIso.slice(0, 16)} now.` };
      return { args };
    },
    deed: (o, item) => {
      if (o.do === 'carry_over' && o.to === 'reminder') return { error: "a reminder that's carried over wouldn't go off any more. when moves it." };
      const args = { id: o.id, resolution: RESOLUTION[o.do] };
      if (!item.payload?.recurrence) return { args: { ...args, ...(o.day ? { occurrence_date: o.day } : {}) } };
      if (o.day && o.all) return { error: 'it has a day and all: true. It\'s one or the other.' };
      if (o.all) return { args: { ...args, scope: 'series' } };
      if (!o.day) return { error: 'it repeats. day says which one (YYYY-MM-DD), or all: true ends every one from now on.' };
      if (!readTime(`${o.day}T00:00`)) return { error: `day says "${o.day}", and it needs to look like 2026-01-07.` };
      return comesUp(item, o.day) ? { args: { ...args, occurrence_date: o.day } } : { error: `it doesn't come round on ${o.day}.` };
    },
    delete: (o, item) => {
      const rep = item.payload?.recurrence;
      if (rep && !o.all) return { error: 'it repeats, and delete takes out every one of them. all: true says that\'s what I want. For one day it\'s cancel with that day.' };
      return {
        args: { id: o.id },
        was: `It was ${an(o.to)}${item.when ? ` for ${item.when}` : ' with no time'}${item.end ? ` until ${item.end}` : ''}${rep ? `, ${rep.freq}` : ''}${item.payload?.message ? `, and it said: "${whole(item.payload.message)}"` : ''}.`,
      };
    },
  },
  intention: {
    words: (o, item, { nowIso }) => {
      if (!o.save && !o.when) return { error: '' };
      const args = { id: o.id, ...(o.save ? { what: o.save } : {}) };
      if (!o.when) return { args };
      if (isRound(item)) return { error: "it's a round, and a time of its own would end that. intention_set changes when it comes round." };
      if (NEXT_TALK.test(o.when)) return { args: { ...args, trigger: { kind: 'on_next_contact' } } };
      const at = readTime(o.when);
      if (!at) return { error: `when says "${o.when}", and it can be a day and a time like 2026-01-07T09:00, or "next talk".` };
      return isOver(at, nowIso) ? { error: `${at} is already over; it's ${nowIso.slice(0, 16)} now.` } : { args: { ...args, trigger: { kind: 'at', at } } };
    },
    // A round comes back: done means this time, unless it's all of it.
    done: (o, item) => ({ args: { id: o.id }, ...(isRound(item) && !o.all ? { tool: 'intention_mark_fired' } : {}) }),
    cancel: (o) => ({ args: { id: o.id } }),
  },
};
HOW.schedule.done = HOW.schedule.cancel = HOW.schedule.carry_over = HOW.schedule.deed;
HOW.intention.delete = HOW.intention.cancel;

const isRound = (i) => i?.trigger?.kind === 'phase' && !!i.trigger.recurring;

/**
 * New words for a reminder, which has a label and maybe a message under it. A label of
 * its own stays; one that was only the start of the old message follows the new one.
 */
function newReminderText(o, item) {
  if (!o.save) return o.title ? { label: o.title } : {};
  const old = String(item.payload?.message ?? '').replace(/\s+/g, ' ').trim();
  const named = old && !old.startsWith(String(item.label ?? '').replace(/…$/, '').trim());
  if (named && !o.title) return { message: o.save };
  const t = reminderText(o);
  return { ...t, ...(old && !t.message ? { message: t.label } : {}) };   // the same twice: schedule_edit leaves just the label
}

/**
 * Carry out one order about something that's there. Never throws.
 *
 * deps: { execute(name, argsJson), lookAt(kind, id, tome), tomeNames(), nowIso() }
 *   lookAt → { item } | { error } | {} (there's nothing with that id)
 * `held`: new words from this call didn't go in, so nothing is given up now.
 * @returns {Promise<{ in, look, change: true, to, tool, line }>}
 */
export async function carryOutChange(order, { deps, sessionId = null, now = Date.now, held = false }) {
  const o = { ...order, id: String(order.id ?? '').trim() };
  const kind = kindOf(o.to), does = doesOf(o);
  let name = o.id ? `"${o.id}"` : 'An order', tool = TOOLS[kind]?.[does] ?? null;
  const stays = (why) => ({ in: false, look: true, change: true, to: o.to || '?', tool, line: `${name} ${o.id ? 'stays as it is' : "didn't work"}: ${why}` });
  const nothing = `there's nothing new in it. It can take ${(TAKES[o.to] ?? []).filter((f) => f !== 'all' && f !== 'tome').join(', ')}, or do.`;

  if (!o.id) return stays(`do says "${o.do}", but not what with. That takes its id.`);
  if (o.task) return stays("an order either looks for something or changes something. This one has both, so it did neither.");
  if (!SAVE_PLACES.includes(o.to)) return stays(o.to ? `there's no place called "${o.to}". It can be ${SAVE_PLACES.join(', ')}.` : 'to says where it is, and that\'s missing.');
  if (o.do && !DEEDS.includes(o.do)) return stays(`do says "${o.do}", and it can be ${DEEDS.join(', ')}.`);
  if (!tool) return stays(`${an(o.to)} can't be "${o.do}". It can get new words, or do: ${DEEDS.filter((d) => TOOLS[kind][d]).join(', ')}.`);

  try {
    const tome = o.to === 'tome' ? await exactTome(o.tome, deps.tomeNames) : {};
    if (tome.error) return stays(tome.error);
    const seen = (await deps.lookAt(kind, o.id, tome.name)) ?? {};
    const item = seen.item;
    if (!item && seen.error) return stays(`it couldn't be looked at first (${seen.error}), so nothing was touched.`);
    // What I've kept to tell someone isn't among the intentions, but intention_drop knows it.
    const passOn = !item && tool === 'intention_drop';
    if (!item && !passOn) return stays(`there's no ${o.to === 'tome' ? `entry with that id in "${tome.name}"` : `${o.to} with that id`}.`);
    if (item) {
      const words = item.title || item.label || item.what || item.text || '';
      if (words) name = quoted(words);
      if (kind === 'schedule' && item.type !== o.to) return stays(`that id is ${an(item.type)}, not ${an(o.to)}.`);
      if (kind === 'intention' && item.status && item.status !== 'active') return stays(`it's already ${item.status}.`);
    }
    if (does !== 'words') {
      // Its own words repeated in save only say which one is meant.
      const same = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
      const more = ['save', 'title', 'keywords', 'when', 'until', 'repeats'].filter((f) => given(o, f) && !(f === 'save' && item && [item.label, item.what, item.title, item.text].some((w) => w && same(w) === same(o.save))));
      if (more.length) return stays(`it has do: ${o.do} and also ${more.join(', ')}. One order does one of them.`);
    } else if (o.just_us && o.to !== 'memory') {
      return stays(`just_us can't be set on ${an(o.to)} that's already there${o.to === 'tome' ? '. A new one with just_us and delete for this one do it, in one go' : ''}.`);
    } else if (o.day) {
      return stays('day only goes with done, cancel and carry_over. One day alone can\'t get new words.');
    }

    const plan = HOW[kind][does](o, item ?? {}, { nowIso: deps.nowIso?.() ?? '' });
    if (plan.error !== undefined) return stays(plan.error || nothing);
    tool = plan.tool ?? tool;
    if (givesUp(o)) {
      if (held) return stays("something new in this call didn't go in, so nothing is let go of until that's sorted.");
      if (o.do === 'delete' && wordsAreIn(sessionId, o.id, now())) return stays("the words I just saved were already in there, word for word, so this is the one that holds them.");
    }

    for (const step of [plan.first, { tool, args: plan.args }].filter(Boolean)) {
      const answer = String(await deps.execute(step.tool, JSON.stringify(step.args)) ?? '').trim();
      const went = /^ok\b/i.test(answer);
      if (step === plan.first && went) continue;
      if (!went) return { ...stays(answer || 'no answer came back.'), ...(plan.first && step !== plan.first ? { line: `${name} is just between us now, but the new words didn't go in: ${answer || 'no answer came back.'}` } : {}) };
      const left = does === 'words' ? FIELDS.filter((f) => given(o, f) && !(f === 'care' && !o.care) && !TAKES[o.to].includes(f)) : [];
      const extra = [
        plan.was, plan.look,
        left.length ? `${left.join(' and ')} can't be changed on ${an(o.to)}, so ${left.length > 1 ? 'they were' : 'it was'} left out.` : '',
      ].filter(Boolean).join(' ');
      return {
        in: true, change: true, to: o.to, tool,
        look: !!extra || /⚠|Still on it|still says/.test(answer),
        line: `${name}: ${answer.replace(/^ok(?::\s*|$)/i, '') || 'done.'}${extra ? ` ${extra}` : ''}`,
      };
    }
  } catch (err) {
    return stays(String(err?.message ?? err));
  }
}
