/**
 * stream-usage.js: token counts for streamed replies (0.14.177). NanoGPT only
 * reports them on a stream when the request asks, so streamed turns had no
 * counts at all, and nobody could see whether the cache was hit.
 */

// Only providers whose documentation says so: an endpoint that doesn't know the
// field may refuse the whole request.
const ASKS_FOR_USAGE = new Set(['nanogpt']);

/** The extra request field for a streamed request to this provider ({} when none is needed). */
export function streamUsageField(provider) {
  return ASKS_FOR_USAGE.has(provider) ? { stream_options: { include_usage: true } } : {};
}

/** True for the extra event that carries only token counts. It isn't part of the
 *  reply, and some chat apps trip over its empty `choices`. */
export function isUsageOnlyEvent(evt) {
  return !!evt?.usage && Array.isArray(evt.choices) && evt.choices.length === 0;
}
