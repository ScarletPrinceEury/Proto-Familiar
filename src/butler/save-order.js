// save-order.js — an order to put something away (butler step 2, 0.14.182).
//
// No model works on it. The Familiar writes the words and says where they go and who
// they're about; everything else is code: which tool, which argument. The step 0 test
// had small models save, and all of them filled in what nobody had said (a title, a
// care mark). Here there's nobody to fill anything in: what the order doesn't say
// stays empty, and what doesn't fit the place it goes to is named, not dropped quietly.
//
// The words reach the tool character for character. What the tool answers comes back
// as it is, a refusal included.
//
// It runs inside the turn, one save after the other, next to any lookups. A save takes
// well under a second; the wait it used to cost was the Familiar's own model being
// asked again afterwards, and turn-end.js (`answeredWhileFiling`) ends the turn before
// that when the reply is already out.

/** The same order again this soon is a slip, not a second wish. */
export const SAME_ORDER_MS = 10 * 60_000;
export const SAVES_AT_ONCE = 20;

const REPEATS = ['daily', 'weekly', 'monthly', 'yearly'];
const NEXT_TALK = /^next[ _]?(talk|contact|chat|time( we talk)?)$/i;
const TIME = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?(Z|[+-]\d\d:?\d\d)?$/;

const quoted = (s, n = 70) => { const t = s.replace(/\s+/g, ' ').trim(); return `"${t.length > n ? `${t.slice(0, n).trimEnd()}…` : t}"`; };

/** "2026-01-07 09:00" → "2026-01-07T09:00:00"; null when it isn't a real time. */
function readTime(raw) {
  const m = TIME.exec(String(raw ?? '').trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s = '00', zone = ''] = m;
  const t = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
  const real = t.getUTCFullYear() === +y && t.getUTCMonth() === +mo - 1 && t.getUTCDate() === +d && +h < 24 && +mi < 60 && +s < 60;
  return real ? `${y}-${mo}-${d}T${h}:${mi}:${s}${zone}` : null;
}

const timeProblem = (field, raw) => (raw
  ? `${field} says "${raw}", and it needs a day and a time like 2026-01-07T09:00.`
  : `it needs ${field}: a day and a time like 2026-01-07T09:00.`);

/** The times and the repeat of a schedule item: { args } or { error }. */
function timing(o, { needed = false, end = false } = {}) {
  const args = {};
  for (const [field, name, must] of [['when', 'when', needed], ...(end ? [['until', 'end', false]] : [])]) {
    if (!o[field] && !must) continue;
    const t = readTime(o[field]);
    if (!t) return { error: timeProblem(field, o[field]) };
    args[name] = t;
  }
  if (o.repeats) {
    if (!REPEATS.includes(o.repeats.toLowerCase())) return { error: `repeats says "${o.repeats}", and it can be ${REPEATS.join(', ')}.` };
    if (!args.when) return { error: 'something that repeats needs when: the first time.' };
    args.recurrence = { freq: o.repeats.toLowerCase() };
  }
  return { args };
}

/** A time that's over can't bring anything back. Only plain local times are compared. */
const isOver = (t, nowIso) => !!nowIso && t.length === 19 && t < nowIso.slice(0, 19);

/**
 * A reminder shows its label with its message under it. A short one is just the label;
 * anything longer is the message, whole, with its start on top. ({time} is only filled
 * in a message, reminders-loop.js.)
 */
function reminderText(o) {
  const all = o.save.trim();
  if (!o.title && all.length <= 80 && !/\n|\{time\}/.test(all)) return { label: all };
  const start = all.replace(/\s+/g, ' ');
  return { label: o.title || (start.length > 80 ? `${start.slice(0, 80).trimEnd()}…` : start), message: o.save };
}

/**
 * Where an order can go: the tool, the fields it uses, and its arguments.
 * `make(order, ctx)` → { args, open? } or { error }. `open`: what was left open, said
 * back to the Familiar.
 */
const PLACES = {
  memory: {
    tool: 'save_memory', uses: ['title', 'about', 'just_us', 'stays_true', 'care'],
    make: (o) => {
      const people = o.about.length ? o.about : ['unsure'];
      const justMe = people.every((p) => o.isMe(p));
      const onlyUs = people.every((p) => o.isMe(p) || o.isWard(p));
      return {
        args: {
          content: o.save,
          // Something that's simply true about my human or me has its own shelf. About
          // someone else it's an entry of its own, like anything I give a title.
          granularity: o.stays_true || o.title ? 'significant' : 'daily',
          ...(o.stays_true && onlyUs ? { register: justMe ? 'me' : 'ward' } : {}),
          ...(o.title ? { title: o.title } : {}),
          ...(o.care === undefined ? {} : { high_care: o.care }),
          about: people,
          ...(o.just_us ? { just_us: true } : {}),
        },
        open: o.about.length ? '' : "The order doesn't say who it's about, so that's left open.",
      };
    },
  },
  tome: {
    tool: 'save_to_tome', uses: ['title', 'keywords', 'tome', 'just_us'],
    make: async (o, { tomeNames }) => {
      const tome = o.tome ? await whichTome(o.tome, tomeNames) : {};
      if (tome.error) return tome;
      return {
        args: { ...(o.title ? { title: o.title } : {}), content: o.save, keywords: o.keywords, ...(tome.name ? { tome: tome.name } : {}), ...(o.just_us ? { content_tag: 'private' } : {}) },
        open: o.keywords.length ? '' : "The order has no keywords, so it won't come up on its own.",
      };
    },
  },
  reminder: {
    tool: 'schedule_add_reminder', uses: ['title', 'when', 'repeats'],
    make: (o, { nowIso }) => {
      const t = timing(o, { needed: true });
      if (t.error) return t;
      if (isOver(t.args.when, nowIso)) return { error: `${t.args.when} is already over; it's ${nowIso.slice(0, 16)} now.` };
      return { args: { ...reminderText(o), ...t.args } };
    },
  },
  task: {
    tool: 'schedule_add_task', uses: ['when', 'repeats'],
    make: (o) => { const t = timing(o); return t.error ? t : { args: { label: o.save, ...t.args } }; },
  },
  event: {
    tool: 'schedule_add_event', uses: ['when', 'until', 'repeats'],
    make: (o) => { const t = timing(o, { needed: true, end: true }); return t.error ? t : { args: { label: o.save, ...t.args } }; },
  },
  intention: {
    tool: 'intention_set', uses: ['when'],
    make: (o, { nowIso }) => {
      if (!o.when) return { args: { what: o.save } };
      if (NEXT_TALK.test(o.when)) return { args: { what: o.save, trigger: { kind: 'on_next_contact' } } };
      const at = readTime(o.when);
      if (!at) return { error: `when says "${o.when}", and it can be a day and a time like 2026-01-07T09:00, or "next talk".` };
      if (isOver(at, nowIso)) return { error: `${at} is already over; it's ${nowIso.slice(0, 16)} now.` };
      return { args: { what: o.save, trigger: { kind: 'at', at } } };
    },
  },
};
export const SAVE_PLACES = Object.keys(PLACES);
/** Every tool a save order can run. All of them only add. */
export const SAVERS = new Set(Object.values(PLACES).map((p) => p.tool));

/** The tome that's meant: one there is, or a new one. A near miss is asked about, never guessed. */
async function whichTome(name, tomeNames) {
  const plain = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/^(my|the) | tome$/g, '').trim();
  const all = (await tomeNames?.().catch(() => null)) ?? [];
  const same = all.filter((t) => t === name.trim());
  const alike = same.length ? same : all.filter((t) => plain(t) === plain(name));
  if (alike.length === 1) return { name: alike[0] };
  const near = alike.length ? alike : all.filter((t) => { const a = plain(t), b = plain(name); return a && b && (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `)); });
  return near.length
    ? { error: `there's no tome called "${name}", but there's ${near.map((t) => `"${t}"`).join(' and ')}. The exact name puts it there.` }
    : { name: name.trim() };
}

const FIELDS = ['title', 'about', 'just_us', 'stays_true', 'care', 'keywords', 'tome', 'when', 'until', 'repeats'];
const text = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const list = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map(text).filter(Boolean);
const yesNo = (v) => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : undefined);

/** Whether an order is there to put something away. */
export const isSaveOrder = (o) => !!o && typeof o === 'object' && [o.save, o.to].some((v) => text(v) !== '');

/** A save order in whatever shape the call brought it. The words stay untouched. */
export function readSaveOrder(o) {
  return {
    save: typeof o.save === 'string' ? o.save : '',
    to: text(o.to).toLowerCase().replace(/ies$/, 'y').replace(/s$/, ''),
    title: text(o.title), tome: text(o.tome), when: text(o.when), until: text(o.until), repeats: text(o.repeats),
    about: list(o.about), keywords: list(o.keywords),
    just_us: yesNo(o.just_us) === true, stays_true: yesNo(o.stays_true) === true, care: yesNo(o.care),
  };
}

/** Where it goes when the order doesn't say. A time alone could mean three things. */
const placeOf = (o) => o.to || (o.when ? '' : o.keywords.length || o.tome ? 'tome' : 'memory');

/** The tools a butler call saves with, for whoever asks which tools a turn ran (promise-catch.js). */
export function saversIn(args) {
  let raw = args?.orders ?? args;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = []; } }
  return (Array.isArray(raw) ? raw : [raw]).filter(isSaveOrder)
    .map((o) => PLACES[placeOf(readSaveOrder(o))]?.tool).filter(Boolean);
}

const given = (o, f) => (Array.isArray(o[f]) ? o[f].length > 0 : typeof o[f] === 'string' ? o[f] !== '' : f === 'care' ? o.care !== undefined : o[f] === true);
/** What the savers answer when it's in. "ok" alone means there's nothing to add. */
const IS_IN = /^(?:ok\b|saved\b|memory saved\b|it's (?:already )?in my memory\b)/i;

const done = new Map();   // session + order → { at, said }
export function __forgetSavesForTest() { done.clear(); }

/**
 * Carry out one save order. Never throws.
 *
 * deps: { execute(name, argsJson), tomeNames(), nowIso(), names: { user, char } }
 * @returns {Promise<{ in: boolean, look: boolean, line: string, to: string, tool: string|null }>}
 *   in: it's stored. look: stored, with something the Familiar should read.
 */
export async function carryOutSave(order, { deps, sessionId = null, now = Date.now }) {
  const o = { ...order, to: placeOf(order) };
  const place = PLACES[o.to];
  const not = (why) => ({ in: false, look: true, to: o.to || '?', tool: place?.tool ?? null, line: `${o.save.trim() ? quoted(o.save) : 'An order'} didn't go in: ${why}` });
  if (!o.save.trim()) return not('there are no words in `save`.');
  if (!place) return not(o.to ? `there's no place called "${o.to}". It can be ${SAVE_PLACES.join(', ')}.` : 'it has a time, but not whether it\'s a reminder, an event, a task or an intention. `to` says that.');
  const oneOf = (...names) => (n) => names.some((x) => x && x.toLowerCase() === n.trim().toLowerCase());
  const who = { isMe: oneOf('me', 'myself', 'i', '{{char}}', deps.names?.char), isWard: oneOf('my human', '{{user}}', deps.names?.user) };

  const nowMs = now();
  for (const [k, v] of done) if (nowMs - v.at > SAME_ORDER_MS) done.delete(k);
  const key = JSON.stringify([sessionId, o]);
  const before = done.get(key);
  if (before) return { ...before.result, line: `${quoted(o.save)} went in a moment ago with the same order, so it's there once: ${before.said}` };

  try {
    const { args, error, open = '' } = await place.make({ ...o, ...who }, { nowIso: deps.nowIso?.() ?? '', tomeNames: deps.tomeNames });
    if (error) return not(error);
    const answer = String(await deps.execute(place.tool, JSON.stringify(args)) ?? '').trim();
    if (!IS_IN.test(answer)) return not(answer || 'no answer came back.');
    const unused = FIELDS.filter((f) => given(o, f) && !place.uses.includes(f));
    const said = answer.replace(/^ok(?::\s*|$)/i, '') || 'saved.';
    const extra = [open, unused.length ? `${unused.join(' and ')} ${unused.length > 1 ? "don't" : "doesn't"} go with ${o.to === 'event' || o.to === 'intention' ? 'an' : 'a'} ${o.to}, so ${unused.length > 1 ? 'they were' : 'it was'} left out.` : ''].filter(Boolean).join(' ');
    const result = { in: true, look: !!extra || !/^ok\b/i.test(answer) || /⚠/.test(answer), to: o.to, tool: place.tool };
    done.set(key, { at: nowMs, said, result });
    return { ...result, line: `${quoted(o.save)}: ${said}${extra ? ` ${extra}` : ''}` };
  } catch (err) {
    return not(String(err?.message ?? err));
  }
}

/** What the Familiar reads after its saves. Only a plain "Saved." means there's nothing to look at. */
export function saveReport(results) {
  if (!results.length) return '';
  const missing = results.filter((r) => !r.in).length;
  const lead = !missing ? (results.some((r) => r.look) ? "It's all in, and there's something to look at." : 'Saved.')
    : missing === results.length ? (missing === 1 ? "That didn't go in." : 'None of it went in.')
    : `${missing} of ${results.length} didn't go in.`;
  return `${lead}\n${results.map((r) => `- ${r.line}`).join('\n')}`;
}
