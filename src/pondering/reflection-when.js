/**
 * reflection-when.js — what I need to give something a time while reflecting:
 * today's date, the times of day that exist, and what already comes round.
 * Rounds come whole, so I can tell what I already have (ward decision).
 * Without it I had to guess at names, and a round tied to a guess never came up.
 */
const clock = (ts) => /(?:^|[T ])(\d{2}:\d{2})/.exec(String(ts ?? ''))?.[1] ?? '?';
const nextDay = (iso) => { const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
const weekday = (iso) => new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });

/** `now` is my human's local time. phases/rounds null = couldn't be read. Pure. */
export function reflectionWhenSection({ now, phases = null, rounds = null } = {}) {
  if (typeof now !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(now)) return '';
  const list = (Array.isArray(phases) ? phases : []).filter((p) => String(p?.label ?? '').trim())
    .sort((a, b) => clock(a.when).localeCompare(clock(b.when)));
  // The example is an ordinary daytime one where there is one.
  const example = list.find((p) => clock(p.when) >= '05:00' && clock(p.when) < '24') ?? list[0];
  const mine = (Array.isArray(rounds) ? rounds : []).filter((r) => r?.trigger?.kind === 'phase');
  const out = [`If it needs a time: it's ${weekday(now)} ${now.slice(0, 10)}, ${now.slice(11, 16)}.`];
  if (list.length) {
    out.push('', 'The times of day we\'ve got:', ...list.map((p) => `- ${p.label.trim()} (${clock(p.when)}–${clock(p.end)})`));
  }
  if (mine.length) {
    out.push('', 'What already comes round:', ...mine.map((r) => `- ${r.trigger.phase}${r.trigger.recurring ? '' : ' (once)'}: ${String(r.what ?? '').replace(/\s+/g, ' ').trim()}`));
  }
  out.push('', list.length
    ? `To hang it on one of those, I copy the name just like it's written up there: { "kind": "phase", "phase": ${JSON.stringify(example.label.trim())}, "recurring": true }. That's every day. With false it's only the next one.`
    : 'I can\'t see our times of day right now, so I\'d go with a day and time.');
  out.push(`If it's for one day, I write down the day and the time. Tomorrow at nine looks like this: { "kind": "at", "at": "${nextDay(now)}T09:00:00" }.`);
  out.push('And if it doesn\'t need a time, that\'s fine too: { "kind": "none" }.');
  return out.join('\n');
}
