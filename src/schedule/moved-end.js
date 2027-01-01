// moved-end.js — when something with an end moves, its end moves along (0.14.198).
// Stored times are local with no offset, so the length is counted on the clock face.

const LOCAL = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/;
const ms = (s) => (LOCAL.test(String(s ?? '')) ? Date.parse(`${s}Z`) : NaN);

/** The end that keeps the item as long as it was, or null when there's none to keep. */
export function sameLengthEnd(node, newWhen) {
  const length = ms(node?.end) - ms(node?.when), start = ms(newWhen);
  return length > 0 && Number.isFinite(start) ? new Date(start + length).toISOString().slice(0, 19) : null;
}
