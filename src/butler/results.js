// results.js — what the butler found, kept word for word (butler step 1).
//
// The butler is a small model, and a small model that retells what it read gets
// things wrong. So it never carries text itself. Every result of a lookup is cut
// into items here, each gets a mark like [r3], and the butler only names marks.
// What the Familiar gets back is cut out of the lookup's own result by position,
// so it's the original down to the character.
//
// Where items start and end comes from the lookup itself (the `_items` hook in
// its tool context), not from guessing at the rendered text: a memory with a
// numbered list inside would fool a pattern. A result without items is one item,
// or, when it's long (a web page), a run of pieces cut at paragraphs, so a page
// can come back as the two paragraphs that matter.
//
// Pure.

/** Longer than this and a result without items is cut into pieces. */
const ONE_PIECE_MAX = 2_000;
const PIECE_CHARS = 1_200;
/** How much of one item the butler itself reads. The original always goes along whole. */
export const VIEW_ITEM_CHARS = 4_000;
/** A short answer that brought no items ("nothing found", an error) goes into the trace as it is. */
const SAID_MAX = 300;
/** As many as a search usually brings, so nothing it found goes unmentioned. */
const HEADS_SHOWN = 10;
/**
 * Lookups that name an item for everything they find. Without one, their text is
 * "nothing found" or an error: the butler reads it, but there's nothing to bring.
 */
const LISTS = new Set([
  'recall', 'recall_timeframe', 'list_memories', 'search_conversation', 'search_sessions', 'list_tomes',
  'schedule_find', 'tracker_list', 'list_files', 'web_search', 'find_graph_node', 'find_graph_edges',
]);

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

/** A long text as consecutive pieces [{ start, end }], cut at a paragraph, a line, or a word. */
export function piecesOf(text, size = PIECE_CHARS) {
  const out = [];
  let at = 0;
  const skipSpace = () => { while (at < text.length && /\s/.test(text[at])) at++; };
  skipSpace();
  while (at < text.length) {
    let end = text.length;
    if (end - at > size * 1.5) {
      const window = text.slice(at, at + size);
      const min = size * 0.4;
      const cut = ['\n\n', '\n', ' '].map((sep) => window.lastIndexOf(sep)).find((i) => i >= min);
      end = at + (cut ?? size);
    }
    let stop = end;
    while (stop > at && /\s/.test(text[stop - 1])) stop--;
    out.push({ start: at, end: stop });
    at = end;
    skipSpace();
  }
  return out;
}

/** Where each item stands in the result, in order. An item that isn't in there is left out. */
export function placeItems(text, items) {
  const out = [];
  let from = 0;
  for (const it of Array.isArray(items) ? items : []) {
    const item = typeof it === 'string' ? { text: it } : it;
    const t = String(item?.text ?? '').trim();
    if (!t) continue;
    const start = text.indexOf(t, from);
    if (start < 0) continue;
    from = start + t.length;
    out.push({ start, end: from, key: item.key ?? null, more: item.more ?? null, head: item.head ?? null });
  }
  return out;
}

/** A lookup in a few words, for the trace: `recall "tea tin"`. */
export function describeCall(name, args = {}) {
  const given = Object.entries(args ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '');
  const val = (v) => (typeof v === 'string' ? `"${clip(oneLine(v), 120)}"` : clip(JSON.stringify(v), 80));
  const [first, ...rest] = given;
  if (!first) return name;
  const lead = typeof first[1] === 'string' && !/^(from|to)$/.test(first[0]) ? val(first[1]) : `${first[0]}: ${val(first[1])}`;
  return [`${name} ${lead}`, ...rest.map(([k, v]) => `${k}: ${val(v)}`)].join(', ');
}

/** Every mark named in hand_back's `bring`, whatever shape it came in ("r3", ["[r3]"], "r3-r7", 3). */
export function parseMarks(bring) {
  const out = [];
  for (const b of Array.isArray(bring) ? bring : [bring]) {
    if (typeof b === 'number') { out.push([b, b]); continue; }
    const s = String(b ?? '');
    if (/^\s*\[?\d+\]?\s*$/.test(s)) { const n = Number(s.replace(/\D/g, '')); out.push([n, n]); continue; }
    for (const m of s.matchAll(/r\s?(\d+)(?:\]?\s*(?:-|–|to|\.\.+)\s*\[?r?\s?(\d+))?/gi)) {
      const a = Number(m[1]), z = m[2] == null ? a : Number(m[2]);
      out.push([Math.min(a, z), Math.max(a, z)]);
    }
  }
  return out;
}

/** Marks as short text: r1-r3, r5. */
export function marksText(marks) {
  const runs = [];
  for (const { n } of marks) {
    if (runs.at(-1)?.[1] === n - 1) runs.at(-1)[1] = n;
    else runs.push([n, n]);
  }
  return runs.map(([a, z]) => (a === z ? `r${a}` : `r${a}-r${z}`)).join(', ');
}

/** The results of one order: marks on the way in, originals on the way out. */
export function createResults() {
  const calls = [];
  const marks = [];   // marks[0] is r1

  /** Take in one lookup's result. Returns what the butler reads: the same text with marks. */
  function add({ name, args, text, items = null }) {
    const full = String(text ?? '');
    let placed = placeItems(full, items);
    const listed = placed.length > 0;
    const empty = !listed && LISTS.has(name);
    const pieces = !listed && !empty && full.length > ONE_PIECE_MAX;
    if (!listed && !empty) placed = pieces ? piecesOf(full) : full.trim() ? [{ start: 0, end: full.length }] : [];
    // What the whole text is, when a search can have found the same thing (`of`).
    const of = (Array.isArray(items) ? items : []).find((it) => it?.of)?.of ?? null;
    const call = { name, args, text: full, listed, of, marks: [] };
    calls.push(call);
    let view = '', at = 0;
    for (const p of placed) {
      const mark = { ...p, n: marks.length + 1, i: call.marks.length, call };
      marks.push(mark);
      call.marks.push(mark);
      const body = full.slice(p.start, p.end);
      view += `${full.slice(at, p.start)}[r${mark.n}] ${body.length > VIEW_ITEM_CHARS
        ? `${body.slice(0, VIEW_ITEM_CHARS)}… (cut here; the mark brings all of it)` : body}`;
      at = p.end;
    }
    view += full.slice(at);
    if (pieces) view = `(One text in ${placed.length} pieces, in order: r${call.marks[0].n} to r${call.marks.at(-1).n}.)\n${view}`;
    return view;
  }

  /** The marks `bring` names → { picked, unknown }. */
  function pick(bring) {
    const picked = new Set(), unknown = [];
    for (const [a, z] of parseMarks(bring)) {
      if (!marks[a - 1]) { unknown.push(`r${a}`); continue; }
      for (let n = a; n <= Math.min(z, marks.length); n++) picked.add(marks[n - 1]);
    }
    return { picked: [...picked].sort((x, y) => x.n - y.n), unknown };
  }

  /**
   * The originals behind the picked marks, as text: grouped by lookup, neighbours
   * in one piece. An item its lookup had only shown the start of is fetched whole
   * with `complete(name, args)` → text.
   */
  async function originals(picked, complete) {
    const seen = new Set();
    const groups = [];
    let count = 0;
    for (const m of picked) {
      const own = m.call.text.slice(m.start, m.end);
      const id = m.key ?? own;
      if (seen.has(id) || (m.call.of && m.call.marks.length === 1 && seen.has(m.call.of))) continue;
      seen.add(id);
      count++;
      let text = own;
      if (m.more) {
        const whole = String(await complete(m.more.name, m.more.args) ?? '');
        text = whole.startsWith(m.more.starts) ? whole : `${own}\n(All of it didn't come through: ${clip(oneLine(whole), 200)})`;
      }
      let g = groups.at(-1);
      if (g?.call !== m.call) groups.push(g = { call: m.call, runs: [] });
      const last = g.runs.at(-1);
      if (last && !m.more && !last.more && last.i === m.i - 1) { last.i = m.i; last.end = m.end; }
      else g.runs.push({ i: m.i, start: m.start, end: m.end, more: !!m.more, text });
    }
    const text = groups.map(({ call, runs }) => `${describeCall(call.name, call.args)}, word for word:\n${
      runs.map((r) => (r.more ? r.text : call.text.slice(r.start, r.end))).join(call.listed ? '\n' : '\n[…]\n')}`).join('\n\n');
    return { text, count };
  }

  /** One line per lookup that ran: what was asked, and what came of it. */
  function trace(picked = [], from = 0) {
    const brought = new Set(picked.map((m) => m.call));
    return calls.slice(from).map((c) => {
      const said = oneLine(c.text);
      const what = c.listed ? `${c.marks.length} thing${c.marks.length === 1 ? '' : 's'}`
        : !brought.has(c) && said.length <= SAID_MAX ? `it said "${said}"`
        : `${c.text.length.toLocaleString('en-US')} characters`;
      return `${describeCall(c.name, c.args)}: ${what}`;
    });
  }

  /** The marks a search brought up that weren't picked, each thing once. */
  function notPicked(picked = [], from = 0) {
    const took = new Set(picked.flatMap((m) => [m.key ?? m.call.text.slice(m.start, m.end), m.call.of]));
    const left = [];
    for (const c of calls.slice(from)) {
      if (!c.listed) continue;
      for (const m of c.marks) {
        const id = m.key ?? c.text.slice(m.start, m.end);
        if (took.has(id)) continue;
        took.add(id);
        left.push(m);
      }
    }
    return left;
  }

  /** How the items that weren't brought start, so a wrong pick can be spotted. */
  function leftBehind(picked = [], from = 0) {
    const left = notPicked(picked, from);
    return {
      heads: left.slice(0, HEADS_SHOWN).map((m) => clip(oneLine(m.head ?? m.call.text.slice(m.start, m.end)).replace(/^- /, ''), 100)),
      more: Math.max(0, left.length - HEADS_SHOWN),
    };
  }

  return { add, pick, originals, trace, notPicked, leftBehind, calls, marks };
}
