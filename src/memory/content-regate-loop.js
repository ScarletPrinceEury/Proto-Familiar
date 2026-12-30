/**
 * Content-gating re-tag loop (ward-disclosure build spec, Phase B) — the driver.
 *
 * Thin wrapper around content-regate.js's pure runOneRetagTick: it wires the real
 * I/O (candidate query, village registry, the batched LLM judgment, the
 * updateMemoryById write) and paces itself on a slow interval.
 *
 * DEFAULT OFF. It re-tags my human's EXISTING private facts, so it stays dormant
 * until they enable "Review my private notes for content-sharing" in Settings —
 * and every fact it opens is written to the disclosure notice they read, and is
 * revertible. Hard off-switch: PROTO_FAMILIAR_CONTENT_REGATE_DISABLED=1. Mirrors
 * the tome-graduation loop shape. Never on the chat path.
 */

import { listContentGateCandidates, updateMemoryById, enrich } from '../../thalamus.js';
import { getRegistry } from '../village/village.js';
import { isCallActiveFromFile } from '../voice/call-engine.js';
import { readSettingsSync, connectionForFeature } from '../../cerebellum.js';
import { connectionReady } from '../../providers.js';
import { callProviderChat, familiarDeliberationMessages } from '../../llm-call.js';
import { resolveReasoningEffort } from '../../providers.js';
import { substituteMacros } from '../../macros.js';
import { runOneRetagTick, runOneRereadTick, batchAfter, FIRST_LINES_CHARS } from './content-regate.js';
import { createTickGuard } from '../util/tick-guard.js';

const DEFAULT_TICK_MS = 30 * 60_000;   // 30 min — draining a backlog wants no urgency
const CANDIDATE_LIMIT = 40;
const REREAD_LIMIT    = 1000;          // everything opened on its first lines, listed once
// One batched judgment (≤300s) + the re-tag writes.
const WATCHDOG_MS     = 30 * 60_000;

let _started  = false;
let _interval = null;
let _guard    = null;
let _misses   = 0;     // answers in a row I couldn't read

function hardDisabled() {
  return process.env.PROTO_FAMILIAR_CONTENT_REGATE_DISABLED === '1';
}

/** One tick, wired up. `over` lets a test bring its own Village and state files. */
export async function runContentRegateTick(opts = {}) {
  const r = await tick(opts);
  if (r.reason === 'no_answer') _misses += 1;
  else if (r.reason === 'reread' || r.reason === 'reviewed') _misses = 0;
  return r;
}

async function tick({ settings: s = readSettingsSync(), over = {} }) {
  if (hardDisabled() || s.contentRegateEnabled !== true) return { reason: 'disabled' };   // opt-in
  const conn = connectionForFeature(s, 'contentRegate');
  if (!connectionReady(conn)) return { reason: 'no_connection' };

  // Identity rides as a leading system message so the Familiar judges in its own
  // voice; degrades to none. Fetched once per tick.
  const { static: identity } = await enrich('', { staticOnly: true }).catch(() => ({ static: '' }));

  const io = {
    getRegistry:   () => getRegistry(),
    names:         { userName: s.userName, charName: s.charName },
    // Entity-as-subject: this reflection is the Familiar's OWN thinking, so it
    // rides as a system message beside identity, not a `user` turn handed TO
    // them; a bare user cue keeps providers that need a user turn happy. Macro
    // boundary #1 (a no-op here — the prompt authors "my human" literally — kept
    // for consistency with the rule).
    buildMessages: ({ prompt }) => familiarDeliberationMessages({
      identity,
      body: substituteMacros(prompt, s),
      cue: '(reviewing my private notes about my human)',
    }),
    // Reasoning model room (RULE A): callProviderChat gives a generous cap +
    // reasoning-content recovery. temperature low — this is careful judgment.
    callLLM: (messages) => callProviderChat({
      provider: conn.provider, apiKey: conn.apiKey, model: conn.model, baseUrl: conn.baseUrl,
      messages, temperature: 0.2, maxTokens: 8000, reasoningEffort: resolveReasoningEffort(conn), where: 'private-notes review',
    }),
    updateMemory: ({ id, audience, contentTag }) => updateMemoryById({
      id, ...(audience ? { audience } : {}), ...(contentTag ? { contentTag } : {}),
    }),
    ...batchAfter(_misses),
    ...over,
  };

  // What I opened on its first lines alone gets its second look before anything new.
  const again = await runOneRereadTick({ ...io, getOpened: () => listContentGateCandidates({ limit: REREAD_LIMIT, openedOver: FIRST_LINES_CHARS }) });
  if (again.reason !== 'done') {
    const line = `[regate] second look at ${again.looked}: ${again.closed} back to private, ${again.left ?? '?'} still to go`;
    if (again.reason === 'reread' && !again.errors.length) console.log(line);
    else console.warn(`${line} (${again.error ?? again.errors[0]?.error ?? again.reason})`);
    return again;
  }

  const summary = await runOneRetagTick({ ...io, getCandidates: ({ judged }) => listContentGateCandidates({ limit: CANDIDATE_LIMIT, exclude: judged }) });

  if (summary.error || summary.reason === 'no_answer' || summary.reason === 'village_unavailable') {
    console.warn(`[regate] nothing judged this time: ${summary.error ?? summary.reason}`);
  }
  if (summary.opened || summary.errors?.length) {
    console.log(`[regate] reviewed ${summary.reviewed}: opened ${summary.opened}, kept ${summary.kept}`
      + (summary.errors?.length ? `, errors ${summary.errors.length}` : ''));
  }
  return summary;
}

export function startContentRegateLoop({ tickMs = DEFAULT_TICK_MS, watchdogMs = WATCHDOG_MS } = {}) {
  if (_started) return { stop: stopContentRegateLoop };
  if (hardDisabled()) {
    console.log('[regate] content-gating re-tag hard-disabled via PROTO_FAMILIAR_CONTENT_REGATE_DISABLED=1');
    return { stop: () => {} };
  }
  _started = true;
  console.log('[regate] content-gating re-tag loop armed (opt-in; idles until "Review my private notes for content-sharing" is enabled in Settings)');
  _guard = createTickGuard({ name: 'content-regate', watchdogMs });
  _interval = setInterval(() => {
    // The guard never overlaps ticks, and releases one that hangs.
    _guard.run(async () => {
      if (await isCallActiveFromFile()) return;   // governor (§4.3): defer during a live call
      await runContentRegateTick().catch(err => console.warn('[regate] tick error:', err?.message ?? err));
    });
  }, tickMs);
  _interval.unref?.();
  return { stop: stopContentRegateLoop };
}

export async function stopContentRegateLoop() {
  if (_interval) { clearInterval(_interval); _interval = null; }
  if (_guard) await _guard.settle();
  _started = false;
}
