/**
 * The pondering thread a tell came from, as an intention ref (0.14.164): the
 * topic I was thinking about, normalised. A new tell on the same thread joins
 * the one already waiting (pondering.js), and a batch drop can name a thread
 * (batch-delete.js). Pure.
 */
export const THREAD_REF = 'thread:';

export function threadRefFor(about) {
  const key = String(about ?? '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120);
  return key ? `${THREAD_REF}${key}` : null;
}
