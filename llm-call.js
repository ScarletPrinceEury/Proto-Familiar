/**
 * llm-call.js — one chat-completion call for the autonomous background loops.
 *
 * pondering / reach-out / memorization / tome-graduation each carried their own
 * byte-identical `defaultCallLLM` (differing only in temperature + max_tokens).
 * That duplication meant one shared bug: none handled THINKING models. On a
 * reasoning model (common via NanoGPT — GLM/DeepSeek think by default), the
 * chain-of-thought is billed against `max_tokens`, so a small cap (600–1200)
 * gets spent reasoning and the response comes back with an EMPTY
 * `message.content` — surfacing as the "Provider returned empty content" the
 * loops kept logging. This one helper fixes it in a single place:
 *
 *   - a generous default cap (a cap is free for non-thinking models — they stop
 *     when done — and gives a thinking model room to finish),
 *   - a fall back to `reasoning_content` / `reasoning` when `content` is empty
 *     (some proxies leave the answer only there), so a JSON-emitting caller can
 *     still find its object,
 *   - an error that names `finish_reason` so a genuine empty is DIAGNOSABLE
 *     ("finish_reason=length" = raise the cap) instead of a bare mystery,
 *   - a wall-clock deadline on the whole round-trip (see PROVIDER_CALL_TIMEOUT_MS).
 *
 * The safety-critical triage deliberation (cerebellum `decideTriageViaLLM`)
 * also routes through here since the ward-signed 0.8.82 fix; anything that
 * changes how it behaves on a failure needs the ward's sign-off.
 */

import { resolveProviderUrl, authHeader } from './providers.js';
import { isModelGoneError, noteModelGone } from './src/util/models-gone.js';
import { startModelCall } from './src/diagnostics/model-log.js';

const DEFAULT_MAX_TOKENS = 4000;

// ── Deadlines ─────────────────────────────────────────────────────
// A provider can send response headers and then hold the socket open with
// keep-alive bytes and no answer. Node's fetch (undici) only has IDLE timeouts
// (300s for headers / between body chunks), and a trickle resets them forever,
// so an unbounded call never settles. Every background loop guards its tick
// with an in-flight flag that clears only when the tick settles — one such call
// used to wedge the loop for good. So every call here is bounded by default.
//
// 300s because undici's own headersTimeout already kills any non-trickling
// non-stream call at 300s: this bound never cuts an answer that would have
// arrived today, only a socket that was never going to deliver. Interactive
// surfaces pass something tighter (the Discord turn path uses 180s).
// PROTO_FAMILIAR_LLM_CALL_TIMEOUT_MS overrides the default (e.g. a very slow
// self-hosted model that trickles while it generates).
export const PROVIDER_CALL_TIMEOUT_MS = 300_000;

/** The default per-call bound, honouring the env override — the one value every
 *  non-streaming provider request uses unless it has a reason to differ. */
export function providerCallTimeoutMs() {
  const env = Number(process.env.PROTO_FAMILIAR_LLM_CALL_TIMEOUT_MS);
  return Number.isFinite(env) && env > 0 ? env : PROVIDER_CALL_TIMEOUT_MS;
}

/** True for a deadline expiry — AbortSignal.timeout() rejects with a
 *  DOMException named 'TimeoutError', and the errors below keep that name. */
export function isTimeoutError(err) {
  return err?.name === 'TimeoutError';
}

// A provider saying the account's allowance is used up (a weekly or 5-hour
// limit, no balance, paid usage switched off). Asking the same connection
// again soon can't work. Matched on the provider's own words, taken from real
// failures: "Weekly/Monthly Limit Exhausted", "Weekly included input token
// limit exceeded", "Usage limit reached for 5 hour", "Provider selection is
// pay-as-you-go, and paid API usage is disabled". A plain "Rate limit reached
// for requests" or "temporarily overloaded" is NOT one: those pass.
const USAGE_LIMIT_RE = /\b402\b|quota|insufficient|\bbalance\b|billing|payment required|\bcredits?\b|out of (credits|tokens)|usage limit|limit (exhausted|exceeded)|pay-as-you-go/i;

export function isUsageLimitError(err) {
  if (err?.status === 402) return true;
  return USAGE_LIMIT_RE.test(String(err?.message ?? err ?? ''));
}

/** The HTTP status a provider error carries: `err.status`, or the "returned
 *  NNN" every provider-call error message here is built with. null when none. */
export function providerErrorStatus(err) {
  if (Number.isFinite(err?.status)) return err.status;
  const m = String(err?.message ?? '').match(/returned (\d{3})\b/);
  return m ? Number(m[1]) : null;
}

/**
 * The signal one fetch should carry: a fresh `timeoutMs` deadline, combined with
 * the caller's own `signal` (an outer turn deadline, a client disconnect) when
 * there is one. `timeoutMs` 0/absent means no deadline of our own — only the
 * caller's signal, or undefined (unbounded) when there is none. Call it once per
 * fetch: a retry needs a fresh deadline.
 */
export function deadlineSignal({ signal, timeoutMs } = {}) {
  const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!bounded) return signal ?? undefined;
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([deadline, signal]) : deadline;
}

/**
 * Pull the assistant text out of a completion's `message`, tolerating thinking
 * models: the answer is normally in `content`, but some OpenAI-compatible
 * proxies leave `content` empty and put everything (including the JSON a caller
 * wants) in `reasoning_content` / `reasoning` — fall back to those. Returns ''
 * when there's genuinely nothing. Exported so callers with their own response
 * handling (e.g. memorization, which also reads finish_reason) share the rule.
 */
export function extractContent(message = {}) {
  const content = message?.content ?? '';
  if (content) return content;
  return reasoningOf(message);
}

/**
 * A completion message's chain of thought, whichever field the provider puts
 * it in: z.ai and DeepSeek's own API use `reasoning_content`, NanoGPT uses
 * `reasoning` (probed 2026-10-30). '' when there is none.
 */
export function reasoningOf(message = {}) {
  return message?.reasoning_content || message?.reasoning || '';
}

/**
 * The assistant message for a tool round, as it goes back to the model on the
 * next round. A thinking model's reasoning rides along as `reasoning_content`:
 * DeepSeek's docs require it on every later request that carries tools (its own
 * API returns 400 without it), and NanoGPT and z.ai both take it into the
 * context under that name (probed: `reasoning` is ignored). Dropping it left the
 * model reading its own tool calls without the thinking behind them, so it
 * would plan, read, then stop with the plan written out and nothing saved.
 * Only reasoning the provider actually sent is passed back, so a provider that
 * sends none gets the same message shape as before.
 */
export function assistantToolTurn({ content = null, toolCalls, reasoning = '' } = {}) {
  return {
    role: 'assistant',
    content: content || null,
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
  };
}

/**
 * The reply for an INTERACTIVE chat turn, unlike extractContent's blanket
 * reasoning fallback. A reasoning model whose budget ran out mid-thought
 * (finish_reason === 'length', empty content) has produced NO answer — only
 * chain-of-thought parked in reasoning_content. Surfacing that raw CoT as the
 * reply is the GLM-5.3 "thinking dump" bug. So:
 *   - real content wins,
 *   - empty + finish_reason 'length' → '' (budget exhausted: the caller treats
 *     it as no-reply — an honest note or a closing round, never a CoT dump),
 *   - empty otherwise → the reasoning fallback (a proxy that legitimately parks
 *     a *finished* answer in reasoning_content, the case extractContent serves).
 * Pass the whole `choice` so finish_reason is in scope.
 */
export function extractTurnReply(choice = {}) {
  const message = choice?.message ?? {};
  const content = message?.content ?? '';
  if (content && content.trim()) return content;
  if (choice?.finish_reason === 'length') return '';
  return reasoningOf(message);
}

/**
 * Normalise a completion's `message` in place so `content` carries the answer a
 * non-stream caller reads. A thinking model leaves `content` empty with the
 * answer in `reasoning_content`; without this, a raw passthrough hands the
 * caller an empty string and the reply silently vanishes (RULE A — the voice
 * turn, guide-chat, the handoff summariser all read `.content`). A response
 * carrying `tool_calls` is left untouched: empty content beside a tool call is
 * legitimate, and reasoning is not an answer there. Returns the same message.
 */
export function foldReasoningIntoContent(message) {
  if (!message || message.content || message.tool_calls?.length) return message;
  const recovered = extractContent(message);
  if (recovered) message.content = recovered;
  return message;
}

/**
 * Arrange a first-person deliberation prompt as the Familiar's OWN framing, not
 * as something said TO them. The entity-as-subject fix: a prompt written from
 * the Familiar's point of view ("I'm {{char}}. Nobody's talking to me…") used to
 * ride as a `user` turn, which frames the entity as being addressed or
 * instructed rather than thinking. So the Familiar's words go in SYSTEM
 * message(s) — beside their identity — and the `user` slot carries only a bare,
 * non-speaking cue, present solely because several providers refuse a completion
 * with no user turn at all. `identity` is optional (some prompts embed it in
 * `body`); `cue` defaults to a quiet placeholder. Pure + exported so the role
 * decision is testable. Mirrors the shape of `noticing.js`'s own
 * `noticingMessages` — kept separate there on purpose, because that safety
 * module is deliberately import-free; the two are pinned identical by test.
 */
export function familiarDeliberationMessages({ identity = '', body = '', cue = '(a quiet moment)' } = {}) {
  return [
    ...(identity ? [{ role: 'system', content: identity }] : []),
    { role: 'system', content: body },
    { role: 'user', content: cue },
  ];
}

/**
 * Call the provider's chat-completions endpoint and return the assistant text.
 * Throws on a transport/HTTP/parse error or a genuinely empty completion (with
 * a diagnostic message). `fetchFn` is injectable for tests.
 *
 * Bounded by default: `timeoutMs` (default PROVIDER_CALL_TIMEOUT_MS, 0 = no
 * deadline of its own) covers headers AND body; `signal` is the caller's own
 * abort. On our deadline it throws an error named 'TimeoutError' that says which
 * provider/model and how long; on the caller's abort it rethrows the caller's
 * reason untouched.
 */
export async function callProviderChat({
  provider, apiKey, model, prompt, messages,
  baseUrl = null,
  maxTokens = DEFAULT_MAX_TOKENS, temperature = 0.7, fetchFn = fetch,
  reasoningEffort = null,
  timeoutMs = null, signal = null,
  where = 'background',   // who is asking, for the request log only (model-log.js); never sent
}) {
  const url = resolveProviderUrl({ provider, baseUrl });
  if (!url) throw new Error(`Unknown provider: ${provider}`);

  const msgs = Array.isArray(messages) ? messages : [{ role: 'user', content: prompt }];
  // null/undefined → the default bound; only an explicit 0 opts out.
  const fetchSignal = deadlineSignal({ signal, timeoutMs: timeoutMs ?? providerCallTimeoutMs() });
  const t0 = Date.now();
  const logged = startModelCall({ where, provider, model: String(model ?? '').trim(), messages: msgs });
  let resp, text;
  try {
    resp = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        // Omitted for a keyless local/custom endpoint (a Bearer with an empty
        // key 400s on some servers); required cloud providers always carry one.
        ...authHeader(apiKey),
      },
      body: JSON.stringify({
        model:       String(model ?? '').trim(),
        messages:    msgs,
        stream:      false,
        temperature,
        max_tokens:  maxTokens,
        // Opt-in only: callers that want it pass a resolved value. The ward-signed
        // triage call does NOT pass it, so its request stays byte-identical.
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      }),
      ...(fetchSignal ? { signal: fetchSignal } : {}),
    });
    // The body read is under the same signal — a trickle after the headers is
    // exactly the case the deadline exists for.
    text = await resp.text();
    logged.done({ resp, text });
  } catch (err) {
    logged.done({ resp, error: err });
    if (isTimeoutError(err) && !signal?.aborted) {
      const e = new Error(`Provider ${provider} (${String(model ?? '').trim()}) gave no complete answer within ${((Date.now() - t0) / 1000).toFixed(1)}s — stopped waiting`, { cause: err });
      e.name = 'TimeoutError';
      throw e;
    }
    throw err;
  }
  if (!resp.ok) {
    const err = Object.assign(new Error(`Provider ${provider} returned ${resp.status}: ${text.slice(0, 200)}`), { status: resp.status });
    // A retired model is recorded once (and my human told), so the next pick
    // of a feature's own connection passes over it (models-gone.js, 0.14.164).
    if (isModelGoneError(err)) noteModelGone({ provider, model, error: err.message, where: 'a background task' }).catch(() => {});
    throw err;
  }
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('Provider returned non-JSON response.'); }
  if (data.error) throw new Error(typeof data.error === 'string' ? data.error : (data.error.message ?? 'Provider error'));

  const content = extractContent(data.choices?.[0]?.message ?? {});
  if (!content) {
    const fr = data.choices?.[0]?.finish_reason;
    const hint = fr === 'length'
      ? ' — the response hit the token cap (a thinking model likely spent the budget reasoning; raise max_tokens)'
      : '';
    throw new Error(`Provider returned empty content (finish_reason=${fr ?? 'unknown'})${hint}.`);
  }
  return content;
}
