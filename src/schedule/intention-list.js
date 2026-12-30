/**
 * intention-list.js — my own list, as I read it (0.14.170).
 *
 * Grouped by what each one is for, so a to-do, a habit and a wish don't read as
 * the same pile. A long one shows its start and says how to read the rest; by
 * id, or with detail, it comes whole. Nothing here cuts text without saying so.
 */
import { describeIntentionTrigger, isToDo } from './intention-kinds.js';
import { PROMISE_SOURCE } from './promise-source.js';

const HEAD_CHARS = 220;
const day = (ts) => String(ts ?? '').slice(0, 16).replace('T', ' ');

const GROUPS = [
  ['Rounds', (i) => i.trigger?.kind === 'phase' && i.trigger?.recurring],
  ['For when we talk', (i) => i.trigger?.kind === 'on_next_contact'],
  ['Mine to work on in my free time', (i) => i.trigger?.kind === 'free_time'],
  ['Other things to do', (i) => isToDo(i)],
  ['Habits I\'m working on', (i) => i.trigger?.kind === 'practice'],
  ['Wishes', (i) => i.trigger?.kind === 'wish'],
];

/** "caught it 3 times, last 2026-12-05 18:00 (with the laundry)" Pure. */
export function markLine(marks) {
  const list = Array.isArray(marks) ? marks : [];
  if (!list.length) return 'not caught yet';
  const last = list[list.length - 1];
  return `caught it ${list.length === 1 ? 'once' : `${list.length} times`}, last ${day(last.at)}${last.note ? ` (${last.note})` : ''}`;
}

function line(i, { full, one }) {
  const kind = i.trigger?.kind;
  const what = String(i.what ?? '');
  const shown = full || what.length <= HEAD_CHARS
    ? what
    : `${what.slice(0, HEAD_CHARS).trimEnd()}… [${what.length} characters; intention_list with this id shows all of it]`;
  const tags = [
    i.visibility === 'private' ? '[private]' : '',
    i.source === PROMISE_SOURCE ? '[caught from chat]' : '',
    i.closes === 'said' ? '[say]' : '',
    one && i.status !== 'active' ? `[${i.status}${i.outcome ? `: ${i.outcome}` : ''}${i.went_into ? ` → ${i.went_into}` : ''}]` : '',
  ].filter(Boolean).join(' ');
  const when = kind === 'practice' ? markLine(i.marks) : (describeIntentionTrigger(i.trigger) || 'no set time');
  const head = `  - (${i.id}) ${shown} — ${when}${tags ? ` ${tags}` : ''}`;
  const state = [
    i.blocked_on ? `      waiting for: ${i.blocked_on}` : '',
    i.note ? `      where I got to: ${full ? i.note : i.note.slice(0, HEAD_CHARS)}${!full && i.note.length > HEAD_CHARS ? '…' : ''}` : '',
  ].filter(Boolean);
  if (!full) return [head, ...state].join('\n');
  const cond = i.condition && Object.keys(i.condition).length ? JSON.stringify(i.condition) : '';
  return [
    head,
    i.why ? `      why: ${i.why}` : '      why: (none written)',
    ...state,
    `      set: ${day(i.created_at) || 'unknown'}${i.worked_at ? ` · last worked on: ${day(i.worked_at)}` : ''}${i.contacts_shown ? ` · came up in ${i.contacts_shown} conversation(s)` : ''}`,
    ...(cond ? [`      only if: ${cond}`] : []),
    ...(kind === 'practice' ? (i.marks ?? []).slice(-10).map((m) => `      ${day(m.at)}${m.note ? ` — ${m.note}` : ''}`) : []),
  ].join('\n');
}

/** The whole list, grouped. `one`: a single intention asked for by id. Pure. */
export function formatIntentionList(items, { full = false, one = false, onItems = null } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (one) return line(list[0], { full: true, one: true }).trimStart().replace(/^- /, '');
  const taken = new Set();
  const out = [];
  const found = [];
  for (const [title, belongs] of GROUPS) {
    const mine = list.filter((i) => !taken.has(i.id) && belongs(i));
    if (!mine.length) continue;
    mine.forEach((i) => taken.add(i.id));
    const lines = mine.map((i) => line(i, { full, one: false }));
    out.push(`${title} (${mine.length}):`, ...lines);
    found.push(...lines.map((text, k) => ({
      text, key: `intention:${mine[k].id}`,
      more: full ? null : { name: 'intention_list', args: { id: mine[k].id }, starts: 'One of my intentions' },
    })));
  }
  onItems?.(found);
  return out.join('\n');
}
