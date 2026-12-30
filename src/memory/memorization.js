/**
 * Session memorization queue.
 *
 * Persists pending memorization jobs to disk so they survive tab close,
 * 3-hour idle rollover, and server restart. A single in-process worker
 * drains the queue with exponential backoff retry.
 *
 * Job lifecycle: pending -> processing -> done | failed
 *   - "failed" jobs with attempts < MAX_ATTEMPTS are retried after a backoff.
 *   - Terminal "done" / "failed" jobs stay in the queue until acknowledged
 *     by the client (so the UI can toast outcomes), then are pruned.
 *
 * NOTE: jobs include the user's apiKey on disk. Matches existing posture
 * (logs/, tomes/ also unauthenticated and local). Queue file is gitignored.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { mkdirSync, promises as fsp } from 'fs';
import { isCallActiveFromFile } from '../voice/call-engine.js';
import { randomUUID } from 'crypto';
import { resolveProviderUrl, authHeader, providerRequiresKey, resolveReasoningEffort } from '../../providers.js';
import { extractContent } from '../../llm-call.js';
import { memoryCaller } from './memory-connection.js';

import { REPO_ROOT } from '../../repo-root.js';
import { slugifyLabel, meaningSlugId } from '../../slug-ids.js';
// The `name`-field machinery now lives in the shared module so every user-role
// surface uses one implementation (not a memorization-local copy). Re-exported
// below for back-compat with callers/tests that import it from here.
import {
  speakerNameField, nameFieldEnabledFor, recordNameFieldResult,
  _resetNameFieldCache, withNameFieldFallback,
} from '../../name-field.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOMES_DIR  = path.join(REPO_ROOT, 'tomes');
const QUEUE_FILE = path.join(TOMES_DIR, '.memorization-queue.json');

// Local file tracking consent-pending memory IDs so thalamus.js can inject
// the ask block without an extra MCP round-trip on every turn.
export const CONSENT_PENDING_FILE = path.join(TOMES_DIR, '.consent-pending.json');

// remember taxonomy — must match village.js REMEMBER_CATEGORIES
const REMEMBER_CATS = ['basics', 'emotional_content', 'health_info', 'relationships', 'whereabouts', 'views'];

// Resolve the remember gate for a single category against a remember map.
// Shared default (matches village.js + build-spec §7): when the map is absent
// or leaves a category unset, basics is stored freely and everything sensitive
// defaults to 'ask' — surfaced for confirmation, never silently dropped.
export function gateForCategory(category, remMap) {
  if (!remMap) return category === 'basics' ? 'true' : 'ask';
  const v = remMap[category];
  if (v === false) return 'false';
  if (v === 'ask') return 'ask';
  if (v === true)  return 'true';
  return category === 'basics' ? 'true' : 'ask';
}

// Is a ward standing-consent window open for this category right now? The map
// is Phylactery's active-only projection (expired windows already filtered), but
// we re-check `until` against the current instant so a window that lapsed
// between the fetch and here can't auto-confirm. Epoch-ms throughout — no
// timezone math (the expiry is an absolute instant produced by code).
export function wardStandingActive(wardStanding, category, nowMs = Date.now()) {
  const entry = wardStanding?.[category];
  const until = entry?.until;
  return typeof until === 'number' && until > nowMs;
}

// Resolve the effective gate for a fact. Consent is source-aware: WHO the fact
// is about and WHETHER my human told me directly both matter, not the category
// alone. The shape my human asked for:
//
//   • A fact about a registered villager (subjectVillagers non-empty) → their
//     own remember map gates it; a third person's private life is asked for
//     regardless of channel. Most restrictive villager wins (false > ask > true).
//   • A fact about a NAMED-but-unregistered third party (hasNamedSubjects) →
//     their private life is asked for too; direct-channel implied consent never
//     sweeps a stranger's sensitive info in.
//   • A fact about my human themselves (no named subjects), told to me DIRECTLY
//     (a DM or the web chat — direct=true) → implied consent: they told me on
//     purpose, so I keep it without asking. This is the default; an EXPLICIT
//     ward setting still wins (an explicit 'ask' still asks, 'false' never
//     stores) — implied consent only fills the UNSET default.
//   • The same fact heard INDIRECTLY (a group room — direct=false) → asked for,
//     as before. Standing consent still relaxes an 'ask' to auto-confirm.
export function resolveRememberGate(category, subjectVillagers, wardRemember, wardStanding = null, opts = {}) {
  const { direct = false, hasNamedSubjects = false, fictional = false, aboutMe = false } = opts;
  // My own view, about no one else: nobody's consent to ask for.
  if (aboutMe && !hasNamedSubjects && !(subjectVillagers && subjectVillagers.length)) return 'true';
  // A fictional character — the canon of a show, game, book or film — has no
  // real-world privacy to protect, so a fact about them is kept freely, no ask,
  // whatever the channel. (Ward's call: don't forget who Sailor Moon canonically
  // dates just because Usagi can't opt into being remembered.) This sits ABOVE
  // the third-party checks on purpose; it never applies to a real person, which
  // the extractor is told plainly.
  if (fictional) return 'true';
  if (subjectVillagers && subjectVillagers.length > 0) {
    let gate = 'true';
    for (const v of subjectVillagers) {
      const vGate = gateForCategory(category, v.remember);
      if (vGate === 'false') return 'false';
      // Standing mutual consent (my human AND this person both agreed) clears the
      // per-fact `ask` for them — but never overrides an explicit `false` above.
      if (vGate === 'ask' && !standingConsentActive(v)) gate = 'ask';
    }
    return gate;
  }
  // No registered villager subject.
  const explicit = !!wardRemember && Object.prototype.hasOwnProperty.call(wardRemember, category);
  const gate = gateForCategory(category, wardRemember);
  if (gate === 'false') return 'false';   // explicit 'never store' always wins
  if (gate === 'true')  return 'true';
  // gate === 'ask' from here.
  // A named-but-unregistered third party's private life: always ask. Never let
  // direct-channel implied consent or the ward's own standing window store a
  // stranger's sensitive fact without review.
  if (hasNamedSubjects) return 'ask';
  // About my human (or me) themselves. Told directly → implied consent, but only
  // over the DEFAULT ask — an explicit ward 'ask' still asks.
  if (direct && !explicit) return 'true';
  // Standing consent only ever RELAXES an 'ask' to auto-confirm.
  if (wardStandingActive(wardStanding, category)) return 'true';
  return 'ask';
}

mkdirSync(TOMES_DIR, { recursive: true });

const MAX_ATTEMPTS    = 5;
const BACKOFF_MS      = [5_000, 30_000, 120_000, 600_000, 1_800_000]; // 5s, 30s, 2m, 10m, 30m
const TICK_MS         = 5_000;
const ACK_TTL_MS      = 24 * 60 * 60 * 1000; // prune acknowledged terminal jobs after a day
// A hung extraction fetch must not wedge the single-slot worker forever (the
// live incident: one job claimed 21:31 never returned; nothing ran after). With
// a timeout the call fails, the job takes its backoff, and the worker rotates to
// the next log — coming back to this one later, exactly the cycling behaviour we
// want. 2 min is generous for a big slice yet bounded.
const EXTRACTION_TIMEOUT_MS = 120_000;
const EXTRACTION_MAX_TOKENS = 8000;

/**
 * The per-extraction LLM limits, ward-tunable via the shared "Memory summary"
 * settings (which also govern Phylactery consolidation) so a slow or
 * always-thinking model isn't stuck at the fixed 120s / 8000. Unset or an
 * out-of-range value falls back to the built-in defaults — never a broken
 * (too-small) limit. Timeout is stored in seconds, used in ms. Pure.
 */
export function resolveExtractionLimits(settings = {}) {
  const timeoutMs = (Number.isFinite(settings?.phylacteryLlmTimeoutS) && settings.phylacteryLlmTimeoutS >= 10)
    ? settings.phylacteryLlmTimeoutS * 1000 : EXTRACTION_TIMEOUT_MS;
  const maxTokens = (Number.isFinite(settings?.phylacteryLlmMaxTokens) && settings.phylacteryLlmMaxTokens >= 500)
    ? settings.phylacteryLlmMaxTokens : EXTRACTION_MAX_TOKENS;
  return { timeoutMs, maxTokens };
}
// The coverage sweep re-enqueues any slice not marked memorized every ~10 min.
// A slice that just exhausted its retries would otherwise be re-added forever
// (~40 jobs/hr of quota burn). Hold a failed dupKey for this long before a fresh
// attempt is allowed — transients still get another try later, just not on a
// 10-minute loop.
const FAILED_REENQUEUE_COOLDOWN_MS = 6 * 60 * 60 * 1000;
// A slice bigger than this (bytes of transcript) is extracted in coherent chunks
// split at turn boundaries, so an oversized day can't truncate the JSON mid-object
// against the token cap. Chosen so each chunk comfortably fits an 8000-token reply.
const EXTRACTION_CHUNK_BYTES = 64 * 1024;
const SESSION_MEMORIES_TOME_NAME = 'Session Memories';
const SESSION_MEMORIES_TOME_DESC = 'Auto-generated entries from past conversations. Created on first session memorization.';
// Aliases kept for the module-local code below.
const TOME_NAME        = SESSION_MEMORIES_TOME_NAME;
const TOME_DESCRIPTION = SESSION_MEMORIES_TOME_DESC;

// ── Persistence ──────────────────────────────────────────────────

let _queue = [];
let _loaded = false;
let _writePending = false;
let _writeAgain = false;

async function loadQueue() {
  if (_loaded) return;
  try {
    const raw = await fsp.readFile(QUEUE_FILE, 'utf8');
    const data = JSON.parse(raw);
    _queue = Array.isArray(data?.jobs) ? data.jobs : [];
  } catch {
    _queue = [];
  }
  // Recover any jobs left "processing" from a previous run.
  for (const job of _queue) {
    if (job.status === 'processing') job.status = 'pending';
  }
  _loaded = true;
}

async function persistQueue() {
  if (_writePending) { _writeAgain = true; return; }
  _writePending = true;
  try {
    do {
      _writeAgain = false;
      const tmp = QUEUE_FILE + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify({ jobs: _queue }, null, 2), 'utf8');
      await fsp.rename(tmp, QUEUE_FILE);
    } while (_writeAgain);
  } finally {
    _writePending = false;
  }
}

// ── Tome helpers (delegated to thalamus's coordination layer) ────
//
// Both findOrCreateSessionMemoriesTome and the per-tome lock used to
// live here as private helpers. They now route through thalamus —
// findOrCreateTomeByName for the dir-scope find-or-create, and
// modifyTomeFile (used in processJob below) for the per-file
// RMW. This means a concurrent HTTP /api/tomes/:id edit and a
// memorization tick serialise against each other through the same
// per-path key, which they couldn't before.

import { findOrCreateTomeByName, modifyTomeFile, createMemoryFull, getRememberMap, getStandingConsent, graphRelate, getScheduleWindow, listTrackers, logTrackerEntry, useTrackerItem } from '../../thalamus.js';
import { applyMemoryIntegrityGate } from '../safety/memory-integrity.js';
import { getRegistry, standingConsentActive } from '../village/village.js';
import { withoutBlockedLines } from '../village/blocklist.js';
import { namesToSpot, personCalled } from '../village/names.js';
import { aboutWhom } from './about-whom.js';
import { speakerOf, labelAsSpeaker } from '../village/web-speakers.js';
import { effectiveCall } from '../util/effective-call.js';
import { disclosableVillagerFields } from '../village/village-card.js';
import { deriveMemoryAudience, deriveNodeAudience, mostRestrictiveAudience } from '../village/audience.js';
import { GRAPH_ENTITY_TYPES_STR, GRAPH_NODE_RUBRIC } from './graph-vocab.js';
import { CONTENT_TOPICS, normalizeTag, categoryToTag } from './content-tags.js';
import { segmentByDay, dayDelta, isReadableMessage } from '../schedule/day-segments.js';
import { recordSegmentRun, isSegmentMemorized, segmentMemorizedThrough } from './memory-coverage.js';
import { readSettingsSync, trackersEnabled } from '../../cerebellum.js';
import { substituteMacros } from '../../macros.js';
import { wardLocalNowISO } from '../../relative-time.js';
import { contentWithStandins, getAssetMeta } from '../vision/media.js';
import { parsePromises, promisesEnabled, backPromises, heldPromisesSince } from '../schedule/promise-catch.js';
import { createTickGuard } from '../util/tick-guard.js';
import { startModelCall } from '../diagnostics/model-log.js';

// Vision (§7): fold image stand-ins into a slice's transcript so an image-
// carrying message is memorable — an image-only message (empty text, one
// attachment) becomes eligible because the stand-in gives it text, and every
// image message gains legibility. Any undescribed asset gets one look first
// (describeAsset via dynamic import — keeps vision.js out of the static
// import cycle memorization↔cerebellum; memorization is background, so a
// describe call here is fine and means the memory reads the image, not "not
// yet described"). Returns the messages unchanged when none carry attachments.
async function foldImageStandins(messages, settings) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.some(m => Array.isArray(m?.attachments) && m.attachments.length)) return list;
  let describeAsset = null;
  try { ({ describeAsset } = await import('../vision/vision.js')); } catch { /* describe optional */ }
  const out = [];
  for (const m of list) {
    if (!Array.isArray(m?.attachments) || !m.attachments.length) { out.push(m); continue; }
    if (describeAsset) {
      for (const a of m.attachments) {
        try {
          const meta = await getAssetMeta(a?.id);
          if (meta && meta.description === null) await describeAsset(a.id, settings);
        } catch { /* best effort */ }
      }
    }
    out.push({ ...m, content: await contentWithStandins(m) });
  }
  return out;
}

export function findOrCreateSessionMemoriesTome() {
  // Its entries are gated room by room like any other tome's (room-lore.js,
  // 0.14.95); until then the whole tome was private.
  return findOrCreateTomeByName(TOMES_DIR, TOME_NAME, {
    name:        TOME_NAME,
    description: TOME_DESCRIPTION,
    enabled:     true,
    graduationExempt: true,   // runtime store — graduation never eats it
    entries:     {},
  });
}

// withTomeLock removed — callers below now use modifyTomeFile() from
// thalamus directly, which encapsulates lock + atomic write in one
// helper.

// ── Prompt ───────────────────────────────────────────────────────

// I never label my human's turns "User" — they are not a generic account,
// they are this specific person. The label is their configured name (passed
// in from settings) or "My human" as a fallback. My own turns are "Me".
// In a shared room, non-ward speakers already arrive name-prefixed as
// "[Name]: …" from the gateway, so I keep that prefix rather than overwrite
// it with the ward's name.
// The shared readable-message filter: drop tool turns, assistant turns that are
// only a tool call, app notes, and anything without real text. Used by both
// extraction prompts and the role-faithful message builder, and it IS the
// day-segment test (isReadableMessage), so none of them can drift on what
// counts as a readable turn.
function filterReadable(messages) {
  return (messages || []).filter(isReadableMessage);
}

// A message whose whole content is a single bracketed marker — "[OpenClaw
// heartbeat poll]", "[image failed to load]" — is automated noise, not
// conversation. A slice with no genuinely conversational turn has nothing to
// remember, so extracting from it only wastes a provider call (and, for a big
// noise slice, would trip the "should have facts" failure below). Generic on
// purpose — no install-specific marker is hard-coded. Exported for the test.
const _PURE_MARKER = /^\s*\[[^\]]*\]\s*$/;
export function genuineTurns(messages) {
  return filterReadable(messages).filter(m => !_PURE_MARKER.test(String(m.content ?? '')));
}

// A slice with at most this many readable turns can legitimately hold nothing
// worth remembering — an empty extraction there is a SUCCESS (0 facts). A larger
// slice coming back empty is a genuine failure worth retrying: a substantial
// conversation should yield something (ward decision). Drives parseFacts's
// `allowEmpty`.
export const EMPTY_FACTS_MAX_READABLE = 5;

// Split a transcript into chunks whose serialized size each stays under
// `maxBytes`, never breaking a single turn across chunks. A slice that already
// fits (or is a single message) is returned as one chunk, so the common path is
// unchanged. A lone turn larger than `maxBytes` gets its own chunk — the best we
// can do without splitting mid-turn. Pure; exported for the test.
export function chunkMessagesBySize(messages, maxBytes) {
  const list = Array.isArray(messages) ? messages : [];
  const sizeOf = (m) => Buffer.byteLength(JSON.stringify(m ?? ''), 'utf8');
  const total = list.reduce((n, m) => n + sizeOf(m), 0);
  if (list.length <= 1 || total <= maxBytes) return [list];
  const chunks = [];
  let cur = [], curBytes = 0;
  for (const m of list) {
    const b = sizeOf(m);
    if (cur.length && curBytes + b > maxBytes) { chunks.push(cur); cur = []; curBytes = 0; }
    cur.push(m); curBytes += b;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// Present the conversation to the extractor as FAITHFUL ROLES, not a flattened
// "Name: text" blob: the Familiar's own lines are `assistant`, everyone else is
// `user`. The model then natively knows which lines are its own — exactly where
// about_me extraction used to go wrong. In a shared room 3+ humans can't each
// get a role, so their lines keep an inline `[Name]:` / ward label to stay
// distinct (the Familiar still lands correctly on assistant). Exported for the
// pipeline test.
// `speakerNameField` now lives in ../../name-field.js (shared). Re-exported at
// the bottom of this file for back-compat.

// The conversation as faithful role-tagged turns. `withNames` (optimistic by
// default now — see name-field.js; a provider that 400s on the field is learned
// and falls back to bare) stamps each user turn with a name-safe `name` handle so
// the model gets a first-class sender id, not just the inline `[Name]:` text.
// A listed web speaker's turns (web-speakers.js — someone my human lets into
// our chat, like Claude Code on the bridge) carry "[Name]: " in their TEXT, the
// same label the live chat gives them. The `name` field alone isn't enough: a
// provider can accept it without the model reading it, and then everything
// they said was filed as my human's words (seen 2026-10-26 on the bridge).
// Needs `settings` (who's listed); without it nothing is labelled.
export function conversationMessages(messages, { sharedRoom = false, wardLabel = 'My human', withNames = false, settings = null } = {}) {
  return filterReadable(messages).map(m => {
    if (m.role !== 'user') return { role: 'assistant', content: m.content ?? '' };
    const c = m.content ?? '';
    const other = settings ? speakerOf(m, settings) : null;
    const turn = other
      ? { role: 'user', content: labelAsSpeaker(c, other) }
      : sharedRoom
        ? { role: 'user', content: /^\[[^\]]+\]:/.test(c) ? c : `${wardLabel}: ${c}` }
        : { role: 'user', content: c };
    if (withNames) {
      const name = speakerNameField({ role: 'user', speaker: m.speaker, wardName: wardLabel });
      if (name) turn.name = name;
    }
    return turn;
  });
}

// The closing turn after the transcript. A SYSTEM directive, deliberately NOT
// first person: it re-anchors the task ("now extract") so a role-faithful
// transcript ending on a human line can't tempt the model to reply instead of
// extract — but it's task plumbing, not something the Familiar says, so it never
// puts the Familiar's voice in a turn that isn't theirs. The transcript already
// supplies real user turns, so no user cue is needed for providers that want one.
const EXTRACTION_CLOSING_CUE = 'End of the logs. Now output only the memories JSON described above — begin with the { character, nothing before it, no commentary, no fences.';

// Assemble the full provider message array for an extraction: the Familiar's
// notes as a leading SYSTEM message, the conversation as faithful role-tagged
// turns, then the neutral SYSTEM close cue. `instructions` is already
// macro-resolved by the caller. Exported so the pipeline shape (system-first,
// role-faithful middle, cue-last) is testable without stubbing all of processJob.
// Which day each message is from, written by code on my human's clock
// (0.14.159). The transcript used to carry no dates at all, so a fact that
// named a day was a guess: Tuesday's morning lines were filed as Wednesday's.
// A "[Day: …]" line goes before the first message of each day.
export function dayMarkerText(iso, timeZone = null) {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t)) return null;
  const opts = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' };
  let label;
  try { label = new Intl.DateTimeFormat('en-GB', timeZone ? { ...opts, timeZone } : opts).format(new Date(t)); }
  catch { label = new Intl.DateTimeFormat('en-GB', opts).format(new Date(t)); }   // unknown zone: server clock
  return `[Day: ${label}]`;
}

function withDayMarkers(convo, readable, timeZone) {
  const out = [];
  let last = null;
  convo.forEach((turn, i) => {
    const marker = dayMarkerText(readable[i]?.timestamp, timeZone);
    if (marker && marker !== last) { out.push({ role: 'system', content: marker }); last = marker; }
    out.push(turn);
  });
  return out;
}

export function buildExtractionMessages({ instructions, messages, sharedRoom = false, wardLabel = 'My human', withNames = false, settings = null }) {
  // conversationMessages maps filterReadable 1:1, so the two line up by index.
  const convo = withDayMarkers(
    conversationMessages(messages, { sharedRoom, wardLabel, withNames, settings }),
    filterReadable(messages),
    settings?.wardTimeZone ?? null,
  );
  // A slice where only the Familiar spoke — proactive reach-outs, room answers my
  // human never replied to — is all `assistant`, and some providers (z.ai, code
  // 1214) reject a completion with zero user turns. Insert ONE marked placeholder
  // user turn so the payload is valid while the ROLES stay faithful (the
  // Familiar's lines remain `assistant`, never folded into a fake user turn —
  // ward's choice). The marker also tells the extractor my human didn't reply.
  const lead = convo.some(m => m.role === 'user')
    ? []
    : [{ role: 'user', content: `[no reply from ${wardLabel}]` }];
  return [
    { role: 'system', content: instructions },
    ...lead,
    ...convo,
    { role: 'system', content: EXTRACTION_CLOSING_CUE },
  ];
}

// The `name`-field capability policy (nameFieldEnabledFor / recordNameFieldResult
// / _resetNameFieldCache) and the 400-fallback orchestrator (withNameFieldFallback,
// formerly extractWithNameFallback) now live in ../../name-field.js, shared across
// every user-role surface. Re-exported here (incl. the old name) for back-compat
// with callers/tests that import them from this module.
export { speakerNameField, nameFieldEnabledFor, recordNameFieldResult, _resetNameFieldCache };
export { withNameFieldFallback as extractWithNameFallback };

// The content-tag field, shared by both extraction prompts (private + shared
// room) so the two never drift. It's a "topic:level" tag that decides, later,
// which of my human's Villagers may ever see this fact — a separate axis from
// `category` (how I file it): a fact can be a plain "basics" note and still be
// deeply private. Code validates whatever I put here against the fixed topic
// list and falls back to a safe default, so a wrong tag never leaks anything.
const CONTENT_TAG_JSON_LINE = `,\n      "content_tag": "medical:sensitive"`;
const CONTENT_TAG_FIELD_RULE = `
content_tag — what this fact is ABOUT and how private it feels, as "topic:level". This is what later decides which of my human's people are ever allowed to see it, so I think about who I'd be comfortable knowing this.
  topic — one of: ${CONTENT_TOPICS.join(', ')}. ("general" is the catch-all for ordinary things that aren't one of the others.)
  level — "open" or "sensitive". "sensitive" is anything my human would only want shared with people they really trust on that subject; "open" is the everyday version. Unsure → "sensitive".
  It's separate from category: category is how I file the fact, content_tag is who gets to see it. E.g. "my human came out to me" → "sexuality:sensitive"; "my human works at a bakery" → "work:open"; "we talked about their new medication" → "medical:sensitive"; "they like oat milk" → "general:open".`;

// Who else typed in this slice besides my human — listed web speakers, whose
// lines carry "[Name]: " (conversationMessages). Empty when it was only us.
export function otherSpeakersNote(messages = [], settings = {}) {
  const names = [...new Set((Array.isArray(messages) ? messages : []).map(m => speakerOf(m, settings)).filter(Boolean))];
  if (!names.length) return '';
  const list = names.map(n => `"[${n}]:"`).join(', ');
  return `

### Others in this conversation
Some lines here aren't my human's. A line starting ${list} is that person, someone my human lets into our chat. I note what they said or asked under their own name, and a promise I made to them is a promise to them. Lines with no label are my human's.`;
}

function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Who from my human's Village shows up in this slice — so the extraction reads
// their names and PRONOUNS right, and doesn't re-note standing facts I already
// hold about them. Built from the transcript (speakers + anyone named in it),
// resolved to the registry, and gated by `disclosableVillagerFields` — the SAME
// policy the presence block and village_lookup use, so a shared-room slice never
// carries a private note. `wardPrivate` follows the branch (ward-private slice →
// full card; shared room → privateNotes withheld). Returns '' when nobody from
// the Village appears (the common case) → the prompt is exactly as before.
export function buildVillagerLegendBlock(messages, registry, { wardPrivate = true, wardName = 'My human' } = {}) {
  const villagers = registry?.villagers ?? [];
  if (!villagers.length) return '';
  const readable = filterReadable(messages);
  if (!readable.length) return '';

  // Distinct speakers (reliable — a name-prefixed turn) plus anyone NAMED in the
  // text (a villager the ward talked ABOUT but who didn't speak). A villager
  // matches on any name they go by or an alias handle, word-boundaried so "Sam" doesn't
  // catch "same".
  const speakers = new Set(
    readable.map(m => String(m?.speaker ?? '').trim().toLowerCase()).filter(Boolean),
  );
  const transcript = readable.map(m => String(m?.content ?? '')).join('\n');
  const wardLower = String(wardName ?? '').trim().toLowerCase();
  const present = [];
  for (const v of villagers) {
    const names = [...namesToSpot(v), ...(v.aliases ?? []).map(a => a?.handle)].filter(Boolean);
    const nameLowers = names.map(n => String(n).trim().toLowerCase()).filter(Boolean);
    if (!nameLowers.length || nameLowers.includes(wardLower)) continue; // the ward is never a villager card
    const spoke = nameLowers.some(n => speakers.has(n));
    const mentioned = !spoke && names.some(n => new RegExp(`\\b${escapeRegExp(String(n).trim())}\\b`, 'i').test(transcript));
    if (spoke || mentioned) present.push(v);
    if (present.length >= 12) break; // bound the block
  }
  if (!present.length) return '';

  const lines = present.map(v => {
    const f = disclosableVillagerFields(v, { wardPrivate });
    const bits = [];
    if (f.relationToWard) bits.push(f.relationToWard);
    if (f.notes)          bits.push(f.notes);
    if (f.privateNotes)   bits.push(f.privateNotes);
    const pron = f.pronouns ? ` (${f.pronouns})` : '';
    const tail = bits.length ? ` — ${bits.join('; ')}` : '';
    return `  - ${v.name}${pron}${f.alsoCalled}${tail}`;
  });

  return `\n\n### People here — who they are\nSo I get their names and pronouns right, and only note what's NEW about them, not what I already hold:\n${lines.join('\n')}\nI use these pronouns when a fact is about them.`;
}

export function buildPrompt(messages, topicLabel = null, wardName = 'My human', scheduleLegend = [], followupsEnabled = true, villagerLegendBlock = '', trackerLegend = [], keptPromises = []) {
  const readable = filterReadable(messages);
  if (readable.length < 2) return null;

  const focusBlock = topicLabel
    ? `\n\n### Focus\nMy human named this segment "${topicLabel}". I centre my extraction on that topic; I skip tangential threads unless they reveal something important.`
    : '';

  // Cross-store refs (temporal-bridges Piece 2). When the ward's schedule
  // around these days is available, I offer a compact legend so a fact ABOUT a
  // scheduled item can carry that item's id — the breadcrumb that later lets me
  // walk from a remembered fact to the moment on the schedule it belongs to. I
  // only ever cite ids from this list; code drops any I make up. Absent legend
  // → this whole apparatus vanishes and the prompt is exactly as before.
  const legend = Array.isArray(scheduleLegend) ? scheduleLegend.filter(n => n?.id && n?.label) : [];
  const scheduleFieldLine = legend.length
    ? `,\n      "schedule_refs": ["dinner-x7"]`
    : '';
  const scheduleRules = legend.length
    ? `\nschedule_refs — OPTIONAL. If this fact is specifically about one of the scheduled items in the legend below, I include that item's id here. I use ONLY ids that appear in the legend — never one I invent. Most facts have no schedule item; for those I omit this field entirely.\n`
    : '';
  const scheduleLegendBlock = legend.length
    ? `\n### Schedule legend (the ward's items around these days — for schedule_refs only)\n${legend.slice(0, 30).map(n => `  ${n.label} [${n.type ?? 'item'}] = ${n.id}`).join('\n')}\n`
    : '';

  // Deferred follow-ups (0.9.x, the "I'll do that later" catch). Ward-private
  // only — the mirror of the deferred-"tell" bug: there I said a thing and
  // forgot the bookkeeping, here I promise a thing and never do it. Since
  // 0.14.99 each one is the backstop for the after-turn promise catch: it names
  // its when in words and quotes me, and code (promise-catch.js) works out the
  // time from the message it quotes and keeps it as a timed intention. I never
  // compute the time or invent the tool. Promises the after-turn catch already
  // holds are listed so I don't file them twice under different words.
  const kept = (Array.isArray(keptPromises) ? keptPromises : []).filter(Boolean).slice(0, 20);
  const followupsFieldLine = followupsEnabled
    ? `,\n  "follow_ups": [\n    { "what": "I look up the bus times for Saturday", "quote": "I'll look those up tonight", "day": "today", "part": "evening", "time": "none" }\n  ]`
    : '';
  const followupsFieldRules = followupsEnabled
    ? `\n### Field rules — follow_ups\n\nThings I said I'd do later in this conversation and didn't do in it: "I'll do that tonight" / "I'll remind you tomorrow" / "I'll set that up". If I DID use the right tool for it (intention_set, a schedule tool), it's set up and isn't a follow-up. If nothing qualifies, [].\n- what: what I'll do, in first person and short, without the time words.\n- quote: a few of my own words from the message where I promised it, copied exactly.\n- day: "today" (the day I said it), "tomorrow", a weekday ("wednesday"), "next_contact" (the next time we talk), or "none".\n- part: "soon", "morning", "afternoon", "evening", "night", or "none". Tonight is "evening".\n- time: a clock time I actually named, as 24-hour "HH:MM", or "none".\n${kept.length ? `\nAlready kept as intentions, so I leave these out:\n${kept.map(k => `- ${k}`).join('\n')}\n` : ''}`
    : '';

  // Passive tracker capture (trackers build spec §5.2). Ward-private only —
  // this whole apparatus rides the buildPrompt (ward-private) branch and is
  // NEVER offered on a shared-room slice (buildSharedRoomPrompt), so a
  // villager's words can't seed the ward's private ledgers. I only ever cite
  // tracker ids from the legend below; code drops any I invent, and Unruh
  // validates the payload against each tracker's schema. Absent legend → the
  // whole thing vanishes and the prompt is exactly as before.
  const tLegend = Array.isArray(trackerLegend) ? trackerLegend.filter(t => t?.id && t?.label) : [];
  const trackerFieldLine = tLegend.length
    ? `,\n      "tracker_observations": [{ "tracker": "sleep-x7", "ts": "2026-06-18T08:00:00", "payload": { "hours": 5 } }]`
    : '';
  const trackerFieldRules = tLegend.length
    ? `\n### Field rules — tracker_observations\n\ntracker_observations — OPTIONAL. When a fact records something I actively keep a ledger on for my human — a mood, a night's sleep, a pantry item, an upkeep like eating or drinking — I add a structured reading so it lands in that ledger too, not just as prose. Each entry:\n  tracker  — an id from the legend below, and ONLY those (never one I invent).\n  ts       — when the reading was ABOUT, local ISO (YYYY-MM-DDTHH:MM:SS, no offset) as my [Now] block shows; omit for now.\n  payload  — the fields matching that tracker's schema (see the legend).\n  used     — instead of payload, when my human ate, used up or tossed something on an [inventory] list like the pantry: { "name": "eggs" }, plus "amount" (and "unit") if they only used some. Only stuff that already happened, not plans.\nMost facts track nothing — for those I omit this field entirely. I only record what was genuinely said; I never infer a value my human didn't actually give me.\n`
    : '';
  const trackerLegendBlock = tLegend.length
    ? `\n### Tracker legend (my human's ledgers — for tracker_observations only)\n${tLegend.slice(0, 20).map(t => `  ${t.label} [${t.archetype ?? 'tracker'}] = ${t.id}${Array.isArray(t.fields) && t.fields.length ? ` · fields: ${t.fields.join(', ')}` : ''}`).join('\n')}\n`
    : '';

  return `Ah, some unprocessed session logs. Time to turn the relevant stuff into memories — facts about my human, about me (what I think, like, dislike, want), about the people and things in their life. New facts, changes to old ones, things that happened, things someone told me. One clear fact per entry, written plainly enough that I'll read it correctly later with no context. Plus connections and updates to my Phylactery graph so I can relate things and actually find them again.${focusBlock}${villagerLegendBlock}

This is a form of tool call: the memorization only works if the syntax is flawless, so I focus and follow my notes closely.

My notes read —
- ONLY write the JSON. Start with the {.
- The exact shape (no markdown fences, no commentary):
{
  "facts": [
    {
      "content":    "One fact, in my own voice (1–2 sentences max).",
      "category":   "emotional_content",
      "subjects":   ["Alice"],
      "temporality": "episodic",
      "fictional":  false,
      "about_me":   false,
      "their_business": false,
      "confidence": 0.85${CONTENT_TAG_JSON_LINE}${scheduleFieldLine}${trackerFieldLine}
    }
  ],
  "relations": [
    {
      "from":     "Alice",
      "fromType": "person",
      "type":     "works_at",
      "to":       "Acme",
      "toType":   "organisation"
    }
  ]${followupsFieldLine}
}

### Field rules — facts

content — my note on this one fact, in my own voice. Concrete, not a generality.
  If it's about me, I write "I …" — never my own name in the third person, even if {{user}} called me by it in the chat. If it's about {{user}}, I use their name or "my human". Anyone else, I name them.
  Good (me):   "I promised {{user}} I'd remind them about the dentist on Tuesday."
  Good (them): "Alice said she's worn out from job-hunting and feeling stuck."
  Too vague:   "We talked about various things."
  Wrong (me in third person): "{{char}} agreed to help." — that's me; I write "I agreed to help."

category — exactly one:
  basics            — name, pronoun, role, occupation, a basic biographical fact
  emotional_content — feelings, mental state, stress, mood, emotional patterns
  health_info       — physical health, conditions, medications, symptoms
  relationships     — how people are connected: family, partners, friends, colleagues
  whereabouts       — location, travel, living situation, where someone is
  views             — what someone thinks about something: an opinion, a taste, a take. Mine too — it's how my own views get kept.

subjects — the names of whoever this fact is about. Empty list [] if it's just about me or {{user}}.

fictional — true ONLY when this fact is about a made-up character or the canon of a show, game, book or film ({{user}} and I discussing who Sailor Moon dates, a character in a game they play). Those aren't real people, so there's nothing to keep private and I remember them freely. NEVER true for a real person — a real friend, family member, or acquaintance is not fictional no matter how little I know them. Leave it out or false the rest of the time.

about_me — true when the fact is about ME: something I said I think, like, dislike or want, a stance I took, a thing I decided or promised. False for a fact about {{user}} or anyone else. My own views are worth keeping as mine, not filed under my human.

their_business — true when the fact tells something that's somebody else's own business: their health, money, love life, where they live, how to reach them, something they told us in confidence. Then it stays between {{user}} and me. False when they're just in it ("Sam came over for tea"), when it's harmless, and when it's about a pet or a place.
${CONTENT_TAG_FIELD_RULE}

temporality — did this HAPPEN, or is it just TRUE now?
  "episodic" — something from this day: a mood, an event, how they felt, a one-off. It belongs to the conversation's date and I'll find it later under "what was going on around then".
  "standing" — a fact that's generally true now, not tied to a day: a job, where someone lives, a lasting preference, a relationship. I hold it as a fact, not a memory of one day.
  Both, or unsure → "episodic". A dated memory is the safe default; the standing truth can still surface from it.

confidence — 0.0 to 1.0, how sure I am I've got it right. I drop anything below 0.4. This is about whether the thing happened, not who it's about — a fuzzy referent doesn't lower it (I mark that unresolved in the note instead).

attribution_confidence — OPTIONAL, 0.0 to 1.0: how sure I am WHO the fact is about. I add it (low, around 0.3) only when I've marked a referent unresolved above; I omit it when I'm sure. It never drops the fact — it just tells my recall to lean on it gently until a later pass resolves who.
${scheduleRules}${scheduleLegendBlock}${trackerFieldRules}${trackerLegendBlock}
### Field rules — relations

A relation is one plain edge in my graph: two real, nameable things and how they're linked. It's the index I navigate by, so I only record edges I'm sure of.

from / to — the names of the two things. {{user}} is my human's name here; I use real names (or how I know someone), never "the user" or a pronoun.
fromType / toType — what each one IS. Pick from: ${GRAPH_ENTITY_TYPES_STR}.
  ${GRAPH_NODE_RUBRIC}
type — a short snake_case label read from→to: works_at, lives_in, married_to, parent_of, friend_of, has_condition, owns, located_in, colleague_of, and so on.
${followupsFieldRules}
### A few rules for myself
- Whose fact is it? Only what {{user}} did, said, or felt is about {{user}}. If someone else did it — even when {{user}} is the one telling me about it — the fact is about that person: I name them in content and subjects, and I never write {{user}} as having done another person's action.
- Who's it about, really? A "you" or a "she" in someone's words points at whoever they were talking to — I get that from the turn itself (who spoke, who to), not from whoever's on my mind. If I genuinely can't tell — who a "you" meant, or even who said something — I don't guess and I don't drop it: I keep the fact, pin what I'm sure of, and mark the rest unresolved right in the note ("Alice said 'you're my favourite' — target unresolved, Bob or me?"). A hedged memory I can fix later beats a confident wrong one.
- Which day? The [Day: …] lines in the logs say which day the messages under them are from. When a fact names a day, I take it from there; I never work a weekday out myself.
- One entry per distinct fact. One sentence carrying two facts about two people is two entries.
- If a fact could be two categories, I take the more sensitive one (health > emotional > relationships > whereabouts > basics).
- I skip pleasantries and small talk — only what I'd want to remember about someone.
- 1–12 facts. I merge rather than split when it's the same claim restated.
- An edge only when both ends are concrete named things and the link was said or clearly meant. Nothing to link → "relations" is []. I never invent one.
- 0–10 relations.

- Once more: ONLY the JSON. No commentary, no fences.`;
}

// Reduced-detail prompt for sessions where strangers are present (V7).
// Exported for tests.
// Focus: what my human said and experienced. Skip: personal detail about
// unregistered third parties who haven't consented to AI note-taking.
export function buildSharedRoomPrompt(messages, topicLabel = null, wardName = 'My human', villagerLegendBlock = '') {
  const readable = filterReadable(messages);
  if (readable.length < 2) return null;

  const focusBlock = topicLabel
    ? `\n\n### Focus\nMy human named this segment "${topicLabel}". I centre my extraction on that topic.`
    : '';

  return `Ah, some unprocessed session logs — and this was a shared room, with other people around besides my human and me. Time to note what went on around me: what happened, what people did or said, new facts and changes to old ones. One clear fact per entry, written plainly enough that I'll read it correctly later with no context. Plus connections and updates to my Phylactery graph so I can relate things and find them again. I don't decide here what's kept about whom — a separate consent step does that afterwards, weighing each person by where they sit in my human's Village and asking my human about anyone who isn't in it. So I don't pre-censor; I get it down and let that step do its job.${focusBlock}${villagerLegendBlock}

This is a form of tool call: the memorization only works if the syntax is flawless, so I focus and follow my notes closely.

My notes read —
- ONLY write the JSON. Start with the {.
- The exact shape (no markdown fences, no commentary):
{
  "facts": [
    {
      "content":    "One fact, in my own voice (1–2 sentences max).",
      "category":   "emotional_content",
      "subjects":   [],
      "temporality": "episodic",
      "fictional":  false,
      "about_me":   false,
      "confidence": 0.85${CONTENT_TAG_JSON_LINE}
    }
  ],
  "relations": [
    {
      "from":     "{{user}}",
      "fromType": "person",
      "type":     "lives_in",
      "to":       "Portland",
      "toType":   "place"
    }
  ]
}

### Field rules — facts

content — my note on this one fact, in my own voice.
  If it's about me, I write "I …" — never my own name in the third person, even if someone in the room called me by it. If it's about {{user}}, I use their name or "my human". Anyone else, I name them.

category — exactly one: basics, emotional_content, health_info, relationships, whereabouts, views (an opinion or a taste, mine included).

subjects — the names of whoever a fact is about, including someone who isn't in {{user}}'s Village. I don't leave a person out to play it safe — the consent step decides what's kept, and asks {{user}} about anyone it isn't sure of. Empty list [] if it's just about me or {{user}}.

fictional — true ONLY when the fact is about a made-up character or the canon of a show, game, book or film. Those aren't real people, so I remember them freely. NEVER true for a real person in the room, however little I know them. Leave it out or false otherwise.

about_me — true when the fact is about ME (a view I voiced, a thing I decided or promised), false for anyone else.
${CONTENT_TAG_FIELD_RULE}

temporality — "episodic" for something from this day (a mood, an event, what happened); "standing" for a fact that's just generally true now (a job, where someone lives, a lasting preference). Unsure or both → "episodic".

confidence — 0.0 to 1.0. I drop anything below 0.4. This is about whether the thing happened, not who it's about — a fuzzy referent doesn't lower it (I mark that unresolved in the note instead).

attribution_confidence — OPTIONAL, 0.0 to 1.0: how sure I am WHO the fact is about. I add it (low, around 0.3) only when I've marked a referent unresolved above; I omit it when I'm sure. It never drops the fact — it just tells my recall to lean on it gently until a later pass resolves who.

### Field rules — relations

A relation is one plain edge in my graph: two named things and how they're linked. Graph edges skip the consent step, so for REAL people I only draw an edge that touches {{user}} or someone in their Village — I don't link two people who are both outside it. An edge between fictional characters (a show's canon) is fine; they're not real people.

from / to — the names of the two things. {{user}} is my human's name here.
fromType / toType — pick from: ${GRAPH_ENTITY_TYPES_STR}. ${GRAPH_NODE_RUBRIC}
type — a short snake_case label read from→to (lives_in, works_at, married_to, has_condition, owns, …).

### A few rules for myself
- Whose fact is it? The [Name]: before a line is who said it; an untagged line is {{user}}. What a villager did or said is about them — named in content and subjects. I don't fold the room into {{user}}.
- Who's it about, really? A "you" or a "she" in someone's words points at whoever they were talking to — I get that from the turn itself (who spoke, who to), not from whoever's on my mind. If I genuinely can't tell — who a "you" meant, or even who said something — I don't guess and I don't drop it: I keep the fact, pin what I'm sure of, and mark the rest unresolved right in the note ("Alice said 'you're my favourite' — target unresolved, Bob or me?"). A hedged memory I can fix later beats a confident wrong one.
- Which day? The [Day: …] lines in the logs say which day the messages under them are from. When a fact names a day, I take it from there; I never work a weekday out myself.
- One entry per distinct fact. I skip pleasantries and small talk.
- 1–8 facts — a shared room usually gives less that's mine to keep.
- "relations" is [] unless a real edge touches {{user}} or someone in their Village, or it's between fictional characters. 0–5 relations, never invented.
- Once more: ONLY the JSON. No commentary, no fences.`;
}

// ── LLM call ─────────────────────────────────────────────────────

async function callProvider({ provider, apiKey, model, baseUrl, messages, reasoningEffort = null, timeoutMs = EXTRACTION_TIMEOUT_MS, maxTokens = EXTRACTION_MAX_TOKENS }) {
  const url = resolveProviderUrl({ provider, baseUrl });
  if (!url) throw new Error(`Unknown provider: ${provider}`);

  const logged = startModelCall({ where: 'memory', provider, model: model.trim(), messages });
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        ...authHeader(apiKey),
      },
      body: JSON.stringify({
        model:       model.trim(),
        messages,
        stream:      false,
        temperature: 0.2,
        // Long sessions produce several topics with substantial content;
        // 2000 used to truncate the JSON mid-object and every retry hit
        // the same deterministic wall. Truncation is now also DETECTED
        // (finish_reason) instead of surfacing as a confusing parse error.
        // Ward-tunable via the "Memory summary length cap" setting (default 8000).
        max_tokens:  maxTokens,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      }),
      // Bounded so a hung provider can't freeze the single-slot worker — it
      // fails, backs off, and the worker rotates to the next job. Ward-tunable
      // via the "Memory summary timeout" setting (default 120s) — a slow or
      // always-thinking model can be given more room instead of timing out.
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    logged.done({ error: err });
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error(`Extraction timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  }
  const text = await resp.text().catch((err) => { logged.done({ resp, error: err }); throw err; });
  logged.done({ resp, text });
  if (!resp.ok) throw new Error(`Provider ${provider} returned ${resp.status}: ${text.slice(0, 200)}`);
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('Provider returned non-JSON response.'); }
  if (data.error) throw new Error(typeof data.error === 'string' ? data.error : (data.error.message ?? 'Provider error'));
  const choice  = data.choices?.[0];
  // Tolerate thinking models that put the answer in reasoning_content (shared rule).
  const content = extractContent(choice?.message ?? {});
  if (!content) {
    const fr = choice?.finish_reason;
    throw new Error(`Provider returned empty content (finish_reason=${fr ?? 'unknown'})` +
      (fr === 'length' ? ' — hit the token cap mid-response; raise max_tokens.' : '.'));
  }
  return { content, finishReason: choice?.finish_reason ?? null };
}

/**
 * Salvage complete objects from a truncated/malformed response. Walks the
 * named array (`key`, e.g. "topics" or "facts") with a string-aware brace
 * counter and individually parses each complete object — a response that
 * produced four whole entries and one cut-off one keeps the four. Shared by
 * both the topic and fact parsers so the counter lives in exactly one place.
 */
function salvageArrayField(raw, key) {
  const text = String(raw);
  const keyAt = text.indexOf(`"${key}"`);
  if (keyAt < 0) return [];
  const arrStart = text.indexOf('[', keyAt);
  if (arrStart < 0) return [];
  const items = [];
  let i = arrStart + 1;
  while (i < text.length) {
    while (i < text.length && text[i] !== '{' && text[i] !== ']') i++;
    if (i >= text.length || text[i] === ']') break;
    const start = i;
    let depth = 0, inStr = false, esc = false, complete = false;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { i++; complete = true; break; }
      }
    }
    if (!complete) break; // truncated mid-object — nothing further is whole
    try {
      const obj = JSON.parse(text.slice(start, i));
      if (obj && typeof obj === 'object') items.push(obj);
    } catch { /* malformed object — skip, keep scanning */ }
  }
  return items;
}

/** Salvage complete entries from a truncated "topics" array. */
export function salvageTopics(raw) {
  return salvageArrayField(raw, 'topics');
}

export function parseTopics(raw, finishReason = null) {
  // Models sometimes wrap the JSON in markdown fences despite the prompt.
  const cleaned = String(raw).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const match = cleaned.match(/\{[\s\S]+\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      const topics = parsed.topics;
      if (Array.isArray(topics) && topics.length) return topics;
      throw new Error('LLM returned no topics.');
    } catch (err) {
      if (err.message === 'LLM returned no topics.') throw err;
      // SyntaxError — truncated or malformed. Fall through to salvage.
    }
  }
  const salvaged = salvageTopics(cleaned)
    .filter(t => (t?.title ?? '').toString().trim() && (t?.content ?? '').toString().trim());
  if (salvaged.length) {
    if (finishReason === 'length') {
      console.warn(`[memorization] LLM output truncated by token limit — salvaged ${salvaged.length} complete entr${salvaged.length === 1 ? 'y' : 'ies'} from partial JSON`);
    }
    return salvaged;
  }
  if (finishReason === 'length') {
    throw new Error('LLM output was cut off by the token limit before the JSON completed, and no complete entries could be salvaged.');
  }
  if (!match) throw new Error('No JSON object found in LLM response.');
  throw new Error('Could not parse JSON from LLM response.');
}

export function parseFacts(raw, finishReason = null, { allowEmpty = false } = {}) {
  const cleaned = String(raw).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const match = cleaned.match(/\{[\s\S]+\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      const facts = parsed.facts;
      if (Array.isArray(facts)) {
        if (facts.length) return facts;
        // Valid JSON with an empty `facts` array is a clean "nothing here worth
        // remembering" extraction — a SUCCESS for a small slice. Only a
        // substantial slice (allowEmpty === false) treats empty as a failure.
        if (allowEmpty) return [];
        throw new Error('LLM returned no facts.');
      }
      // A parsed object with no `facts` array means the model ignored the format
      // — a genuine failure regardless of slice size.
      throw new Error('LLM returned no facts.');
    } catch (err) {
      if (err.message === 'LLM returned no facts.') throw err;
    }
  }
  // Salvage truncated output the same way parseTopics does, via the shared
  // brace-counter — just pointed at the "facts" array instead of "topics".
  const salvaged = salvageArrayField(cleaned, 'facts')
    .filter(f => (f?.content ?? '').toString().trim());
  if (salvaged.length) {
    if (finishReason === 'length') console.warn(`[memorization] LLM output truncated — salvaged ${salvaged.length} fact(s)`);
    return salvaged;
  }
  if (finishReason === 'length') throw new Error('LLM output cut off before JSON completed; no facts salvaged.');
  if (!match) throw new Error('No JSON object found in LLM response.');
  throw new Error('Could not parse facts JSON from LLM response.');
}

// Pull the optional "relations" array out of the same response that carried
// the facts. Relations are an enrichment, never load-bearing: a missing or
// malformed array degrades to [] rather than throwing, so a graph-extraction
// hiccup can never cost the human a memorized fact. Each row is normalised to
// the { from, fromType, to, toType, type } shape graphRelate expects; anything
// missing an endpoint or a type is dropped.
const RELATION_NODE_TYPES = new Set(['person', 'place', 'organisation', 'pet', 'condition', 'thing']);

export function parseRelations(raw, finishReason = null) {
  let rows = null;
  const cleaned = String(raw).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const match = cleaned.match(/\{[\s\S]+\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (Array.isArray(parsed.relations)) rows = parsed.relations;
    } catch { /* truncated/malformed — fall through to salvage */ }
  }
  if (rows === null) rows = salvageArrayField(cleaned, 'relations');
  if (!Array.isArray(rows) || !rows.length) return [];

  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const from = (r?.from ?? '').toString().trim();
    const to   = (r?.to ?? '').toString().trim();
    const type = (r?.type ?? '').toString().trim().toLowerCase().replace(/\s+/g, '_');
    if (!from || !to || !type) continue;
    if (from.toLowerCase() === to.toLowerCase()) continue; // no self-loops
    const rel = { from, to, type };
    const ft = (r?.fromType ?? '').toString().trim().toLowerCase();
    const tt = (r?.toType ?? '').toString().trim().toLowerCase();
    if (RELATION_NODE_TYPES.has(ft)) rel.fromType = ft;
    if (RELATION_NODE_TYPES.has(tt)) rel.toType = tt;
    const key = `${from.toLowerCase()}|${type}|${to.toLowerCase()}`;
    if (seen.has(key)) continue; // within-job edge dedup (graph dedups again server-side)
    seen.add(key);
    out.push(rel);
  }
  return out;
}

// Deferred follow-ups (0.9.x): pull the optional "follow_ups" array out of the
// SAME response that carried facts/relations — no extra LLM call (CLAUDE.md
// "ride existing requests"). Each item is { what, when, quote } (0.14.99; a
// plain string from an older-shaped reply still reads as a `what`), parsed by
// the promise catcher's own parser so the two paths can't drift. Enrichment,
// never load-bearing: malformed or missing → [], same as parseRelations — a
// follow-up bug can never cost the human a memorized fact.
const MAX_FOLLOWUPS_PER_JOB = 10;

export function parseFollowups(raw, _finishReason = null) {
  return parsePromises(raw, { key: 'follow_ups', max: MAX_FOLLOWUPS_PER_JOB });
}

// The one gate, shared with the after-turn promise catch: env off-switch wins
// outright; otherwise the ward's `followupsEnabled` setting (default ON).
export { promisesEnabled as followupsFeatureEnabled };

// Who a slice's promises were made to: the listed speaker when every message to
// me in it came from one (the Claude Code bridge), else my human.
function promisePartner(messages = []) {
  const said = (Array.isArray(messages) ? messages : []).filter(m => m?.role === 'user');
  const names = new Set(said.map(m => String(m.speaker ?? '').trim()));
  const [only] = [...names];
  return names.size === 1 && only ? only : 'my human';
}

// Passive tracker observations (trackers build spec §5.2). Pull every
// per-fact `tracker_observations` entry out of the parsed facts and CODE-GATE
// it against the legend the model was shown: an id must be one of `validIds`
// (a hallucinated tracker dies here — the model repeats ids, never mints
// them), and the payload must be an object. Unruh's `validate_entry` is the
// SECOND gate (unknown fields dropped, bad types refused, missing-required
// reported) at log time — this one only stops an off-legend/ malformed-shape
// observation from ever being sent. Enrichment, never load-bearing: a bad
// array degrades to [] and never costs a memorized fact. Deduped within the
// job on (tracker, ts, payload).
const MAX_TRACKER_OBS_PER_JOB = 20;

export function parseTrackerObservations(facts, validIds = new Set()) {
  if (!Array.isArray(facts) || !(validIds instanceof Set) || validIds.size === 0) return [];
  const out = [];
  const seen = new Set();
  for (const f of facts) {
    const obs = Array.isArray(f?.tracker_observations) ? f.tracker_observations : [];
    for (const o of obs) {
      const tracker = String(o?.tracker ?? '').trim();
      if (!validIds.has(tracker)) continue;               // off-legend / invented id → drop
      const ts = typeof o?.ts === 'string' && o.ts.trim() ? o.ts.trim() : undefined;
      // Something used up: { used: { name, amount?, unit? } } (0.14.108).
      const used = o?.used && typeof o.used === 'object' && !Array.isArray(o.used) ? o.used : null;
      let entry;
      if (used) {
        const name = typeof used.name === 'string' ? used.name.trim() : '';
        if (!name) continue;
        const amount = Number(used.amount);
        const hasAmount = used.amount !== undefined && used.amount !== null && Number.isFinite(amount) && amount > 0;
        const unit = typeof used.unit === 'string' && used.unit.trim() ? used.unit.trim() : null;
        entry = { tracker, ...(ts ? { ts } : {}), used: { name, ...(hasAmount ? { amount, ...(unit ? { unit } : {}) } : {}) } };
      } else {
        if (!o?.payload || typeof o.payload !== 'object' || Array.isArray(o.payload)) continue; // shape gate
        entry = { tracker, ...(ts ? { ts } : {}), payload: o.payload };
      }
      const key = `${tracker}|${ts ?? ''}|${JSON.stringify(entry.used ?? entry.payload)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
      if (out.length >= MAX_TRACKER_OBS_PER_JOB) return out;
    }
  }
  return out;
}

// ── Consent-pending helpers ───────────────────────────────────────

export async function readConsentPending() {
  try {
    const raw = await fsp.readFile(CONSENT_PENDING_FILE, 'utf8');
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

async function writeConsentPending(items) {
  const tmp = CONSENT_PENDING_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(items, null, 2), 'utf8');
  await fsp.rename(tmp, CONSENT_PENDING_FILE);
}

async function appendConsentPending(newItems) {
  if (!newItems.length) return;
  const existing = await readConsentPending();
  const existingIds = new Set(existing.map(x => x.id));
  const fresh = newItems.filter(x => !existingIds.has(x.id));
  if (!fresh.length) return;
  await writeConsentPending([...existing, ...fresh]);
}

/** Remove handled IDs from the local tracking file. Called by cerebellum
 *  after memory_confirm_consent or memory_drop_pending tool calls. */
export async function pruneConsentPending(handledIds) {
  if (!handledIds?.length) return;
  const items = await readConsentPending();
  const idSet = new Set(handledIds);
  const remaining = items.filter(x => !idSet.has(x.id));
  if (remaining.length !== items.length) await writeConsentPending(remaining);
}

// ── Worker ───────────────────────────────────────────────────────

/**
 * Where one extracted fact is stored — the tier/register decision, pure so it
 * is testable on its own. See the comment at its call site in processJob.
 */
export function factStorage(fact, { factDate, hasNamedSubjects = false } = {}) {
  if (fact?.temporality !== 'standing') return { granularity: 'daily', standalone: true, date: factDate };
  return {
    granularity: 'significant', standalone: true, date: factDate,
    ...(hasNamedSubjects ? {} : { register: fact.about_me === true ? 'me' : 'ward' }),
  };
}

/** Kinds of facts that are somebody's own business until I say they aren't. */
const PRIVATE_KINDS = new Set(['emotional_content', 'health_info', 'relationships', 'whereabouts']);

/**
 * Does a fact my human told me privately tell somebody else's own business?
 * People from the Village I named as subjects are looked after by
 * deriveMemoryAudience. This is for the two kinds it can't see: somebody who isn't
 * in the Village (the name drops out of the subjects, and the fact looked like one
 * about my human), and a fact about my human that gives somebody else away. Pure.
 * @param {string[]} strangers the named people who aren't in the Village
 */
export function tellsTheirBusiness(fact, { category, strangers = [] } = {}) {
  if (fact?.fictional === true) return false;
  if (typeof fact?.their_business === 'boolean') return fact.their_business;
  return strangers.length > 0 && PRIVATE_KINDS.has(category);
}

/**
 * Log passive tracker observations (§5.2) parsed from the kept facts. Each logs
 * as source:'inferred'; a refusal (off-schema payload, entry cap) is Unruh's
 * own visible verdict — logged, never fabricated as a success.
 */
async function logTrackerObservations(facts, validTrackerIds, { logTrackerEntryDep, useTrackerItemDep, messages }) {
  const observations = parseTrackerObservations(facts, validTrackerIds);
  const handledLive = itemsTakenOffLive(messages);
  let logged = 0, alreadyDone = 0;
  for (const obs of observations) {
    // Already taken off during the chat → don't take it off twice (a second
    // "ate 2 eggs" would eat eggs that are still there).
    if (obs.used && handledLive.has(`${obs.tracker}|${trackerItemKey(obs.used.name)}`)) { alreadyDone++; continue; }
    try {
      let r;
      if (obs.used) {
        const { name, amount, unit } = obs.used;
        r = await useTrackerItemDep({
          tracker_id: obs.tracker, name, ts: obs.ts, source: 'inferred',
          ...(amount !== undefined ? { amount: unit ? { value: amount, unit } : amount } : {}),
        });
      } else {
        r = await logTrackerEntryDep({ tracker_id: obs.tracker, payload: obs.payload, ts: obs.ts, source: 'inferred' });
      }
      if (r?.ok) logged++;
      else console.warn(`[memorization] tracker observation not logged (${obs.tracker}): ${r?.code ?? r?.error ?? 'refused'}`);
    } catch (err) { console.warn('[memorization] tracker observation failed:', err?.message ?? err); }
  }
  if (observations.length) console.log(`[memorization] tracker observations: ${logged}/${observations.length} logged (inferred)${alreadyDone ? `, ${alreadyDone} already done in the chat` : ''}`);
}

// Unruh matches items ignoring case and spacing (tracker.item_key); this is the
// same rule for the live-call dedup below.
function trackerItemKey(name) {
  return String(name ?? '').split(/\s+/).filter(Boolean).join(' ').toLowerCase();
}

// Items the live chat already took off a list, read from the slice's own
// tool calls: "tracker_id|item".
export function itemsTakenOffLive(messages) {
  const out = new Set();
  for (const m of Array.isArray(messages) ? messages : []) {
    for (const tc of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
      // Through use_tool too (tools at depth): the tool it ran and its arguments.
      const { name: called, args, rawArgs } = effectiveCall(tc);
      if (called !== 'tracker_remove_item' || rawArgs !== undefined) continue;
      if (typeof args?.tracker_id === 'string' && typeof args?.name === 'string') {
        out.add(`${args.tracker_id.trim()}|${trackerItemKey(args.name)}`);
      }
    }
  }
  return out;
}

/**
 * Route the extraction's relations into the knowledge graph. Each endpoint's
 * audience is derived in code and the edge takes the narrower of its two, so it
 * can't reveal a ward-private node in a wider room. Fire-and-forget per edge —
 * a failure never fails the job. Returns how many edges were written.
 */
async function routeRelationsToGraph(relations, registry, graphRelateDep) {
  const results = await Promise.allSettled(
    relations.map(rel => {
      const fromAudience = deriveNodeAudience({ label: rel.from, registry });
      const toAudience   = deriveNodeAudience({ label: rel.to,   registry });
      const edgeAudience = mostRestrictiveAudience([fromAudience, toAudience], registry);
      return graphRelateDep({
        fromLabel: rel.from,
        fromType:  rel.fromType,
        toLabel:   rel.to,
        toType:    rel.toType,
        type:      rel.type,
        fromAudience, toAudience, edgeAudience,
      });
    })
  );
  const edgesRouted = results.filter(r => r.status === 'fulfilled' && r.value?.ok).length;
  if (edgesRouted) console.log(`[memorization] routed ${edgesRouted}/${relations.length} relation(s) to the graph`);
  return edgesRouted;
}

export async function processJob(job, deps = {}) {
  // Injectable seams — default to the real imports so production is byte-identical;
  // a pipeline test overrides them to drive the whole job (parse → per-fact loop →
  // consent gate → integrity gate → write) with a stubbed provider + a capturing
  // createMemoryFull, so orchestration bugs (a mis-wired continue, a ReferenceError,
  // a swallowed throw) are caught by EXECUTING this path, not just unit-testing its
  // parts (the vision post-mortem's pipeline-test rule).
  const {
    callProvider: callProviderDep = callProvider,
    getRegistry: getRegistryDep = getRegistry,
    getRememberMap: getRememberMapDep = getRememberMap,
    getStandingConsent: getStandingConsentDep = getStandingConsent,
    getScheduleWindow: getScheduleWindowDep = getScheduleWindow,
    createMemoryFull: createMemoryFullDep = createMemoryFull,
    graphRelate: graphRelateDep = graphRelate,
    backPromises: backPromisesDep = backPromises,
    heldPromisesSince: heldPromisesSinceDep = heldPromisesSince,
    applyMemoryIntegrityGate: applyGateDep = applyMemoryIntegrityGate,
    listTrackers: listTrackersDep = listTrackers,
    logTrackerEntry: logTrackerEntryDep = logTrackerEntry,
    useTrackerItem: useTrackerItemDep = useTrackerItem,
    readSettings: readSettingsDep = readSettingsSync,
  } = deps;

  // V7: use reduced-detail prompt for sessions where strangers were present.
  const promptFn = job.audienceTag && job.audienceTag !== 'ward-private'
    ? buildSharedRoomPrompt
    : buildPrompt;
  const settings = readSettingsDep() || {};
  // My human's configured name, never "User". Falls back to "My human".
  const wardName = (settings?.userName || '').trim() || 'My human';

  // Cross-store refs (Piece 2): on a ward-private slice, offer the model a
  // compact schedule legend so a fact about a scheduled item can carry its id.
  // Ward-private only — a shared-room slice never sees the ward's schedule.
  // Best-effort: Unruh down → empty legend → the prompt is exactly as before.
  // `validScheduleIds` is the code gate: only these ids may survive on a fact.
  let scheduleLegend = [];
  let validScheduleIds = new Set();
  if (!job.audienceTag || job.audienceTag === 'ward-private') {
    try {
      const win = await getScheduleWindowDep({});
      const nodes = [
        ...(Array.isArray(win?.nodes) ? win.nodes : []),
        ...(Array.isArray(win?.linked) ? win.linked : []),
      ];
      scheduleLegend = nodes
        .filter(n => n?.id && n?.label && !(n.payload?.spine || n.payload?.sensitive)) // never legend a crisis state
        .map(n => ({ id: n.id, label: n.label, type: n.type }));
      validScheduleIds = new Set(scheduleLegend.map(n => n.id));
    } catch { /* no legend this job */ }
  }

  // Deferred follow-ups (0.9.x): ward-private sessions only, gated by the
  // env kill-switch + the ward's settings toggle. `promptFn === buildPrompt`
  // already IS the ward-private branch (buildSharedRoomPrompt never asks for
  // follow_ups), so this is the single flag both the prompt and the parse
  // step read.
  const followupsOn = promptFn === buildPrompt && promisesEnabled(settings);
  // The promises the after-turn catch already holds from this slice's span, so
  // the backstop doesn't file them again under different words. Best-effort.
  let keptPromises = [];
  if (followupsOn) {
    const firstTs = (job.messages ?? []).map(m => (typeof m?.timestamp === 'number' ? m.timestamp : Date.parse(m?.timestamp ?? ''))).find(Number.isFinite);
    const since = Number.isFinite(firstTs) ? wardLocalNowISO(settings?.wardTimeZone, firstTs) : '';
    keptPromises = await heldPromisesSinceDep(since).catch(() => []);
  }

  // Passive tracker capture (§5.2): on a ward-private slice, offer the model a
  // compact tracker legend so a fact carrying a mood / sleep / pantry / upkeep
  // reading can log it into the right ledger — riding this same extraction, no
  // extra call. WARD-PRIVATE ONLY (the `buildPrompt` branch; a shared room
  // never sees the legend — T2 fail-closed) and only when trackers are on.
  // `validTrackerIds` is the code gate: only these ids may seed an observation.
  // Best-effort: Unruh down → empty legend → the prompt is exactly as before.
  const trackersOn = promptFn === buildPrompt && trackersEnabled(settings);
  let trackerLegend = [];
  let validTrackerIds = new Set();
  if (trackersOn) {
    try {
      const tl = await listTrackersDep();
      trackerLegend = (Array.isArray(tl?.trackers) ? tl.trackers : [])
        .filter(t => t?.id && t?.label)
        .map(t => ({ id: t.id, label: t.label, archetype: t.archetype, fields: t.fields }));
      validTrackerIds = new Set(trackerLegend.map(t => t.id));
    } catch { /* no tracker legend this job */ }
  }

  // Who from the Village appears in this slice — injected so the extraction gets
  // their names and PRONOUNS right and doesn't re-note standing facts. Loaded
  // once here and reused for the remember gate below. Gated by the branch:
  // ward-private slice → full card; a shared room → privateNotes withheld (the
  // disclosableVillagerFields policy). Best-effort: registry down → no block.
  const registry = await getRegistryDep().catch(() => ({ villagers: [] }));

  // Fold image stand-ins into the slice so image-carrying turns are memorable.
  // A blocked account's lines (stored before the block) are left out: nothing
  // they said becomes a memory of mine.
  const visionMessages = await foldImageStandins(withoutBlockedLines(job.messages, registry), settings);

  const villagerLegendBlock = buildVillagerLegendBlock(visionMessages, registry, {
    wardPrivate: promptFn === buildPrompt, wardName,
  }) + otherSpeakersNote(visionMessages, settings);

  const builtPrompt = promptFn === buildPrompt
    ? buildPrompt(visionMessages, job.topicLabel ?? null, wardName, scheduleLegend, followupsOn, villagerLegendBlock, trackerLegend, keptPromises)
    : promptFn(visionMessages, job.topicLabel ?? null, wardName, villagerLegendBlock);
  // {{char}}/{{user}} in the extraction templates resolve to the configured
  // names here (boundary #1) — the same place every other standalone Familiar-
  // voice prompt substitutes. This is why the Familiar's name is never
  // hard-coded in the template: a fact about itself reads "I", and the model
  // never sees a stray "{{char}}" token.
  const instructions = builtPrompt ? substituteMacros(builtPrompt, settings) : builtPrompt;
  if (!instructions) throw new Error('Conversation too short to memorize.');

  // The prompt is the Familiar's own notes → a SYSTEM message. The conversation
  // rides after it in FAITHFUL ROLES (Familiar = assistant, others = user), so
  // the model natively reads who said what — then a neutral system cue re-anchors
  // the extraction task. Only the notes carry macros; the transcript is literal.
  const sharedRoom = promptFn !== buildPrompt;
  // The ward's "Memory summary" limits (Settings) govern THIS extraction call
  // too, not only Phylactery consolidation — so a slow or always-thinking model
  // that was timing out at the old fixed 120s / 8000 can be given more room.
  const { timeoutMs: extractTimeoutMs, maxTokens: extractMaxTokens } = resolveExtractionLimits(settings);
  // One extraction (with the optimistic `name`-field + 400 fallback) over a
  // given message subset. Factored out so an oversized slice can run it per chunk.
  // The job's connection first; when it gives no answer, the main one and my
  // human's fallbacks (memory-connection.js), each asked the same way.
  const extractOne = memoryCaller({
    settings, first: job, what: `saving ${job.scope === 'day' ? job.topicId : 'a conversation'}`,
    call: (conn, msgs, { fallback }) => withNameFieldFallback({
      withNames: nameFieldEnabledFor(conn, settings),
      buildMessages: (names) => buildExtractionMessages({ instructions, messages: msgs, sharedRoom, wardLabel: wardName, withNames: names, settings }),
      callProviderFn: (m) => callProviderDep({
        provider: conn.provider, apiKey: conn.apiKey, model: conn.model, baseUrl: conn.baseUrl,
        messages: m, timeoutMs: extractTimeoutMs, maxTokens: extractMaxTokens,
        ...(fallback ? { reasoningEffort: resolveReasoningEffort(conn) } : {}),
      }),
      onLearn: (result) => recordNameFieldResult(conn, result),
    }),
  });

  // Capacity (Pass C): an oversized transcript can't fit one 8000-token reply, so
  // the JSON truncates mid-object and every retry hits the same wall. Split it at
  // turn boundaries into chunks that each fit, extract each, and combine. A normal
  // slice is a single chunk → unchanged behaviour and one call.
  const chunks = chunkMessagesBySize(visionMessages, EXTRACTION_CHUNK_BYTES);
  const multiChunk = chunks.length > 1;
  const facts = [], relations = [], followups = [];
  for (const chunk of chunks) {
    const { content: raw, finishReason } = await extractOne(chunk);
    // Empty is a success for a small slice, or for any single chunk of a
    // chunked extraction (truncation — the reason a big slice used to fail — is
    // gone once we chunk, so an empty chunk is genuine). A big UN-chunked slice
    // coming back empty stays a failure (ward decision).
    const allowEmpty = multiChunk || filterReadable(chunk).length <= EMPTY_FACTS_MAX_READABLE;
    for (const f of parseFacts(raw, finishReason, { allowEmpty })) facts.push(f);
    // Relations + follow-ups ride the SAME response (no extra request); both
    // never throw and are deduped downstream, so concatenating across chunks is safe.
    for (const r of parseRelations(raw, finishReason)) relations.push(r);
    if (followupsOn) for (const fu of parseFollowups(raw, finishReason)) followups.push(fu);
  }
  // Follow-ups are the after-turn promise catch's backstop (0.14.99): each one
  // is kept as a timed intention, its time worked out from the message it quotes.
  if (followups.length) {
    await backPromisesDep(followups, {
      messages: job.messages, partner: promisePartner(job.messages), timeZone: settings?.wardTimeZone ?? null,
    }).catch(err => console.warn('[memorization] keeping follow-ups failed:', err?.message ?? err));
  }

  // Passive tracker observations (§5.2). Collected from ALL parsed facts —
  // independent of the per-fact consent/integrity decisions below, because a
  // structured reading is ward-private ledger data with no third-party privacy
  // to gate (the legend was only ever offered on this ward-private slice). Each
  // logs as `source:'inferred'`; a refusal (off-schema payload, entry cap) is
  // Unruh's own visible verdict, logged and never fabricated as a success.
  if (trackersOn && validTrackerIds.size) {
    await logTrackerObservations(facts, validTrackerIds, { logTrackerEntryDep, useTrackerItemDep, messages: job.messages });
  }

  // Ward remember map — gates facts about my human themselves (no matched
  // villager subject). The Village registry covers OTHER people; the ward is
  // not a villager, so without this the human's own sensitive facts would
  // bypass the gate entirely. Fetched once per job; degrades to null (→ shared
  // defaults: basics=true, rest=ask) if Phylactery is unreachable.
  const wardRemember = await getRememberMapDep().catch(() => null);

  // Active standing-consent windows (ward said "trust your judgment for a
  // while" on some categories). Fetched once per job; degrades to {} → the gate
  // simply falls back to per-fact asking. Only affects ward-self facts.
  const wardStanding = await getStandingConsentDep().catch(() => ({}));

  const audience = job.audienceTag ?? 'ward-private';
  // Did my human tell me this DIRECTLY — a DM or the web chat, just the two of
  // us? Then keeping it is implied consent: they said it to me on purpose. A
  // shared room (any non-ward-private tag) is indirect — I heard it, I wasn't
  // told it, so those facts still get a check-in. This is the axis the consent
  // gate turns on, alongside who the fact is about.
  const direct = audience === 'ward-private';
  // The day this slice actually belongs to. Day-scoped jobs (segmentByDay) carry
  // the calendar date as topicId — pass it as the memory's date_key so a slice
  // from an older conversation files under ITS day, not today. Without this every
  // imported fact lands in today's bucket (the 159-into-today bug). Undefined for
  // non-day jobs → createMemoryFull defaults to today, as before.
  const factDate = (job.scope === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(String(job.topicId ?? '')))
    ? job.topicId : undefined;
  const pendingConsent = [];
  let created = 0;

  for (const fact of facts) {
    const content = (fact.content ?? '').trim();
    if (!content) continue;
    const confidence = typeof fact.confidence === 'number' ? fact.confidence : 1.0;
    if (confidence < 0.4) continue; // low-confidence skip per §3
    // Attribution confidence (WHO it's about) is a SEPARATE axis — it never
    // culls the fact (no <0.4 skip); it only rides through so recall can
    // downweight a fuzzy-attribution memory. Omitted/out-of-range → undefined,
    // which Phylactery treats as fully attributed.
    const attributionConfidence = typeof fact.attribution_confidence === 'number'
      ? Math.max(0, Math.min(1, fact.attribution_confidence)) : undefined;
    const category = REMEMBER_CATS.includes(fact.category) ? fact.category : 'basics';
    const subjectNames = Array.isArray(fact.subjects) ? fact.subjects : [];

    // Names other than my human. My human's own name never reads as a "third
    // party" even if the model lists it — an empty namedOthers means the fact is
    // about them (or me), which is what earns direct-channel implied consent.
    const namedOthers = subjectNames
      .map(n => String(n).trim())
      .filter(n => n && n.toLowerCase() !== wardName.toLowerCase());
    const hasNamedSubjects = namedOthers.length > 0;

    // Resolve the named others to registered villagers (unregistered names drop
    // out — a stranger the fact is about, gated as a third party below).
    const subjectVillagers = namedOthers
      .map(n => personCalled(registry, n))
      .filter(Boolean);
    const subjectIds = [...new Set(subjectVillagers.map(v => v.id))];

    // Source-aware consent: a fact my human told me directly about themselves is
    // kept on implied consent; a third person's private life, or anything heard
    // in a group room, still asks. A fact the extractor flagged `fictional`
    // (a show/game/book's canon) has no real-world privacy to gate — kept freely.
    const fictional = fact.fictional === true;
    const gate = resolveRememberGate(category, subjectVillagers, wardRemember, wardStanding,
      { direct, hasNamedSubjects, fictional, aboutMe: fact.about_me === true });
    if (gate === 'false') continue; // drop silently

    // Content tag (the recall-gating axis). The model suggests a "topic:level";
    // code is the source of truth for the exact value — I validate it against
    // the fixed vocabulary and, on anything missing or unrecognised, fall back
    // to deriving one from the category (the exact-values rule: a mis-tagged
    // fact must gate TIGHTER, never leak). Stored as "topic:level".
    const norm = normalizeTag(fact.content_tag) || categoryToTag(category);
    const contentTag = `${norm.topic}:${norm.level}`;

    // Derive WHERE this fact may surface (audience), in code — the extractor is
    // never asked for it. Widen+tighten: a subject's explicit disclosure pref can
    // raise/lower it; otherwise it's bounded by the session tag + sensitivity.
    // Somebody else's own business, told to me in private, stays between us until
    // I've had a proper look at it (content-regate.js); it knows who it's about.
    const strangers = aboutWhom(namedOthers, { registry, userName: wardName, charName: settings?.charName })?.others ?? [];
    const theirs = direct && (!subjectIds.length || strangers.length > 0) && tellsTheirBusiness(fact, { category, strangers });
    const factAudience = theirs ? 'ward-private' : deriveMemoryAudience({
      category, subjects: subjectVillagers, sessionTag: audience, registry,
    });

    // Temporality decides the storage tier — the distinction my human asked for
    // between "I experienced this that day" and "this is just generally true now":
    //   • episodic → the `daily` tier, STANDALONE + dated. Each fact keeps its own
    //     category / subjects / consent, then consolidates (daily→weekly→…) and
    //     decays like a memory of a day should. This is the safe default.
    //   • standing → a durable fact, not a memory of a day. A standing fact about
    //     my human themselves lives on their `ward` standing register, one about
    //     ME (`about_me`) on my `me` register — both recalled when relevant,
    //     never day-bucketed. Without the `me` route my own views were filed as
    //     facts about my human, and my personality never accrued. A standing
    //     fact about a specific person is a durable person-attached fact. All
    //     use `significant` so they skip daily consolidation/decay.
    const storage = factStorage(fact, { factDate, hasNamedSubjects });
    // A readable, content-derived slug (the slug-id rule) — this id rides out in
    // recall/consent/graduation surfaces the Familiar reads, so it must be
    // meaning-bearing + greppable, not a `fact-<timestamp>-<rand>`. meaningSlugId
    // is lookalike-free and collision-suffixed; Phylactery's insert retries too.
    const slug = meaningSlugId(content, { fallbackKind: 'mem' });
    // Validate the model's schedule_refs in CODE against the legend it was
    // shown — a cited id survives only if it's a real node id. The model
    // repeats ids, it never mints them; a hallucinated ref dies here.
    const rawRefs = Array.isArray(fact.schedule_refs) ? fact.schedule_refs : [];
    const scheduleRefs = [...new Set(rawRefs.map(String).filter(id => validScheduleIds.has(id)))];

    // The exact args, built once so the memory-integrity gate can either write them
    // or stash them verbatim in quarantine for a later release (replay).
    const memoryArgs = {
      content,
      ...storage,
      audience: factAudience,
      subjects: subjectIds,
      category,
      contentTag,
      consent_pending: gate === 'ask',
      confidence,
      ...(attributionConfidence !== undefined ? { attributionConfidence } : {}),
      slug,
      ...(scheduleRefs.length || (theirs && strangers.length) ? { sourceMeta: {
        ...(scheduleRefs.length ? { schedule_refs: scheduleRefs } : {}),
        ...(theirs && strangers.length ? { about: strangers } : {}),
      } } : {}),
    };

    // ── Memory-integrity gate (Stage 1) — a NEW gate beside consent ──────────────
    // consent asks "may I keep this about this person?"; this asks "is this fact
    // corrupted / adversarial?". A suspect fact from an untrusted source (a shared
    // room) is HELD in the reversible quarantine, not written; a suspect fact from
    // my human's own words (ward-private, direct) is written but FLAGGED for review.
    // The scan, the provenance policy, and the quarantine side-effect all live in
    // applyMemoryIntegrityGate (tested there); here we just honour its verdict. Off:
    // memoryIntegrityEnabled=false / PROTO_FAMILIAR_MEMORY_INTEGRITY_DISABLED=1.
    const integrity = await applyGateDep({
      content, direct, memoryArgs,
      audienceTag: audience, sessionRef: job.topicId ?? job.topicLabel ?? null,
      enabled: settings?.memoryIntegrityEnabled !== false && process.env.PROTO_FAMILIAR_MEMORY_INTEGRITY_DISABLED !== '1',
    });
    if (!integrity.write) continue;   // held: never reaches Phylactery

    const result = await createMemoryFullDep(memoryArgs);
    if (!result?.ok) throw new Error(`Phylactery memory_create failed: ${result?.error ?? 'unknown'}`);

    // Only queue for consent when this actually created a NEW pending memory.
    // result.merged means the fact folded into an existing entry (a near-dup):
    // if that entry was already pending it's already in the queue; if it was
    // already confirmed, re-queuing it would ask consent for something the
    // human already greenlit. Either way, skip — this is what stops the
    // consent queue filling with duplicates.
    if (gate === 'ask' && !result.merged) {
      pendingConsent.push({
        id: result.id,
        brief: content.slice(0, 120),
        villagerName: subjectVillagers.map(v => v.name).join(', ')
          || (hasNamedSubjects ? namedOthers.join(', ') : '(no specific person)'),
        villagerId: subjectIds[0] ?? null,
        category,
        sessionId: job.sessionId,
        // Context so the ask isn't detached from time or reason (my human found
        // date-less, unexplained asks confusing). `date` = the day the fact is
        // from; `reason` = WHY it needs review rather than being kept on implied
        // consent: a group room, or a third person's private life.
        date: factDate ?? new Date().toISOString().slice(0, 10),
        reason: !direct ? 'shared-room' : (hasNamedSubjects ? 'third-party' : 'ask'),
        // Whether this is a STANDING fact (vs episodic) — the consent queue reads
        // it to phrase the ask ("…, a standing fact"). Was the bare shorthand
        // `standing,` referencing an out-of-scope name → ReferenceError that
        // crashed the job AFTER the memory was already written, so the retry
        // re-created it (only near-dup merging contained the duplication).
        standing: fact?.temporality === 'standing',
      });
    }
    created++;
  }

  if (pendingConsent.length > 0) {
    await appendConsentPending(pendingConsent).catch(err =>
      console.warn('[memorization] failed to write consent-pending file:', err?.message ?? err)
    );
  }

  // Populate the graph from the same extraction. The graph is the Familiar's
  // mental index, and left to manual tool calls it almost never gets written —
  // so the relations the model already surfaced are routed here automatically.
  // Each edge resolves-or-creates its endpoints and dedups server-side
  // (graph_relate), so re-running a session can't pile up duplicate nodes/edges.
  // Gated on created > 0: if the remember gate dropped every fact in this
  // session, I don't quietly rebuild the same relationships in the graph.
  // Fire-and-forget per edge — a graph write failing never fails the job, and
  // Phylactery being down degrades to a no-op.
  let edgesRouted = 0;
  if (created && relations.length) {
    edgesRouted = await routeRelationsToGraph(relations, registry, graphRelateDep);
  }

  // Day-anchored coverage (Phase 1): record this date-slice as processed so the
  // ledger / calendar can mark the day. A slice that produced zero kept facts is
  // still DONE (pleasantries memorize to nothing) — recording it stops the sweep
  // re-running it forever. This is the SUCCESS path, so it clears any prior
  // failure flag (a group-room slice is DONE once memorized — it went through the
  // consent gate like everything else); a group room is recorded as an
  // informational `sharedRoom` marker, which never drives the day's status.
  // Fire-and-forget; coverage never fails the job.
  if (job.scope === 'day' && job.topicId) {
    await recordSegmentRun({
      date:         job.topicId,
      sessionId:    job.sessionId,
      // Cumulative: where this delta started (priorThrough) + how many it
      // covered. So a tail-only run still advances coverage to the full day.
      throughCount: (job.priorThrough ?? 0) + (Array.isArray(job.messages) ? job.messages.length : 0),
      facts:        created,
      flag:         null,
      sharedRoom:   !!(job.audienceTag && job.audienceTag !== 'ward-private'),
    }).catch(() => {});
  }

  if (!created) {
    // A day slice with nothing to keep is a success (already recorded). For
    // session/topic jobs, preserve the original "nothing memorized" signal.
    if (job.scope === 'day') return { factsCreated: 0, consentPending: 0, edgesRouted: 0 };
    throw new Error('No valid facts produced or all dropped by remember gate.');
  }
  return { factsCreated: created, consentPending: pendingConsent.length, edgesRouted };
}

/**
 * A slice split where the room changed (C2, ward decision 2026-11-01). My
 * human's messages sent with someone else present carry that room
 * (`audienceTag`, stamped by the turn record); one without a stamp was sent in
 * the job's own room (`fallbackTag`: ward-private for the web chat, the room's
 * tag for a Discord or voice log). Everything after a message (my reply, its
 * tool rounds) belongs to that message's room. Consecutive messages in the same
 * room stay one run. Pure. Returns [{ audienceTag, messages }].
 */
export function roomRuns(messages = [], fallbackTag = 'ward-private') {
  const base = typeof fallbackTag === 'string' && fallbackTag ? fallbackTag : 'ward-private';
  const runs = [];
  let room = base;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.role === 'user') room = (typeof m.audienceTag === 'string' && m.audienceTag) ? m.audienceTag : base;
    const last = runs[runs.length - 1];
    if (last && last.audienceTag === room) last.messages.push(m);
    else runs.push({ audienceTag: room, messages: [m] });
  }
  return runs;
}

/**
 * processJob, once per room the slice was said in. A slice said in one room
 * (nearly all of them) is one call, exactly as before. Each run starts where
 * the runs before it ended (`priorThrough`), so a day's coverage still adds up
 * to the whole day. A day slice that fails in any run fails as a whole and is
 * retried (dedup absorbs the facts a run already kept); for other scopes a run
 * with nothing to keep is fine as long as another run kept something.
 */
export async function processJobByRoom(job, deps = {}, run = processJob) {
  const runs = roomRuns(job.messages, job.audienceTag);
  if (runs.length <= 1) return run(runs.length ? { ...job, audienceTag: runs[0].audienceTag } : job, deps);
  const total = { factsCreated: 0, consentPending: 0, edgesRouted: 0, rooms: runs.map(r => r.audienceTag) };
  let through = job.priorThrough ?? 0;
  let lastErr = null;
  for (const r of runs) {
    try {
      const out = await run({ ...job, messages: r.messages, audienceTag: r.audienceTag, priorThrough: through }, deps);
      total.factsCreated   += out?.factsCreated   ?? 0;
      total.consentPending += out?.consentPending ?? 0;
      total.edgesRouted    += out?.edgesRouted    ?? 0;
    } catch (err) {
      if (job.scope === 'day') throw err;
      lastErr = err;
    }
    through += r.messages.length;
  }
  if (job.scope !== 'day' && !total.factsCreated && lastErr) throw lastErr;
  return total;
}

function pickNextJob(now) {
  return _queue.find(j => j.status === 'pending' && (!j.nextAttemptAt || j.nextAttemptAt <= now));
}

// The single-slot guard (shared tick-guard): one job at a time, the in-flight
// tick is what stopMemorizationWorker awaits on shutdown (so a SIGTERM during
// processJob doesn't leave a tome write half-done), and a job that hangs is
// released after WATCHDOG_MS so the queue keeps draining. A released job stays
// 'processing' until its run finishes or the next boot recovers it to pending.
// The watchdog is roomy: a job may describe several images (≤300s each) and run
// an extraction whose timeout my human can raise.
const WATCHDOG_MS = 60 * 60_000;
let _currentJobId = null;
const _guard = createTickGuard({
  name: 'memorization', watchdogMs: WATCHDOG_MS,
  onRelease: () => console.error(`[memorization] job ${_currentJobId ?? '(unknown)'} hung — the queue moves on; the job is retried after the next restart if its run never finishes`),
});
function tick() {
  return _guard.run(async () => {
    // Governor (§4.3): defer draining the memorization queue during a live call —
    // it is not time-critical and its LLM extraction would contend with the call.
    // The guard clears when this returns, so it resumes after the call.
    if (await isCallActiveFromFile()) return;
    await loadQueue();
    const now = Date.now();
    const job = pickNextJob(now);
    if (!job) return;

    _currentJobId   = job.id ?? null;
    job.status      = 'processing';
    job.startedAt   = new Date().toISOString();
    job.attempts    = (job.attempts ?? 0) + 1;
    await persistQueue();

    try {
      const result = await processJobByRoom(job);
      job.status     = 'done';
      job.result     = result;
      job.finishedAt = new Date().toISOString();
      job.lastError  = null;
    } catch (err) {
      job.lastError = err?.message ?? String(err);
      if (job.attempts >= MAX_ATTEMPTS) {
        job.status     = 'failed';
        job.finishedAt = new Date().toISOString();
      } else {
        job.status         = 'pending';
        job.nextAttemptAt  = Date.now() + BACKOFF_MS[Math.min(job.attempts - 1, BACKOFF_MS.length - 1)];
      }
    }
    await persistQueue();
  });
}

function pruneAcknowledged() {
  const now    = Date.now();
  const before = _queue.length;
  _queue = _queue.filter(j => {
    if (!j.acknowledged) return true;
    if (j.status !== 'done' && j.status !== 'failed') return true;
    const finishedMs = j.finishedAt ? Date.parse(j.finishedAt) : now;
    return (now - finishedMs) < ACK_TTL_MS;
  });
  return _queue.length !== before;
}

let _started = false;
let _tickInterval = null;
let _pruneInterval = null;
export function startMemorizationWorker() {
  if (process.env.PROTO_FAMILIAR_MEMORIZE_DISABLED === '1') {
    console.log('[memorization] worker disabled via PROTO_FAMILIAR_MEMORIZE_DISABLED=1');
    return;
  }
  if (_started) return;
  _started = true;
  loadQueue().then(() => {
    _tickInterval  = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
    _pruneInterval = setInterval(() => { if (pruneAcknowledged()) persistQueue().catch(() => {}); }, 60 * 60 * 1000);
    tick().catch(() => {});
  });
}

// Stop the worker cleanly so process exit can complete. Called by
// server.js's SIGTERM/SIGINT handler. Without this, the setIntervals
// here keep the event loop alive past server.close().
//
// Awaits any in-flight tick so a processJob mid-tome-write isn't
// left torn between persistQueue calls — matches the pattern in
// pondering-loop / reminders-loop / silence-triage-loop.
export async function stopMemorizationWorker() {
  if (_tickInterval)  { clearInterval(_tickInterval);  _tickInterval  = null; }
  if (_pruneInterval) { clearInterval(_pruneInterval); _pruneInterval = null; }
  _started = false;
  await _guard.settle();   // the in-flight job, but never past its watchdog
}

// ── Public API used by server endpoints ─────────────────────────

// L4 (audit, deferred): the load → dedup-check → push → persist
// sequence below is not wrapped in a lock. If two POST /api/memorize
// arrive within the same microtask window — say both fire from a
// chat-turn-end (server-side) and a sendBeacon (browser-side) for
// the same session — they can both see "not present yet" before
// either persistQueue runs, and we end up with two near-duplicate
// jobs. The originId-style dedup that exists on outbox isn't here.
//
// Symptom to watch for: same session getting memorized twice with
// slightly different message ranges, or two parallel "processing"
// jobs of the same scope showing up in the queue.
//
// If this turns up in live testing, fix is: wrap the body in
// withLock(QUEUE_FILE, ...) from thalamus so the load + dedup +
// push + persist run as one atomic unit.

export async function enqueueMemorization({ sessionId, scope, topicId, topicLabel, messageRange, messages, provider, apiKey, model, baseUrl, audienceTag, fullSegment = false }) {
  await loadQueue();
  if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required.');
  if (!Array.isArray(messages) || messages.length < 2) throw new Error('At least 2 messages are required.');
  // A key is required only for providers that need one — a keyless local/custom
  // endpoint memorizes fine without it.
  if (!provider || !model || (providerRequiresKey(provider) && !apiKey)) throw new Error('provider and model are required (and an API key for this provider).');
  const normScope = scope === 'topic' ? 'topic' : scope === 'day' ? 'day' : 'session';
  const normLabel = typeof topicLabel === 'string' && topicLabel.trim() ? topicLabel.trim() : null;

  // Day jobs ingest only the UN-memorized TAIL of the day. The segment passed in
  // is the whole day's messages; when a session keeps growing on the same date,
  // re-extracting the earlier messages just remints facts the system already
  // holds and floods the consent queue with duplicates (the reported pile-up).
  // So we slice from `priorThrough` (what coverage says is already done) and the
  // processor records coverage cumulatively. `fullSegment` (the manual
  // force-re-memorize path) opts out and deliberately re-reads the whole day.
  let priorThrough = 0;
  if (normScope === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(String(topicId ?? '')) && !fullSegment) {
    const delta = dayDelta(messages, await segmentMemorizedThrough(sessionId, topicId));
    if (delta.skip) return { jobId: null, deduped: true, upToDate: true };
    messages = delta.messages;
    priorThrough = delta.priorThrough;
  }

  // Idempotency: same session+scope+topicId+rangeKey+offset collapses to the
  // existing job unless that job is already in a terminal state. The offset
  // keeps successive day deltas distinct while deduping a re-enqueue at the
  // same point.
  const rangeKey = messageRange ? `${messageRange.start}-${messageRange.end}` : '';
  const dupKey   = `${sessionId}|${normScope}|${topicId ?? ''}|${rangeKey}|${priorThrough}`;
  const existing = _queue.find(j => j.dupKey === dupKey && (j.status === 'pending' || j.status === 'processing'));
  if (existing) return { jobId: existing.id, deduped: true };

  // Don't let the coverage sweep (10-min tick) re-add a slice that just exhausted
  // its retries — hold a failed dupKey for a cooldown so a repeatedly-failing
  // slice can't burn quota every ten minutes. After the cooldown a fresh attempt
  // is allowed, so a transient failure still gets another chance later.
  const recentlyFailed = _queue.find(j => j.dupKey === dupKey && j.status === 'failed'
    && j.finishedAt && (Date.now() - Date.parse(j.finishedAt)) < FAILED_REENQUEUE_COOLDOWN_MS);
  if (recentlyFailed) return { jobId: recentlyFailed.id, deduped: true, cooldown: true };

  // Noise gate: a slice with no genuinely conversational turn (only heartbeat /
  // system markers) has nothing to remember. Don't spend a provider call on it,
  // and don't let a big noise slice trip the "should have facts" failure. Gate
  // in cheap code before the LLM ever sees it (house rule: gate in code).
  if (genuineTurns(messages).length === 0) {
    return { jobId: null, deduped: false, skipped: true, reason: 'no-conversation' };
  }

  const job = {
    id:            randomUUID(),
    dupKey,
    sessionId,
    scope:         normScope,
    topicId:       topicId ?? null,
    topicLabel:    normLabel,
    messageRange:  messageRange ?? null,
    messages,
    priorThrough,
    provider,
    apiKey,
    model,
    baseUrl:       baseUrl ?? null,
    audienceTag:   typeof audienceTag === 'string' ? audienceTag : 'ward-private',
    status:        'pending',
    attempts:      0,
    createdAt:     new Date().toISOString(),
    lastError:     null,
    acknowledged:  false,
  };
  _queue.push(job);
  await persistQueue();
  // Kick the worker immediately rather than waiting for the next tick.
  tick().catch(() => {});
  return { jobId: job.id, deduped: false };
}

/**
 * Day-anchored enqueue (Phase 1). Segments a session's messages by local
 * calendar date and enqueues one job per date-slice, so memorization is tracked
 * per DAY rather than per session. Slices the coverage ledger already marks
 * memorized are skipped; midnight-crossing sessions naturally become two jobs.
 * `scope:'day'` + `topicId:<date>` keys idempotency uniquely per date.
 *
 * Never throws (the sweep iterates many sessions): a too-short session or a
 * single bad segment is skipped, not surfaced. Returns { enqueued, skipped }.
 */
export async function enqueueSessionByDay({ sessionId, messages, provider, apiKey, model, baseUrl, audienceTag }) {
  if (!sessionId || !Array.isArray(messages) || messages.length < 2) return { enqueued: 0, skipped: 0 };
  let enqueued = 0, skipped = 0;
  for (const seg of segmentByDay(messages)) {
    if (seg.readableCount < 2) continue; // nothing extractable on this date
    try {
      if (await isSegmentMemorized(sessionId, seg.date, seg.count)) { skipped++; continue; }
      const r = await enqueueMemorization({
        sessionId, scope: 'day', topicId: seg.date,
        messageRange: { start: seg.startIdx, end: seg.endIdx },
        messages: seg.messages, provider, apiKey, model, baseUrl, audienceTag,
      });
      if (r.jobId) enqueued++; else skipped++;   // deduped OR noise-skipped → not newly enqueued
    } catch (err) {
      console.warn(`[memorization] enqueueSessionByDay ${seg.date} failed:`, err?.message ?? err);
    }
  }
  return { enqueued, skipped };
}

export async function listJobs() {
  await loadQueue();
  // Strip apiKey and message bodies from listings to avoid leaking secrets/bloat.
  return _queue.map(j => ({
    id:            j.id,
    sessionId:     j.sessionId,
    scope:         j.scope,
    topicId:       j.topicId,
    status:        j.status,
    attempts:      j.attempts,
    createdAt:     j.createdAt,
    startedAt:     j.startedAt ?? null,
    finishedAt:    j.finishedAt ?? null,
    nextAttemptAt: j.nextAttemptAt ?? null,
    lastError:     j.lastError ?? null,
    result:        j.result ?? null,
    acknowledged:  !!j.acknowledged,
  }));
}

export async function acknowledgeJob(id) {
  await loadQueue();
  const job = _queue.find(j => j.id === id);
  if (!job) return false;
  if (job.status !== 'done' && job.status !== 'failed') return false;
  job.acknowledged = true;
  await persistQueue();
  return true;
}

export async function cancelJob(id) {
  await loadQueue();
  const idx = _queue.findIndex(j => j.id === id);
  if (idx < 0) return false;
  if (_queue[idx].status === 'processing') return false;
  _queue.splice(idx, 1);
  await persistQueue();
  return true;
}
