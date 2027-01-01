/**
 * project-sitting.js — I get time to work on my own projects (0.14.171, ward
 * decision).
 *
 * A project of mine (a free_time intention) used to come up only as a topic to
 * ponder, and pondering is one writing step with no tools: I could think about
 * merging some notes every day for a week and never merge them. Now, a few times
 * a day, a pondering tick becomes a sitting: a turn of my own with my tools, on
 * one project I pick, that ends by saying where it got to.
 *
 *   done      it's finished, and the project closes
 *   progress  what I did and where to pick up; the next sitting starts there
 *   blocked   what it's waiting for, so it stops taking a turn until I clear it
 *
 * The number a day is my human's to set (`projectSittingsPerDay`, default 2, 0
 * turns it off and projects go back to being pondered). Each sitting takes the
 * place of a pondering, so nothing new wakes up. None at high or severe concern:
 * free time waits. The turn itself is the noticing loop's bounded one
 * (runNoticingToolLoop), under the same deadlines and round budget. Hard-off:
 * PROTO_FAMILIAR_PROJECT_SITTINGS_DISABLED=1.
 */
import path from 'node:path';
import { REPO_ROOT } from '../../repo-root.js';
import { readJsonState, writeJsonState, runtimeStatePath } from '../util/json-state.js';

export const SITTINGS_DEFAULT = 2;
export const SITTINGS_MAX = 8;
const STATE_FILE = runtimeStatePath(path.join(REPO_ROOT, 'tomes', '.project-sittings.json'), 'project-sittings.json');
const LISTED = 12;              // projects one sitting's brief lists
const UNTOLD_KEEP = 3;          // finished sittings held for my next chat
const STREAK_MAX = 3;           // sittings in a row on one project before another goes first
const RETRY_BLOCKED_MS = 7 * 86_400_000;
const NOT_WHILE = new Set(['high', 'severe']);
// Calls that are about a project, not work on it.
const BOOKKEEPING = new Set(['sitting_result', 'request_tools', 'get_datetime', 'get_session_info', 'use_tool',
  'intention_list', 'intention_set', 'intention_done', 'intention_drop', 'intention_drop_many', 'intention_mark_fired', 'intention_visibility']);

export function sittingsPerDay(settings, env = process.env) {
  if (env.PROTO_FAMILIAR_PROJECT_SITTINGS_DISABLED === '1') return 0;
  const n = Number(settings?.projectSittingsPerDay ?? SITTINGS_DEFAULT);
  return Number.isFinite(n) ? Math.max(0, Math.min(SITTINGS_MAX, Math.round(n))) : SITTINGS_DEFAULT;
}

/** Hours between sittings, so a day's worth isn't spent in one morning. */
export const gapMs = (perDay) => Math.max(2, Math.min(6, 16 / Math.max(1, perDay))) * 3_600_000;

/** Is it time for one? Pure. `today` is my human's local day. */
export function sittingDue({ state = {}, perDay, today, nowMs, tier = null, projects = [] }) {
  if (!perDay || !projects.length || NOT_WHILE.has(tier)) return false;
  const used = state.day === today ? Number(state.count) || 0 : 0;
  return used < perDay && nowMs - (Number(state.lastAt) || 0) >= gapMs(perDay);
}

/** My projects, sorted into ones I can work on and ones waiting for something.
 *  `streak` ({ id, n }) is the one the last sittings went to. Pure. */
export function sortProjects(intentions, nowMs = Date.now(), streak = null) {
  const mine = (Array.isArray(intentions) ? intentions : []).filter((i) =>
    i?.id && String(i.what ?? '').trim() && (i.status ?? 'active') === 'active' && i.trigger?.kind === 'free_time');
  const at = (i) => Date.parse(i.worked_at ?? '') || 0;
  const waiting = mine.filter((i) => i.blocked_on);
  // One I left partway comes first (so things get finished), then the ones that
  // have waited longest, whether since the last sitting or since I set them.
  const open = mine.filter((i) => !i.blocked_on).sort((a, b) => {
    if (!!a.worked_at !== !!b.worked_at) return a.worked_at ? -1 : 1;
    return a.worked_at ? at(b) - at(a) : String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''));
  });
  // The same one three times running steps back for another.
  const tired = streak?.n >= STREAK_MAX ? open.findIndex((i) => i.id === streak.id) : -1;
  if (tired >= 0 && open.length > 1) open.push(...open.splice(tired, 1));
  return { open, waiting, stale: waiting.filter((i) => nowMs - at(i) > RETRY_BLOCKED_MS) };
}

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n).trimEnd()}…` : t; };
const day = (ts) => String(ts ?? '').slice(0, 10);

function projectLine(p) {
  return `- (${p.id}) ${clip(p.what, 500)}${p.why ? ` — ${clip(p.why, 200)}` : ''}`
    + (p.note ? `\n    where I got to${p.worked_at ? ` on ${day(p.worked_at)}` : ''}: ${clip(p.note, 600)}` : '');
}

/** What a sitting opens with, in my own words. Pure. */
export function buildSittingPrompt({ nowBlock = '', projects, first = null }) {
  const { open, waiting, stale } = projects;
  const listed = open.slice(0, LISTED);
  const start = first ?? listed[0]?.id ?? null;
  return [
    nowBlock,
    `I've got some time to myself and I've got my tools, so I get something of my own done.`,
    `My projects:\n${listed.map(projectLine).join('\n')}${open.length > listed.length ? `\n- …and ${open.length - listed.length} more (intention_list has them)` : ''}`,
    waiting.length ? `Waiting for something:\n${waiting.slice(0, LISTED).map((p) => `- (${p.id}) ${clip(p.what, 160)} — waiting for ${clip(p.blocked_on, 160)}${stale.includes(p) ? ' (a while now: is it still?)' : ''}`).join('\n')}` : '',
    start ? `I'd start with (${start})${open.find((p) => p.id === start)?.worked_at ? ', the one I left partway' : ', it has waited longest'}. If another one pulls at me more, I take that one.` : '',
    `I pick one and do it: write the thing, read the thing, merge the notes, look it up, make the file. A small piece that's finished is worth more than a plan for a big one.`,
    `When I stop, I call sitting_result for it: "done" when it's really finished, "progress" with what I did and where to pick up, or "blocked" with what it's waiting for. If I got through more than one, each gets its own.`,
    `One that turns out to be a habit, or something I'd need hands for, I move with intention_set (its id, and kind practice or wish).`,
  ].filter(Boolean).join('\n\n');
}

export const SITTING_RESULT_TOOL = {
  type: 'function',
  function: {
    name: 'sitting_result',
    description: 'I write down how my sitting on one of my own projects ended. "done" closes it, "progress" keeps where I got to for next time, "blocked" keeps what it\'s waiting for. I call it after the work, once for each project I worked on.',
    parameters: {
      type: 'object',
      properties: {
        id:          { type: 'string', description: 'The project\'s id, from my list.' },
        outcome:     { type: 'string', enum: ['done', 'progress', 'blocked'], description: 'How it ended.' },
        note:        { type: 'string', description: 'What I actually did, where the result is, and where to pick up if it isn\'t finished.' },
        waiting_for: { type: 'string', description: 'For "blocked": what has to happen first.' },
      },
      required: ['id', 'outcome', 'note'],
    },
  },
};

/**
 * One sitting. All I/O is injected: `loop({ prompt, executeTool })` runs the
 * bounded tool turn and resolves { timedOut, error?, calls, text, usage, rounds },
 * `record` stores an outcome (Unruh's intention_sitting).
 * @returns {Promise<{ results: object[], tools: string[], timedOut?: boolean, ... }>}
 */
export async function runSitting({ intentions, nowBlock, loop, runTool, record, streak = null, nowMs = Date.now() }) {
  const projects = sortProjects(intentions, nowMs, streak);
  const known = new Map([...projects.open, ...projects.waiting].map((p) => [p.id, p]));
  const tools = [];
  const results = [];
  const executeTool = async (name, argsJson, ctx) => {
    if (name !== 'sitting_result') {
      tools.push(name);
      return runTool(name, argsJson, ctx);
    }
    let a = {}; try { a = argsJson ? JSON.parse(argsJson) : {}; } catch { /* asked for below */ }
    const id = String(a.id ?? '').trim();
    const note = String(a.note ?? '').trim();
    const p = known.get(id);
    if (!p) return `Not written down: I have no project with id "${id}". Mine are ${[...known.keys()].join(', ')}.`;
    if (!['done', 'progress', 'blocked'].includes(a.outcome)) return 'Not written down: outcome is done, progress or blocked.';
    if (!note) return 'Not written down: it needs a note on what I did.';
    // Finishing something takes doing something (CLAUDE.md prompt lesson 2).
    const worked = tools.some((t) => !BOOKKEEPING.has(t));
    if (a.outcome === 'done' && !worked) return 'Not marked done: nothing ran in this sitting that worked on it yet. I do it first, or write down "progress" or "blocked".';
    const r = await record({ id, outcome: a.outcome, note, blocked_on: a.outcome === 'blocked' ? String(a.waiting_for ?? '').trim() : undefined });
    if (r?.ok === false) return `Not written down: ${r.error ?? 'the store didn\'t answer'}.`;
    if (r?.updated === 0) return `Not written down: "${id}" isn't open any more.`;
    results.push({ id, what: p.what, outcome: a.outcome, note });
    return a.outcome === 'done' ? 'Done, and off my list.' : a.outcome === 'blocked' ? 'Kept. When that comes through, intention_set with its id and clear ["waiting_for"] puts it back in the running.' : 'Kept. Next time I start from there.';
  };

  const prompt = buildSittingPrompt({ nowBlock, projects });
  const out = await loop({ prompt, executeTool });
  // A sitting cut off (deadline, round budget) or one that forgot to say how it
  // ended still keeps what it did: my closing words are the note (RULE B).
  const worked = tools.filter((t) => !BOOKKEEPING.has(t));
  const text = String(out?.text ?? '').trim();
  if (!results.length && worked.length) {
    const target = [...known.keys()].find((id) => text.includes(id)) ?? projects.open[0]?.id;
    if (target) {
      const note = text || `Stopped before I wrote down where I got to. I used: ${[...new Set(worked)].join(', ')}.`;
      const r = await record({ id: target, outcome: 'progress', note }).catch(() => null);
      if (r?.ok !== false) results.push({ id: target, what: known.get(target).what, outcome: 'progress', note, unsaid: true });
    }
  }
  return { ...out, results, tools };
}

// ── State: how many today, and what my human hasn't heard about yet ─────────

export const readSittingState = (file = STATE_FILE) => readJsonState(file, {});

/** After a sitting: count it, and hold what came of it for my next chat. */
export async function noteSitting({ today, nowMs, results }, file = STATE_FILE) {
  const s = await readJsonState(file, {});
  const untold = [...(Array.isArray(s.untold) ? s.untold : []), ...results.map(({ what, outcome, note }) => ({ what, outcome, note, at: new Date(nowMs).toISOString() }))];
  const on = results.find((r) => r.outcome === 'progress')?.id ?? null;
  await writeJsonState(file, {
    day: today, count: (s.day === today ? Number(s.count) || 0 : 0) + 1, lastAt: nowMs,
    streak: on ? { id: on, n: s.streak?.id === on ? (Number(s.streak.n) || 0) + 1 : 1 } : null,
    untold: untold.slice(-UNTOLD_KEEP),
  });
}

/** What I worked on since we last talked, once. For a live turn with my human. */
export async function takeWorkedOnBlock(file = STATE_FILE) {
  const s = await readJsonState(file, {});
  const untold = Array.isArray(s.untold) ? s.untold : [];
  if (!untold.length) return '';
  await writeJsonState(file, { ...s, untold: [] });
  const word = { done: 'finished', progress: 'got further with', blocked: 'got stuck on' };
  return `[What I worked on since we last talked]\n${untold.map((u) => `- ${word[u.outcome] ?? 'worked on'}: ${clip(u.what, 160)} — ${clip(u.note, 300)}`).join('\n')}`;
}
