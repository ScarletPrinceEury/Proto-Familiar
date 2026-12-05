/**
 * mood-tag.js — the [mood:name] tag the Familiar can put on a reply
 * (docs/avatar-build-spec.md §2). Pure text handling, no state.
 *
 * The tag is how the Familiar changes its face while it speaks, at no extra
 * request. It must never reach a person, a platform, a store or TTS, the same
 * as an LLM timestamp: takeMoodTag removes it from a finished text, and
 * createMoodStreamGuard keeps it off a live stream. A tag inside a code span or
 * a fenced block is text the Familiar is showing, so it stays.
 *
 * Only the syntax is checked here. Whether a name is a face some avatar app can
 * show is avatar-state.js's job; an unknown name is still stripped.
 */

// Name: starts with a letter or digit, then letters, digits, spaces, _ or -,
// up to 40 characters. `[mood:]`, `[mood: ]` and `[moody]` don't match.
const TAG_SRC = String.raw`\[mood:[ \t]*([A-Za-z0-9][A-Za-z0-9 _-]{0,39}?)[ \t]*\]`;
const TAG_RE = new RegExp(TAG_SRC, 'i');
// A tail that could still grow into a tag (held back on a live stream).
const PREFIX_RE = /^\[(?:m(?:o(?:o(?:d(?::[ \t]*(?:[A-Za-z0-9][A-Za-z0-9 _-]{0,39})?[ \t]*)?)?)?)?)?$/i;

/** "Sparkly Eyed" → "sparkly-eyed". Mood names and labels compare in this form. */
export function normalizeMoodName(raw) {
  return String(raw ?? '').trim().toLowerCase()
    .replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

const inRanges = (ranges, i) => ranges.some(([a, b]) => i >= a && i < b);

/** [start, end) ranges of fenced blocks and closed inline code spans. */
function codeRanges(text) {
  const ranges = [];
  let pos = 0, fence = null, fenceStart = 0;
  for (const line of text.split('\n')) {
    const m = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !line.slice(m[0].length).trim()) {
        ranges.push([fenceStart, pos + line.length]);
        fence = null;
      }
    } else if (m) {
      fence = m[1];
      fenceStart = pos;
    }
    pos += line.length + 1;
  }
  if (fence) ranges.push([fenceStart, text.length]);
  const inline = /(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)/g;
  let m;
  while ((m = inline.exec(text))) {
    if (!inRanges(ranges, m.index)) ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

/**
 * Is the END of this text inside code? For a live stream, where the closing
 * fence or backtick hasn't arrived yet: an unclosed fence, or an odd number of
 * backticks on the last line, counts as code.
 */
function endsInCode(text) {
  let fence = null;
  const lines = text.split('\n');
  for (const line of lines) {
    const m = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
    } else if (m) {
      fence = m[1];
    }
  }
  if (fence) return true;
  const last = lines[lines.length - 1];
  return ((last.match(/`/g) || []).length % 2) === 1;
}

/**
 * Remove every mood tag outside code from a finished text.
 * - A tag alone on its line takes the line with it.
 * - A tag at the start of a line takes the spaces after it.
 * - A tag mid-line or at the end takes the spaces before it.
 * @returns {{ text: string, mood: string|null }}  mood = the last tag's name, normalized
 */
export function takeMoodTag(text) {
  if (typeof text !== 'string' || !/\[mood:/i.test(text)) return { text, mood: null };
  const code = codeRanges(text);
  const re = new RegExp(TAG_SRC, 'gi');
  let out = '', last = 0, mood = null, m;
  while ((m = re.exec(text))) {
    if (inRanges(code, m.index)) continue;
    mood = normalizeMoodName(m[1]);
    let start = m.index;
    let end = m.index + m[0].length;
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const nl = text.indexOf('\n', end);
    const lineEnd = nl < 0 ? text.length : nl;
    const before = text.slice(lineStart, start);
    const after = text.slice(end, lineEnd);
    if (!before.trim() && !after.trim()) {
      start = lineStart;
      end = nl < 0 ? lineEnd : nl + 1;
      if (nl < 0 && start > 0) start -= 1;         // last line: drop the newline before it
    } else if (!before.trim()) {
      end += after.match(/^[ \t]*/)[0].length;
    } else {
      start -= before.match(/[ \t]*$/)[0].length;
      if (!after.trim()) end = lineEnd;
    }
    if (start < last) start = last;
    out += text.slice(last, start);
    last = end;
    if (re.lastIndex < end) re.lastIndex = end;
  }
  if (mood === null) return { text, mood: null };
  out += text.slice(last);
  return { text: out, mood };
}

/**
 * Keeps mood tags off a live stream. push(delta) returns the text that is safe
 * to show now; a tail that could still become a tag waits for the next delta.
 * A finished tag outside code is dropped and reported through onTag(name). A
 * tag at the very start takes the whitespace after it, and one mid-line
 * doesn't leave a double space. end() returns whatever was still waiting.
 */
export function createMoodStreamGuard({ onTag = () => {} } = {}) {
  let released = '';            // everything let through (for the code check)
  let pending = '';
  let shownText = false;        // anything but whitespace shown yet
  let eatSpace = false;         // drop the next released text's leading spaces

  const release = (s) => {
    if (!s) return '';
    if (eatSpace) {
      s = shownText ? s.replace(/^[ \t]+/, '') : s.replace(/^\s+/, '');
      if (!s) return '';
      eatSpace = false;
    }
    if (/\S/.test(s)) shownText = true;
    released += s;
    return s;
  };

  function drain(final) {
    let out = '';
    for (;;) {
      const m = TAG_RE.exec(pending);
      if (m) {
        const head = pending.slice(0, m.index);
        if (endsInCode(released + head)) {
          out += release(pending.slice(0, m.index + m[0].length));
        } else {
          out += release(head);
          try { onTag(normalizeMoodName(m[1])); } catch { /* the face is never worth a broken reply */ }
          eatSpace = !shownText || /[ \t]$/.test(released);
        }
        pending = pending.slice(m.index + m[0].length);
        continue;
      }
      if (!final) {
        const lb = pending.lastIndexOf('[');
        if (lb >= 0 && PREFIX_RE.test(pending.slice(lb))) {
          out += release(pending.slice(0, lb));
          pending = pending.slice(lb);
          return out;
        }
      }
      out += release(pending);
      pending = '';
      return out;
    }
  }

  return {
    push(delta) { pending += String(delta ?? ''); return drain(false); },
    end() { return drain(true); },
  };
}

// ── The [name] shorthand ─────────────────────────────────────────────
// I often open a reply with [mad] or [hearts] instead of [mood:mad]; on
// 2026-12-05 six replies did, and each one posted the bracket as text and
// changed nothing. So a reply that OPENS with one or more [name] tags, where
// every name is a mood the face actually has, counts as a mood tag. Only at the
// very start and only for known names, so ordinary brackets stay text.

const SHORTHAND_RE = /^\s*\[([A-Za-z0-9][A-Za-z0-9 _-]{0,39}?)\]/;

/** Known mood names (and labels), normalised, as a Set. */
function knownSet(known) {
  return new Set((Array.isArray(known) ? known : []).map(normalizeMoodName).filter(Boolean));
}

/**
 * Take a leading run of [name] tags off a reply. `known` lists the moods (names
 * and labels) the face has. Returns { text, mood }: the reply without the tags
 * and the whitespace after them, and the last tag's name (null when the reply
 * doesn't open with a known one). Pure.
 */
export function takeLeadingMoodShorthand(text, known = []) {
  const names = knownSet(known);
  if (typeof text !== 'string' || !names.size) return { text, mood: null };
  let rest = text, mood = null, m;
  while ((m = SHORTHAND_RE.exec(rest))) {
    const name = normalizeMoodName(m[1]);
    if (!names.has(name)) break;
    mood = name;
    rest = rest.slice(m[0].length);
  }
  if (!mood) return { text, mood: null };
  return { text: rest.replace(/^\s+/, ''), mood };
}

/**
 * The shorthand on a live stream: holds the very start of a reply while it
 * could still be a run of [name] tags, drops the known ones (reporting each
 * through onTag), and lets everything through untouched from the first thing
 * that isn't one.
 */
export function createMoodShorthandGuard({ known = [], onTag = () => {} } = {}) {
  const names = knownSet(known);
  let pending = '';
  let done = names.size === 0;
  let took = false;
  const finish = () => {
    done = true;
    const out = took ? pending.replace(/^\s+/, '') : pending;
    pending = '';
    return out;
  };
  function drain(final) {
    if (done) { const out = pending; pending = ''; return out; }
    for (;;) {
      const m = SHORTHAND_RE.exec(pending);
      if (m) {
        const name = normalizeMoodName(m[1]);
        if (!names.has(name)) return finish();
        try { onTag(name); } catch { /* the face is never worth a broken reply */ }
        took = true;
        pending = pending.slice(m[0].length);
        continue;
      }
      // Still possibly the start of a tag: only whitespace, or "[" and a name so far.
      if (!final && (/^\s*$/.test(pending) || /^\s*\[[A-Za-z0-9 _-]{0,40}$/.test(pending))) return '';
      return finish();
    }
  }
  return {
    push(delta) { pending += String(delta ?? ''); return drain(false); },
    end() { return drain(true); },
  };
}

/**
 * Several stream guards in a row (DSML first, then the mood tag): each one's
 * output is the next one's input, and end() flushes them in order.
 */
export function chainStreamGuards(...guards) {
  return {
    push(delta) { return guards.reduce((text, g) => g.push(text), delta); },
    end() {
      let carry = '';
      for (let i = 0; i < guards.length; i++) {
        const fromHere = (carry ? guards[i].push(carry) : '') + guards[i].end();
        carry = fromHere;
      }
      return carry;
    },
  };
}
