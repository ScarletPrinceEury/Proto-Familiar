/**
 * A reminder's message and the time it goes out (0.14.164).
 *
 * Re-timing a reminder moved when it fired but left its message as written,
 * so a message that named the hour told my human the wrong time ("11:45" at
 * 9:30). Two pieces, both code (the exact-values rule):
 *   - fillReminderTime: "{time}" in a message is replaced with the reminder's
 *     own fire time (HH:MM) when it goes out, so the hour in the text is never
 *     one I typed;
 *   - staleTimeIn: after a re-time, the old clock time if the message still
 *     names it, so schedule_edit can say so.
 * Pure.
 */

const hhmm = (iso) => {
  const m = /T(\d{2}):(\d{2})/.exec(String(iso ?? ''));
  return m ? `${m[1]}:${m[2]}` : null;
};

/** Replace every "{time}" with the fire time's HH:MM. Unknown time: left as is. */
export function fillReminderTime(message, whenIso) {
  const text = String(message ?? '');
  const t = hhmm(whenIso);
  return t ? text.replace(/\{time\}/gi, t) : text;
}

/**
 * The old HH:MM when the message still names it after a move to a different
 * time ("11:45", "11.45" or "11h45"), else null.
 */
export function staleTimeIn(message, oldWhenIso, newWhenIso) {
  const oldT = hhmm(oldWhenIso);
  const newT = hhmm(newWhenIso);
  if (!oldT || oldT === newT) return null;
  const [h, m] = oldT.split(':');
  const hour = String(Number(h));   // "09" is also written "9"
  const re = new RegExp(`(^|[^\\d])(0?${hour})[:.h]${m}(?!\\d)`);
  return re.test(String(message ?? '')) ? oldT : null;
}
